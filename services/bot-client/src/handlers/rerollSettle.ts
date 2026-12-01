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
  abortReroll,
  abortThenDrop,
  isDefiniteRefusal,
  type AbortOutcome,
} from '../services/character/rerollAbort.js';
import type { RerollJobRecord } from '../services/character/rerollGuard.js';
import {
  buildAbortOnlyInflightRecord,
  writeInflight,
  type AbortOnlyInflightInput,
} from '../services/character/rerollInflight.js';
import {
  handOffToRecovery,
  type RerollRecoveryDeps,
} from '../services/character/rerollRecovery.js';
import type { RerollPreflight } from '../services/character/rerollTurn.js';
import type { RerollJobContext } from '../services/JobTracker.js';
import { clientsForUser } from '../utils/gatewayClients.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { replySpecSafe } from '../ux/render/reply.js';
import { reportedMemory } from './rerollCommitBody.js';

// Deliberately shared with rerollResultHandler.ts so log queries stay continuous across the split.
const logger = createLogger('reroll-result-handler');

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
 * Persist a minimal abort-only in-flight record and schedule recovery retry
 * when the write succeeds.
 */
export async function handOffAbortOnly(args: AbortOnlyHandoffArgs): Promise<void> {
  const inflight = buildAbortOnlyInflightRecord(args.record);
  if (await writeInflight(args.redis, inflight)) {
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
  abort: () => Promise<AbortOutcome>;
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

  const abort = (): Promise<AbortOutcome> =>
    abortReroll({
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
      await abortThenDrop(abort, record?.dropRecord, record?.keep ?? persistAbortOnly);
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
 * the abort answers `unknown`, hand an abort-only record to recovery.
 */
export async function settleUnknownRerollJob(args: SettleUnknownJobArgs): Promise<void> {
  const { jobId, record, result, client, redis, schedule } = args;
  const { newMemoryIds, newPendingIds } = reportedMemory(result);
  const actor = await client.users.fetch(record.actorId).catch((err: unknown) => {
    logger.warn({ err, jobId, rowId: record.rowId }, 'Reroll actor could not be fetched');
    return null;
  });
  const outcome: AbortOutcome =
    actor === null
      ? 'unknown'
      : await abortReroll({
          jobId,
          userClient: clientsForUser(actor).userClient,
          routeKey: record.routeKey,
          rowId: record.rowId,
          attemptId: record.attemptId,
          keepMemoryIds: record.keepMemoryIds,
          newMemoryIds,
          newPendingIds,
        });
  if (outcome === 'unknown') {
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
  status: number;
  abort: () => Promise<AbortOutcome>;
  restore: (deferRecordDelete?: boolean) => Promise<boolean>;
  dropRecord: () => Promise<void>;
  /** Hand the kept record to recovery when the abort could not settle the commit. */
  keep: () => void | Promise<void>;
  interaction: RerollJobContext['interaction'];
  saveFailedMessage: string;
  restoredMessage: string;
}

/**
 * After a failed commit: true when the commit turns out to have landed (the
 * caller carries on to phase 2 and the success reply), false when the failure
 * was settled here with a reply. A definite refusal is treated as unlanded, so
 * the old text is restored first and the abort follows; anything else may have
 * landed, and the abort (which locks the row against the commit) says which.
 */
export async function settleFailedCommit(args: SettleCommitArgs): Promise<boolean> {
  const {
    status,
    abort,
    restore,
    dropRecord,
    keep,
    interaction,
    saveFailedMessage,
    restoredMessage,
  } = args;
  const definite = isDefiniteRefusal(status);
  const outcome: AbortOutcome = definite ? 'aborted' : await abort();
  if (outcome === 'committed') {
    return true;
  }
  if (outcome === 'unknown') {
    await keep();
    await replySpecSafe(interaction, CATALOG.error.validation(saveFailedMessage));
    return false;
  }
  // A definite refusal still owes its abort: the record outlives restore so a
  // crash between restore and abort leaves recovery to run the abort.
  const restored = await restore(definite);
  if (definite) {
    const abortOutcome = await abort();
    if (restored && abortOutcome === 'unknown') {
      await keep();
    } else if (restored) {
      await dropRecord();
    }
  }
  await replySpecSafe(
    interaction,
    CATALOG.error.validation(restored ? restoredMessage : saveFailedMessage)
  );
  return false;
}

export interface PendingEditSettlement {
  restore: (deferRecordDelete?: boolean) => Promise<boolean>;
  finish: () => Promise<void>;
  keep: () => void | Promise<void>;
}

export interface SettleThrownArgs {
  outcome: AbortOutcome;
  pending: PendingEditSettlement | null;
  inflightWritten: boolean;
  onPreInflightUnknown: () => Promise<void>;
}

/**
 * After a throw mid-delivery: reconcile Discord when an edit completed, or
 * persist an abort-only record when no full in-flight record was stored and
 * the abort answered `unknown`.
 */
export async function settleThrown(args: SettleThrownArgs): Promise<void> {
  const { outcome, pending, inflightWritten, onPreInflightUnknown } = args;
  if (pending === null) {
    if (!inflightWritten && outcome === 'unknown') {
      await onPreInflightUnknown();
    }
    return;
  }
  if (outcome === 'aborted') {
    await pending.restore();
  } else if (outcome === 'committed') {
    await pending.finish();
  } else {
    await pending.keep();
  }
}
