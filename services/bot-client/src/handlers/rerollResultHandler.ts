/**
 * Reroll result delivery.
 *
 * A reroll's generation result is never posted as a new message and never goes
 * through the normal assistant persistence: it rewrites the old reply's Discord
 * messages in place and then asks the gateway to swap the history row and the
 * memories (commit). Every failure after generation asks the gateway to remove
 * the memories the new reply wrote (abort) and releases the per-row guard.
 *
 * Order, each step ending the run on failure:
 *  1. failed / empty result: ephemeral error only (nothing to undo unless the
 *     worker reported memory ids)
 *  2. re-run the preflight with the new memory ids excluded
 *  3. re-fetch the live chunks and resolve the edit target
 *  4. rebuild the footer from the NEW result and edit the chunks (text only:
 *     nothing is deleted and no attachment removed yet)
 *  5. commit
 *  6. after a landed commit: delete surplus chunks, clear stale attachments,
 *     success reply. After a commit that cannot land: put the old text back.
 */

import type { Client } from 'discord.js';
import type { Redis } from 'ioredis';
import {
  MAX_REPLY_CHUNKS,
  REROLL_MAX_CONTENT_LENGTH,
} from '@tzurot/common-types/constants/discord';
import { API_ERROR_SUBCODE } from '@tzurot/common-types/constants/error';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { redis as defaultRedis } from '../redis.js';
import {
  deleteRerollJob,
  markRerollJobHandled,
  releaseRerollGuard,
  rerollJobHandledBy,
  takeRerollJob,
  type RerollJobRecord,
} from '../services/character/rerollGuard.js';
import {
  REROLL_BOOT_ID,
  REROLL_INFLIGHT_MIN_AGE_MS,
  appendInflightExtra,
  buildInflightRecord,
  deleteInflight,
  peekInflight,
  writeInflight,
  type RepairInflightRecord,
} from '../services/character/rerollInflight.js';
import { defaultSchedule, handOffToRecovery } from '../services/character/rerollRecovery.js';
import { CANT_REROLL_MESSAGE, type RerollPreflight } from '../services/character/rerollTurn.js';
import type { RerollJobContext } from '../services/JobTracker.js';
import { buildResponseFooter } from '../services/responseFooter.js';
import { buildErrorContent } from '../utils/buildErrorContent.js';
import { buildEditedChunks } from '../utils/editResponse/chunkPlan.js';
import {
  beginEditedChunks,
  finishEditedChunks,
  restoreEditedChunks,
  type BegunEdit,
  type EditTarget,
} from '../utils/editResponse/discordEdit.js';
import { fetchLiveChunks, resolveTarget } from '../utils/editResponse/liveTarget.js';
import { rerollPreflightMessage } from '../utils/editResponse/rerollPreflight.js';
import { clientsForUser } from '../utils/gatewayClients.js';
import { buildResultMetadataPassthrough } from '../utils/resultMetadataPassthrough.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { replySpecSafe } from '../ux/render/reply.js';
import { buildCommitBody, reportedMemory } from './rerollCommitBody.js';
import {
  buildRecoveryDeps,
  createTrackedAbortHelpers,
  plannedMemoryIds,
  settleFailedCommit,
  settleThrown,
  settleUnknownRerollJob,
} from './rerollSettle.js';
import { deliverRerollSuccess } from './rerollSuccess.js';
import { rerollVoiceInput, type RerollVoiceInput } from './rerollVoiceRegen.js';

const logger = createLogger('reroll-result-handler');

export const NOT_LATEST_MESSAGE = "This reply is no longer the latest, so it can't be rerolled.";
export const GENERIC_FAILURE_MESSAGE = 'Something went wrong rerolling the response.';
export const TOO_LONG_MESSAGE = 'The new reply is too long to post, so the reroll was cancelled.';
export const SAVE_FAILED_MESSAGE =
  "The reply changed on Discord, but its history couldn't be updated.";
export const RESTORED_MESSAGE = "The reroll couldn't be saved, so the original reply was put back.";

export interface RerollResultDeps {
  redis: Redis;
  /** Run `fn` once after `delayMs`; injectable for tests. Defaults to recovery's unref'd timer. */
  schedule?: (fn: () => Promise<void>, delayMs: number) => void;
}

type Spec = ReturnType<typeof CATALOG.error.validation>;

function failure(message: string): Spec {
  return CATALOG.error.validation(message);
}

/** The refusal copy for a failed preflight re-check. */
function recheckFailureMessage(status: number, code: string | undefined): string {
  if (status === 409 && code === API_ERROR_SUBCODE.NOT_LATEST) {
    return NOT_LATEST_MESSAGE;
  }
  return CANT_REROLL_MESSAGE;
}

type EditOutcome =
  | {
      ok: true;
      current: RerollPreflight;
      applied: BegunEdit;
      /** Read from the live chunks BEFORE the edit: voice audio presence and the reattach target. */
      voice: RerollVoiceInput;
      /** Put the pre-edit text back and delete the extras sent. Never throws; false when a step failed. */
      restore: (deferRecordDelete?: boolean) => Promise<boolean>;
      /** Delete the in-flight record: for a caller that restored with the delete deferred until its abort answered. */
      dropRecord: () => Promise<void>;
      /** After a landed commit: delete surplus chunks, clear stale attachments. Never throws. */
      finish: () => Promise<void>;
      /** The record stays (the run could not settle Discord): hand it to the recovery retry timer. */
      keep: () => void | Promise<void>;
    }
  | {
      ok: false;
      message: string;
      /** Present when an in-flight record exists: delete it only after the abort the caller still owes has answered. */
      dropRecord?: () => Promise<void>;
      /** Present with `dropRecord`: the record stays when the owed abort comes back `unknown`; hand it to the recovery retry timer. */
      keep?: () => void | Promise<void>;
    };

interface AppliedEditSettlementArgs {
  jobId: string;
  rowId: string;
  redis: Redis;
  target: EditTarget;
  applied: BegunEdit;
  inflight: RepairInflightRecord;
  stored: boolean;
  onInflightWritten: () => void;
  handOff: () => void;
}

/**
 * Settlement callbacks for a succeeded Discord edit: the record goes once the
 * repair it describes has run, and when the initial write failed `keep` retries
 * persisting the full repair record before scheduling recovery.
 */
function buildAppliedEditSettlement(
  args: AppliedEditSettlementArgs
): Pick<Extract<EditOutcome, { ok: true }>, 'restore' | 'dropRecord' | 'finish' | 'keep'> {
  const { jobId, rowId, redis, target, applied, inflight, onInflightWritten, handOff } = args;
  let stored = args.stored;
  const keep = async (): Promise<void> => {
    if (stored) {
      handOff();
      return;
    }
    if (await writeInflight(redis, inflight)) {
      stored = true;
      onInflightWritten();
      handOff();
    }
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
      await deleteInflight(redis, jobId);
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
  return { restore, dropRecord, finish, keep };
}

interface EditInPlaceArgs {
  jobId: string;
  deps: RerollResultDeps;
  ctx: RerollJobContext;
  result: LLMGenerationResult;
  content: string;
  onInflightWritten: () => void;
}

/**
 * Steps 2-4: the world may have moved while the model ran, so re-run the
 * preflight with the new reply's memories excluded (so they are not read as the
 * old reply's), re-fetch the live chunks, then edit them. The footer describes
 * the NEW generation, so it is rebuilt from the result's metadata rather than
 * carried over from the old message.
 */
async function editInPlace(args: EditInPlaceArgs): Promise<EditOutcome> {
  const { ctx, result, content } = args;
  const { newMemoryIds, newPendingIds } = reportedMemory(result);
  const { interaction, preflight, rowId } = ctx;
  const { userClient } = clientsForUser(interaction.user);

  const recheck = await userClient.checkRerollAssistantMessage(preflight.discordMessageIds[0], {
    excludeMemoryIds: newMemoryIds,
    excludePendingIds: newPendingIds,
  });
  if (!recheck.ok) {
    return { ok: false, message: recheckFailureMessage(recheck.status, recheck.code) };
  }
  const current = recheck.data;
  if (current.rowId !== rowId) {
    return { ok: false, message: CANT_REROLL_MESSAGE };
  }
  const refusal = rerollPreflightMessage(current.memoryPlan);
  if (refusal !== null) {
    return { ok: false, message: refusal };
  }

  const live = await fetchLiveChunks(interaction.client, ctx.channel.id, current.discordMessageIds);
  const resolved =
    live === null
      ? null
      : await resolveTarget(live.channel, live.chunks, current.personalityId, ctx.channel.id);
  if (live === null || resolved === null) {
    return { ok: false, message: CANT_REROLL_MESSAGE };
  }

  const footer = buildResponseFooter(buildResultMetadataPassthrough(result));
  const newChunks = buildEditedChunks(content, resolved.dmPrefix, footer);
  if (newChunks.length > MAX_REPLY_CHUNKS) {
    return { ok: false, message: TOO_LONG_MESSAGE };
  }
  // The record a restart settles, written before the first byte changes on
  // Discord and kept current as extras are sent.
  const inflight = buildInflightRecord({
    jobId: args.jobId,
    rowId,
    attemptId: ctx.attemptId,
    actorId: interaction.user.id,
    routeKey: preflight.discordMessageIds[0],
    keepMemoryIds: plannedMemoryIds(preflight),
    newMemoryIds,
    newPendingIds,
    channelId: ctx.channel.id,
    personalityId: current.personalityId,
    rowContent: current.content,
    liveChunks: live.chunks,
    newChunkCount: newChunks.length,
  });
  const { redis, schedule } = args.deps;
  const handOff = (): void =>
    handOffToRecovery(buildRecoveryDeps(interaction.client, redis, schedule), args.jobId);
  const stored = await writeInflight(redis, inflight);
  if (stored) {
    args.onInflightWritten();
    // The in-flight record now carries the repair, so the job record (what a
    // redelivery after a crash aborts from) is no longer needed. Before this
    // point it stays, so a crash in the earlier span is still aborted.
    await deleteRerollJob(redis, args.jobId);
  }
  let applied: Awaited<ReturnType<typeof beginEditedChunks>>;
  try {
    applied = await beginEditedChunks(resolved.target, live.chunks, newChunks, 'keep', messageId =>
      appendInflightExtra(redis, inflight, messageId)
    );
  } catch (err) {
    // Only hand off when the repair record was stored; when the initial write
    // failed, rethrow so the outer catch can persist an abort-only record on an
    // `unknown` abort without scheduling a duplicate retry timer.
    if (stored) {
      handOff();
    }
    throw err;
  }
  if (!applied.ok) {
    // Nothing changed on Discord, so there is nothing for a restart to undo; the
    // record still goes only once the abort the caller owes has answered
    // (`aborted` or `committed`). A crash in between, or an abort that comes
    // back `unknown`, leaves it for recovery, whose abort cleans the memories.
    return {
      ok: false,
      message: applied.reason === 'uneditable' ? CANT_REROLL_MESSAGE : GENERIC_FAILURE_MESSAGE,
      ...(stored ? { dropRecord: () => deleteInflight(redis, args.jobId), keep: handOff } : {}),
    };
  }
  const settlement = buildAppliedEditSettlement({
    jobId: args.jobId,
    rowId,
    redis,
    target: resolved.target,
    applied,
    inflight,
    stored,
    onInflightWritten: args.onInflightWritten,
    handOff,
  });
  const voice = rerollVoiceInput(live.chunks, resolved.target, ctx.channel.id);
  return { ok: true, current, applied, voice, ...settlement };
}

/**
 * A reroll result whose job the tracker no longer knows (a restart lost the
 * slot). The reply is not delivered, so the memories the worker wrote for it
 * are removed and the guard released. Returns false when the job was never a
 * reroll, leaving the caller's unknown-job handling to run.
 */
export async function handleUnknownRerollResult(
  jobId: string,
  result: LLMGenerationResult,
  client: Client,
  deps: RerollResultDeps = { redis: defaultRedis }
): Promise<boolean> {
  // The tracked path marks the job handled (boot id and time). A marker from
  // THIS boot means a live handler owns the job: a duplicate is left alone and
  // never reads as a loss.
  const handledBy = await rerollJobHandledBy(deps.redis, jobId);
  if (handledBy?.bootId === REROLL_BOOT_ID) {
    logger.info({ jobId }, 'Duplicate reroll result ignored (already being handled)');
    return true;
  }
  // A marker from another boot: that handler died OR, in a rolling overlap, is
  // still running. A young marker is not acted on yet: the decision is re-run
  // once it is old enough (the result is held in memory until then).
  if (handledBy !== null) {
    const waitMs = REROLL_INFLIGHT_MIN_AGE_MS - (Date.now() - handledBy.markedAt);
    if (waitMs > 0) {
      logger.info({ jobId }, 'Reroll result from another boot is young; rechecking later');
      (deps.schedule ?? defaultSchedule)(async () => {
        try {
          await handleUnknownRerollResult(jobId, result, client, deps);
        } catch (err) {
          logger.warn({ err, jobId }, 'Deferred reroll result recheck failed');
        }
      }, waitMs);
      return true;
    }
    // Past the minimum age: an in-flight record means restart recovery owns the repair.
    if ((await peekInflight(deps.redis, jobId)) !== null) {
      logger.info({ jobId }, 'Reroll result left to restart recovery (its handler died)');
      return true;
    }
  }
  // Claiming is atomic: of two unknown-path deliveries exactly one gets the
  // record. This path never writes the marker. A genuinely lost result (no
  // record, no marker) answers false. With another boot's marker, no in-flight
  // record and no job record the handler finished (or recovery has the record
  // claimed out): answered as handled, not as a loss.
  const record: RerollJobRecord | null = await takeRerollJob(deps.redis, jobId);
  if (record === null) {
    return handledBy !== null;
  }
  try {
    await settleUnknownRerollJob({
      jobId,
      record,
      result,
      client,
      redis: deps.redis,
      schedule: deps.schedule,
    });
    logger.warn({ jobId, rowId: record.rowId }, 'Reroll result arrived for an untracked job');
  } finally {
    await releaseRerollGuard(deps.redis, record.rowId, record.attemptId);
  }
  return true;
}

/**
 * Deliver a reroll result. Never throws: the interaction replies are best
 * effort and the guard is released on every path.
 */
export async function handleRerollJobResult(
  jobId: string,
  result: LLMGenerationResult,
  ctx: RerollJobContext,
  deps: RerollResultDeps = { redis: defaultRedis }
): Promise<void> {
  const { interaction, preflight, rowId, attemptId } = ctx;
  const routeKey = preflight.discordMessageIds[0];
  const { userClient } = clientsForUser(interaction.user);
  const { hasReportedMemory, abort, persistAbortOnly, abortAndReply } = createTrackedAbortHelpers({
    jobId,
    ctx,
    result,
    userClient,
    deps,
  });

  // Mark the job handled before any gateway call: a same-boot duplicate
  // delivery of this result finds the marker and can neither abort the attempt
  // this run is committing nor be reported as a loss. The job record is NOT
  // taken here: it goes once the in-flight record exists (`editInPlace`) or
  // when this run ends, so a crash before then is still aborted on redelivery.
  await markRerollJobHandled(deps.redis, jobId);
  let pending: Extract<EditOutcome, { ok: true }> | null = null;
  let inflightWritten = false;

  try {
    // 1. A failed or empty generation: no Discord change, no commit.
    const content = result.content;
    if (result.success === false || typeof content !== 'string' || content.length === 0) {
      logger.error({ jobId, rowId, error: result.error }, 'Reroll generation failed');
      if (hasReportedMemory && (await abort()) === 'unknown') {
        await persistAbortOnly();
      }
      await replySpecSafe(interaction, failure(buildErrorContent(result)));
      return;
    }
    if (content.length > REROLL_MAX_CONTENT_LENGTH) {
      await abortAndReply(TOO_LONG_MESSAGE);
      return;
    }

    // 2-4. Re-check, then rewrite the Discord chunks in place.
    const edited = await editInPlace({
      jobId,
      deps,
      ctx,
      result,
      content,
      onInflightWritten: () => {
        inflightWritten = true;
      },
    });
    if (!edited.ok) {
      await abortAndReply(edited.message, edited);
      return;
    }
    pending = edited;
    const { current, applied, restore, dropRecord, finish, keep } = edited;

    // 5. Commit: the first stored chunk is never deleted, so it stays a valid route key.
    const committed = await userClient.rerollAssistantMessage(
      routeKey,
      buildCommitBody({ jobId, ctx, result, current, content, applied })
    );
    if (!committed.ok) {
      logger.warn(
        { jobId, rowId, status: committed.status, code: committed.code },
        'Discord rerolled but the history commit failed'
      );
      const landed = await settleFailedCommit({
        status: committed.status,
        abort,
        restore,
        dropRecord,
        keep,
        interaction,
        saveFailedMessage: SAVE_FAILED_MESSAGE,
        restoredMessage: RESTORED_MESSAGE,
      });
      if (!landed) {
        return;
      }
    }
    await finish();

    // 6. Success.
    await deliverRerollSuccess(interaction, {
      requestId: result.requestId,
      jobId,
      rowId,
      routeKey,
      applied,
      voice: edited.voice,
      // Every path here has a landed commit; only an ok response carries the count.
      removedMemories: committed.ok ? committed.data.removedMemories : undefined,
    });
  } catch (err) {
    logger.error({ err, jobId, rowId }, 'Reroll delivery failed');
    await settleThrown({
      outcome: await abort(),
      pending,
      inflightWritten,
      onPreInflightUnknown: persistAbortOnly,
    });
    await replySpecSafe(interaction, failure(GENERIC_FAILURE_MESSAGE));
  } finally {
    // Every exit ends the attempt here (a failed or too-long result, an early
    // abort, a throw, or a finished run), so the job record has nothing left to
    // abort from. A repair still owed is on the in-flight record.
    await deleteRerollJob(deps.redis, jobId);
    await releaseRerollGuard(deps.redis, rowId, attemptId);
  }
}
