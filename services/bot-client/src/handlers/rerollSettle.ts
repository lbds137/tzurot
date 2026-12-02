/**
 * Failure and recovery settlement helpers for reroll result delivery.
 *
 * Split out of `rerollResultHandler.ts` so the handler stays under the
 * file-size limit while keeping recovery handoff and failed-commit/throw
 * settlement together.
 */

import type { Client } from 'discord.js';
import type { Redis } from 'ioredis';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  abortRerollDetailed,
  abortThenDrop,
  isDefiniteRefusal,
  type AbortDetail,
} from '../services/character/rerollAbort.js';
import type { RerollJobRecord } from '../services/character/rerollGuard.js';
import {
  buildAbortOnlyInflightRecord,
  deleteInflight,
  toAbortOnlyInflightRecord,
  writeInflight,
  writeInflightIfAbsent,
  type AbortOnlyInflightInput,
  type RepairInflightRecord,
} from '../services/character/rerollInflight.js';
import {
  handOffToRecovery,
  type RerollRecoveryDeps,
} from '../services/character/rerollRecovery.js';
import type { RerollPreflight } from '../services/character/rerollTurn.js';
import type { RerollJobContext } from '../services/JobTracker.js';
import {
  finishEditedChunks,
  restoreEditedChunks,
  type BegunEdit,
  type EditTarget,
} from '../utils/editResponse/discordEdit.js';
import { clientsForUser } from '../utils/gatewayClients.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { replySpecSafe } from '../ux/render/reply.js';
import { reportedMemory } from './rerollCommitBody.js';

// Deliberately shared with rerollResultHandler.ts so log queries stay continuous across the split.
const logger = createLogger('reroll-result-handler');

function logRefusedAbortDrop(
  jobId: string,
  rowId: string,
  status: number,
  extraIds: string[]
): void {
  logger.warn(
    { jobId, rowId, status, extraIds },
    'Reroll dropped a record: the gateway refuses its abort for good; extra messages left untouched'
  );
}

/** Planned memory ids from a preflight that an abort must leave intact. */
export function plannedMemoryIds(preflight: RerollPreflight): string[] {
  return preflight.memoryPlan.kind === 'remove' ? preflight.memoryPlan.memoryIds : [];
}

/** Build recovery deps, omitting `schedule` when undefined so defaults apply cleanly. */
export function buildRecoveryDeps(
  client: Client,
  redis: Redis,
  schedule?: RerollRecoveryDeps['schedule']
): RerollRecoveryDeps {
  return schedule === undefined ? { client, redis } : { client, redis, schedule };
}

export interface AbortOnlyHandoffArgs {
  redis: Redis;
  client: Client;
  schedule?: RerollRecoveryDeps['schedule'];
  record: AbortOnlyInflightInput;
}

/**
 * Persist a minimal abort-only in-flight record only when no record exists at
 * the key (`SET NX`), and schedule recovery retry when stored. When a record
 * already exists, leaves it intact and skips scheduling recovery: its writer
 * (or the rescan) owns it. NX does not exclude a claim in progress, which holds
 * the key deleted; recovery's write-back then overwrites the extra record.
 */
export async function handOffAbortOnly(args: AbortOnlyHandoffArgs): Promise<void> {
  const inflight = buildAbortOnlyInflightRecord(args.record);
  if (await writeInflightIfAbsent(args.redis, inflight)) {
    handOffToRecovery(buildRecoveryDeps(args.client, args.redis, args.schedule), args.record.jobId);
  }
}

export interface FailedEditSettlement {
  dropRecord?: () => Promise<void>;
  keep?: () => void | Promise<void>;
}

export interface TrackedAbortHelpersArgs {
  jobId: string;
  ctx: RerollJobContext;
  result: LLMGenerationResult;
  userClient: ReturnType<typeof clientsForUser>['userClient'];
  deps: { redis: Redis; schedule?: RerollRecoveryDeps['schedule'] };
}

export interface TrackedAbortHelpers {
  hasReportedMemory: boolean;
  abort: () => Promise<AbortDetail>;
  persistAbortOnly: () => Promise<void>;
  abortAndReply: (message: string, record?: FailedEditSettlement) => Promise<void>;
}

/** Build the bound abort call, abort-only handoff, and abort-and-reply helper for a tracked run. */
export function createTrackedAbortHelpers(args: TrackedAbortHelpersArgs): TrackedAbortHelpers {
  const { jobId, ctx, result, userClient, deps } = args;
  const { interaction, preflight, rowId, attemptId } = ctx;
  const routeKey = preflight.discordMessageIds[0];
  const keepMemoryIds = plannedMemoryIds(preflight);
  const { newMemoryIds, newPendingIds } = reportedMemory(result);

  const abort = (): Promise<AbortDetail> =>
    abortRerollDetailed({
      jobId,
      userClient,
      routeKey,
      rowId,
      attemptId,
      keepMemoryIds,
      newMemoryIds,
      newPendingIds,
    });

  const persistAbortOnly = (): Promise<void> =>
    handOffAbortOnly({
      redis: deps.redis,
      client: interaction.client,
      schedule: deps.schedule,
      record: {
        jobId,
        rowId,
        attemptId,
        actorId: interaction.user.id,
        routeKey,
        keepMemoryIds,
        newMemoryIds,
        newPendingIds,
      },
    });

  return {
    hasReportedMemory: newMemoryIds.length > 0 || newPendingIds.length > 0,
    abort,
    persistAbortOnly,
    abortAndReply: async (message: string, record?: FailedEditSettlement): Promise<void> => {
      await abortThenDrop(abort, record?.dropRecord, record?.keep ?? persistAbortOnly, status =>
        logRefusedAbortDrop(jobId, rowId, status, [])
      );
      await replySpecSafe(interaction, CATALOG.error.validation(message));
    },
  };
}

export interface SettleUnknownJobArgs {
  jobId: string;
  record: RerollJobRecord;
  result: LLMGenerationResult;
  client: Client;
  redis: Redis;
  schedule?: RerollRecoveryDeps['schedule'];
}

/**
 * Abort an untracked reroll job's memories; if the actor cannot be fetched or
 * the abort answers `unknown`, hand an abort-only record to recovery. A
 * definite refusal (`refused`) is not handed off.
 */
export async function settleUnknownRerollJob(args: SettleUnknownJobArgs): Promise<void> {
  const { jobId, record, result, client, redis, schedule } = args;
  const { newMemoryIds, newPendingIds } = reportedMemory(result);
  const actor = await client.users.fetch(record.actorId).catch((err: unknown) => {
    logger.warn({ err, jobId, rowId: record.rowId }, 'Reroll actor could not be fetched');
    return null;
  });
  const detail: AbortDetail =
    actor === null
      ? { kind: 'unknown' }
      : await abortRerollDetailed({
          jobId,
          userClient: clientsForUser(actor).userClient,
          routeKey: record.routeKey,
          rowId: record.rowId,
          attemptId: record.attemptId,
          keepMemoryIds: record.keepMemoryIds,
          newMemoryIds,
          newPendingIds,
        });
  if (detail.kind === 'unknown') {
    await handOffAbortOnly({
      redis,
      client,
      schedule,
      record: {
        jobId,
        rowId: record.rowId,
        attemptId: record.attemptId,
        actorId: record.actorId,
        routeKey: record.routeKey,
        keepMemoryIds: record.keepMemoryIds,
        newMemoryIds,
        newPendingIds,
      },
    });
  }
}

export interface SettleCommitArgs {
  jobId: string;
  rowId: string;
  extraIds: string[];
  status: number;
  abort: () => Promise<AbortDetail>;
  restore: (deferRecordDelete?: boolean) => Promise<boolean>;
  dropRecord: () => Promise<void>;
  /** Hand the kept record to recovery when the abort could not settle the commit. */
  keep: () => void | Promise<void>;
  /** Downgrade a stored repair record to abort-only (or persist abort-only) and hand off to recovery. */
  keepAbortOnly: () => void | Promise<void>;
  interaction: RerollJobContext['interaction'];
  saveFailedMessage: string;
  restoredMessage: string;
}

async function settleAmbiguousCommit(args: SettleCommitArgs): Promise<boolean> {
  const { jobId, rowId, extraIds, abort, restore, dropRecord, keep, interaction } = args;
  const detail = await abort();
  if (detail.kind === 'committed') {
    return true;
  }
  if (detail.kind === 'unknown') {
    await keep();
    await replySpecSafe(interaction, CATALOG.error.validation(args.saveFailedMessage));
    return false;
  }
  if (detail.kind === 'refused') {
    logRefusedAbortDrop(jobId, rowId, detail.status, extraIds);
    await dropRecord();
    await replySpecSafe(interaction, CATALOG.error.validation(args.saveFailedMessage));
    return false;
  }
  const restored = await restore(false);
  await replySpecSafe(
    interaction,
    CATALOG.error.validation(restored ? args.restoredMessage : args.saveFailedMessage)
  );
  return false;
}

/**
 * After a failed commit: true when the commit turns out to have landed (the
 * caller carries on to phase 2 and the success reply), false when the failure
 * was settled here with a reply. A definite refusal is treated as unlanded, so
 * the old text is restored first and the abort follows; anything else may have
 * landed, and the abort (which locks the row against the commit) says which. A
 * definite refusal on the abort drops the record directly instead of handing it
 * to recovery.
 */
export async function settleFailedCommit(args: SettleCommitArgs): Promise<boolean> {
  if (!isDefiniteRefusal(args.status)) {
    return settleAmbiguousCommit(args);
  }
  const { jobId, rowId, extraIds, abort, restore, dropRecord, keepAbortOnly, interaction } = args;
  // A definite refusal still owes its abort: the record outlives restore so a
  // crash between restore and abort leaves recovery to run the abort.
  const restored = await restore(true);
  const abortDetail = await abort();
  if (abortDetail.kind === 'refused') {
    logRefusedAbortDrop(jobId, rowId, abortDetail.status, restored ? [] : extraIds);
    await dropRecord();
  } else if (restored && abortDetail.kind === 'unknown') {
    await keepAbortOnly();
  } else if (restored) {
    await dropRecord();
  }
  await replySpecSafe(
    interaction,
    CATALOG.error.validation(restored ? args.restoredMessage : args.saveFailedMessage)
  );
  return false;
}

export interface PendingEditSettlement {
  restore: (deferRecordDelete?: boolean) => Promise<boolean>;
  dropRecord: () => Promise<void>;
  finish: () => Promise<void>;
  keep: () => void | Promise<void>;
  extraIds: string[];
}

export interface AppliedEditSettlement extends PendingEditSettlement {
  keepAbortOnly: () => Promise<void>;
}

export interface AppliedEditSettlementArgs {
  jobId: string;
  rowId: string;
  redis: Redis;
  target: EditTarget;
  applied: BegunEdit;
  inflight: RepairInflightRecord;
  stored: boolean;
  onInflightWritten: () => void;
  handOff: () => void;
  persistAbortOnly: () => Promise<void>;
}

/** Downgrade a stored repair record to abort-only (preserving `createdAt`) before handing off to recovery. */
export async function downgradeAndHandOff(
  redis: Redis,
  inflight: RepairInflightRecord,
  handOff: () => void
): Promise<void> {
  if (!(await writeInflight(redis, toAbortOnlyInflightRecord(inflight)))) {
    logger.warn(
      { jobId: inflight.jobId, rowId: inflight.rowId },
      'Could not downgrade reroll repair record to abort-only; leaving repair record for recovery'
    );
  }
  handOff();
}

/**
 * Settlement callbacks for a succeeded Discord edit: the record goes once the
 * repair it describes has run, and when no repair record was stored `keep`
 * retries persisting the full repair record before falling back to abort-only.
 */
export function buildAppliedEditSettlement(args: AppliedEditSettlementArgs): AppliedEditSettlement {
  const {
    jobId,
    rowId,
    redis,
    target,
    applied,
    inflight,
    onInflightWritten,
    handOff,
    persistAbortOnly,
  } = args;
  let stored = args.stored;
  const keep = async (): Promise<void> => {
    if (stored) {
      handOff();
      return;
    }
    // Full repair record first (strictly better: repairs Discord too); abort-only
    // second so recovery still retries memory cleanup if the repair write fails.
    if (await writeInflight(redis, inflight)) {
      stored = true;
      onInflightWritten();
      handOff();
      return;
    }
    logger.warn(
      { jobId, rowId },
      'Could not persist reroll repair record; falling back to abort-only recovery (Discord messages may diverge from history)'
    );
    await persistAbortOnly();
  };
  const keepAbortOnly = async (): Promise<void> => {
    if (stored) {
      await downgradeAndHandOff(redis, inflight, handOff);
      return;
    }
    await persistAbortOnly();
  };
  const dropRecord = async (): Promise<void> => {
    if (stored) {
      await deleteInflight(redis, jobId);
    }
  };
  const restore = async (deferRecordDelete = false): Promise<boolean> => {
    const restored = await restoreEditedChunks(target, applied);
    if (!restored) {
      await keep();
    } else if (stored && !deferRecordDelete) {
      await dropRecord();
    }
    return restored;
  };
  const finish = async (): Promise<void> => {
    const finished = await finishEditedChunks(target, applied);
    if (stored) {
      const deleted = await deleteInflight(redis, jobId);
      if (!deleted) {
        // Acts as a tombstone with no live consumer until the next boot: this
        // boot's periodic rescan skips its own `bootId` and no `handOff` is
        // scheduled here.
        const downgraded = await writeInflight(redis, toAbortOnlyInflightRecord(inflight));
        if (!downgraded) {
          logger.warn(
            { jobId, rowId },
            'Could not delete or downgrade reroll repair record after finish; next-boot recovery may re-run finish and TTS'
          );
        }
      }
    }
    if (!finished.ok) {
      // A surplus chunk that could not be deleted still exists on Discord but is
      // not in the committed row's ids; no gateway route appends ids to a row.
      logger.warn(
        { rowId, survivorIds: finished.survivorIds },
        'Reroll left chunks behind after the commit (surplus delete or attachment clear failed)'
      );
    }
  };
  return {
    restore,
    dropRecord,
    finish,
    keep,
    keepAbortOnly,
    extraIds: applied.extras.map(m => m.id),
  };
}

export interface SettleThrownArgs {
  jobId: string;
  rowId: string;
  detail: AbortDetail;
  pending: PendingEditSettlement | null;
  inflightWritten: boolean;
  onPreInflightUnknown: () => Promise<void>;
}

/**
 * After a throw mid-delivery: reconcile Discord when an edit completed, drop
 * directly on a definite abort refusal, or persist an abort-only record when no
 * full in-flight record was stored and the abort answered `unknown`.
 */
export async function settleThrown(args: SettleThrownArgs): Promise<void> {
  const { jobId, rowId, detail, pending, inflightWritten, onPreInflightUnknown } = args;
  if (pending === null) {
    if (!inflightWritten && detail.kind === 'unknown') {
      await onPreInflightUnknown();
    }
    return;
  }
  if (detail.kind === 'aborted') {
    await pending.restore();
  } else if (detail.kind === 'committed') {
    await pending.finish();
  } else if (detail.kind === 'refused') {
    logRefusedAbortDrop(jobId, rowId, detail.status, pending.extraIds);
    await pending.dropRecord();
  } else {
    await pending.keep();
  }
}
