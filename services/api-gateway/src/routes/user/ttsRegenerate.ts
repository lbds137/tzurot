/**
 * POST /api/user/history/tts-regenerate
 *
 * Regenerates a character reply's TTS voice audio from the stored (i.e.
 * already edited) text, after a successful Edit Response or reroll. The caller
 * (bot-client's edit-response submit path and reroll result handler) sends ONLY the
 * primary stored Discord message id — the route derives the owner scope, the
 * personality, the channel (the stored row's, the same `message.channel.id` a
 * generation's job context carries) and the stored text server-side. No
 * client-sent text.
 *
 * **Access control** mirrors `historyEdit.ts`: the bot owner may regenerate
 * any reply; everyone else only rows whose persona they own. The predicate is
 * in the WHERE clause, so a row the caller cannot regenerate is
 * indistinguishable from a missing one (404, not 403).
 *
 * **Whose config, whose keys**: the TTS config and the voice cascade overrides
 * are the reply AUTHOR's (the persona owner's Discord id), while the audio keys
 * are the authenticated CALLER's (`payerUserId` on the job). An owner
 * regenerating someone else's reply therefore never uses the author's keys: the
 * voice is used only if the owner's provider account already holds it, else the
 * self-hosted voice.
 *
 * Semantics:
 * - Voice off (personality flag or Voice Response Mode `never`) →
 *   `{ status: 'skipped' }` without enqueueing — no bill. `voice-only` does
 *   NOT block: the reply already carried audio.
 * - Otherwise one `TtsRegenerate` job runs the normal per-user TTS path (keys
 *   as above) and this handler long-polls its
 *   completion (the same synchronous job-wait shape as
 *   `routes/ai/transcribe.ts`'s `?wait=true` branch — hence the caller's
 *   long client budget; the route-level `timeoutMs` cap cannot carry it).
 * - A synthesis failure rejects the wait and maps to a failure response; the
 *   text edit is already saved and stands regardless.
 */

import { randomUUID } from 'crypto';
import { type Response, type RequestHandler } from 'express';
import { z } from 'zod';
import { JobType, JOB_PREFIXES } from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import {
  TtsRegenerateRequestSchema,
  TtsRegenerateResponseSchema,
} from '@tzurot/common-types/schemas/api/tts-regenerate';
import { type TtsRegenerateResult } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { AuthenticatedRequest } from '../../types.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendError, sendContractSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { addValidatedJob } from '../../utils/validatedQueue.js';
import type { RouteDeps } from '../routeDeps.js';
import { findEditableRow, resolveRequest } from './historyEdit.js';

const logger = createLogger('user-tts-regenerate');

/** Same not-found resource wording as the sibling edit routes (404-hiding). */
const NOT_FOUND_RESOURCE = 'Conversation history row for this message';

/**
 * The reply AUTHOR's Discord id (the persona owner's). The TTS config and voice
 * overrides are the author's, not the caller's; the audio keys are the
 * caller's. Non-owner callers only reach their own personas, so author ===
 * caller there.
 */
async function findAuthorDiscordId(
  prisma: RouteDeps['prisma'],
  personaId: string
): Promise<string | null> {
  const author = await prisma.persona.findFirst({
    where: { id: personaId },
    select: { owner: { select: { discordId: true } } },
  });
  return author?.owner.discordId ?? null;
}

const RequestIdSchema = z.string().uuid();

/**
 * The job's requestId: the caller's `X-Request-ID` when it is a valid UUID (so
 * bot-client's logs and the job's share one id), else a fresh one. Log
 * correlation only: the BullMQ jobId is minted separately.
 */
function resolveJobRequestId(req: AuthenticatedRequest): string {
  const supplied = RequestIdSchema.safeParse(req.headers['x-request-id']);
  return supplied.success ? supplied.data : randomUUID();
}

/**
 * The caller hung up before the response: a job that has not started yet is
 * removed so it never bills. An active job is left to finish (its spend has
 * begun). Resolves true when it removed the job. Never throws — it runs from
 * an event listener.
 */
async function removeUnstartedJob(job: {
  id?: string;
  getState: () => Promise<string>;
  remove: () => Promise<void>;
}): Promise<boolean> {
  try {
    const state = await job.getState();
    if (state === 'waiting' || state === 'delayed') {
      await job.remove();
      logger.info(
        { jobId: job.id, state },
        'Removed unstarted TTS regenerate job after disconnect'
      );
      return true;
    }
  } catch (err) {
    logger.warn({ err, jobId: job.id }, 'Could not remove TTS regenerate job after disconnect');
  }
  return false;
}

/**
 * Watch for the caller hanging up before the response is sent. `stop` detaches
 * the listener (called once the handler is done, so a later close is no
 * abandon); `wasRemoved` reports whether a disconnect removed the job, whose
 * wait then never resolves and must not be logged as a job failure.
 */
function watchDisconnect(
  res: Response,
  job: Parameters<typeof removeUnstartedJob>[0]
): { stop: () => void; wasRemoved: () => boolean } {
  let removed = false;
  const onClose = (): void => {
    if (!res.writableEnded) {
      void removeUnstartedJob(job).then(didRemove => {
        removed = didRemove;
      });
    }
  };
  res.once('close', onClose);
  return {
    stop: () => {
      res.off('close', onClose);
    },
    wasRemoved: () => removed,
  };
}

/** Answer a rejected wait; a job removed on disconnect has no connection left to answer. */
function answerFailedWait(
  res: Response,
  jobId: string | undefined,
  error: unknown,
  removed: boolean
): void {
  if (removed) {
    logger.info({ jobId }, 'TTS regenerate job removed after caller disconnect');
    return;
  }
  logger.error({ err: error, jobId }, `TTS regenerate job ${String(jobId)} failed`);
  sendError(
    res,
    ErrorResponses.jobFailed(
      error instanceof Error ? error.message : 'TTS regeneration failed or timed out'
    )
  );
}

/**
 * The voice gate, mirroring voice-resolution.ts's derivation: `voiceEnabled`
 * comes from the personality row, `voiceResponseMode` from the same cascade
 * resolver, called with the same (userId, personalityId, channelId) triple
 * ConfigStep passes for a generation (its channelId is the triggering
 * message's `channel.id`, which is what the history row stores), so a
 * channel-scoped `never` skips here too. Fails closed like the job's gate: an
 * undefined mode counts as `never`.
 * Returns the personality when voice is on, else null.
 */
async function findVoicedPersonality(
  deps: RouteDeps,
  row: { personalityId: string; channelId: string },
  authorDiscordId: string
): Promise<{ id: string; slug: string } | null> {
  const [personality, overrides] = await Promise.all([
    deps.prisma.personality.findFirst({
      where: { id: row.personalityId },
      select: { id: true, voiceEnabled: true, slug: true },
    }),
    deps.cascadeResolver.resolveOverrides(authorDiscordId, row.personalityId, row.channelId),
  ]);
  if (personality?.voiceEnabled !== true || (overrides.voiceResponseMode ?? 'never') === 'never') {
    return null;
  }
  return personality;
}

export const handleTtsRegenerate = (deps: RouteDeps): RequestHandler => {
  const { prisma, aiQueue, queueEvents } = deps;
  if (aiQueue === undefined || queueEvents === undefined) {
    return (_req, res) => {
      sendError(res, ErrorResponses.serviceUnavailable('BullMQ queue not configured'));
    };
  }
  // The effective TTS config (provider, voice, keys) is resolved by the JOB at
  // execution time via TtsConfigResolver — the same seam voice-resolution.ts
  // consumes. This route only derives the voice-ON/OFF gate.
  return asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    // The route has no `:messageId` path param: the id rides the body.
    const parsed = TtsRegenerateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendZodError(res, parsed.error);
      return;
    }
    const { messageId } = parsed.data;
    const resolved = resolveRequest(req, res, messageId);
    if (resolved === null) {
      return;
    }

    const row = await findEditableRow(prisma, resolved.messageId, resolved.ownerScope);
    if (row === null) {
      sendError(res, ErrorResponses.notFound(NOT_FOUND_RESOURCE));
      return;
    }

    const authorDiscordId = await findAuthorDiscordId(prisma, row.personaId);
    if (authorDiscordId === null) {
      sendError(res, ErrorResponses.notFound(NOT_FOUND_RESOURCE));
      return;
    }

    const personality = await findVoicedPersonality(deps, row, authorDiscordId);
    if (personality === null || row.content.trim() === '') {
      // Voice turned off, or nothing to speak (the job schema requires
      // non-empty text, so enqueueing would 500): silent skip — the reply is
      // an ordinary unvoiced reply. No enqueue, no bill.
      sendContractSuccess(res, TtsRegenerateResponseSchema, { status: 'skipped' });
      return;
    }

    const requestId = resolveJobRequestId(req);
    const jobData = {
      requestId,
      jobType: JobType.TtsRegenerate,
      responseDestination: { type: 'api' as const },
      // The stored text is the EDITED text: the save (PATCH
      // /history/message/:messageId) landed before this route is called.
      text: row.content,
      userId: authorDiscordId,
      // The authenticated caller, never a body field: this user's audio keys pay.
      // Pinned by the route tests (body-supplied payerUserId is not used).
      payerUserId: req.userId,
      personalityId: row.personalityId,
      channelId: row.channelId,
    };

    // Add job to queue with automatic validation.
    // Throws on validation failure (caught by asyncHandler).
    const job = await addValidatedJob(aiQueue, JobType.TtsRegenerate, jobData, {
      // Server-minted, never derived from the caller's header: a reused id
      // would make queue.add return the OLD job and its stale result.
      jobId: `${JOB_PREFIXES.TTS_REGENERATE}${randomUUID()}`,
      // The caller's long-poll is the retry boundary and a retry re-bills the
      // synthesis (01-architecture.md § Spend-Idempotent Retries); the queue
      // default of 3 attempts would also run past JOB_WAIT. Stall recovery
      // (ai-worker Worker maxStalledCount: 1) can still re-run a job once
      // after a crash or deploy mid-synthesis.
      attempts: 1,
    });
    const disconnect = watchDisconnect(res, job);
    logger.info(
      {
        requestId,
        jobId: job.id,
        messageId: resolved.messageId,
        personalityId: row.personalityId,
        ownerAccess: resolved.ownerAccess,
      },
      'Created TTS regenerate job'
    );

    try {
      const result = (await job.waitUntilFinished(
        queueEvents,
        TIMEOUTS.JOB_WAIT
      )) as TtsRegenerateResult;

      if (result.status === 'skipped') {
        // The job's defensive re-check lost the race with a voice-off flip.
        sendContractSuccess(res, TtsRegenerateResponseSchema, { status: 'skipped' });
        return;
      }
      if (result.key === undefined || result.contentType === undefined) {
        // A regenerated result without its storage key cannot be reattached —
        // fail loudly rather than send a shape the client would reject.
        logger.error({ jobId: job.id }, 'TTS regenerate result missing key/contentType');
        sendError(res, ErrorResponses.jobFailed('TTS regeneration produced no audio key'));
        return;
      }

      logger.info(
        { jobId: job.id, messageId: resolved.messageId, providerUsed: result.providerUsed },
        'TTS regeneration completed'
      );
      sendContractSuccess(res, TtsRegenerateResponseSchema, {
        status: 'regenerated',
        key: result.key,
        contentType: result.contentType,
        // Route-side fact (from the personality row above), not a job field —
        // bot-client needs it for the attachment filename's classifier shape.
        personalitySlug: personality.slug,
        ...(result.providerUsed !== undefined && { providerUsed: result.providerUsed }),
        ...(result.usedFallback !== undefined && { usedFallback: result.usedFallback }),
      });
    } catch (error) {
      answerFailedWait(res, job.id, error, disconnect.wasRemoved());
    } finally {
      // The response is out (or the wait failed): a later close is no abandon.
      disconnect.stop();
    }
  });
};
