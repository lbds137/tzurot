/**
 * POST /api/internal/ai/transcribe
 * Transcribe audio attachments via ElevenLabs STT (BYOK) or voice-engine
 */

import { type Request, type Response, type RequestHandler } from 'express';
import { randomUUID } from 'crypto';
import {
  JobStatus,
  JobType,
  JOB_PREFIXES,
  QUEUE_CONFIG,
} from '@tzurot/common-types/constants/queue';
import { INTERVALS, TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { TranscribeRequestSchema } from '@tzurot/common-types/schemas/api/transcribe';
import { FooterStyleSchema } from '@tzurot/common-types/schemas/api/configOverrides';
import {
  DEFAULT_FOOTER_STYLE,
  type FooterStyle,
} from '@tzurot/common-types/constants/footerVocabulary';
import { type AudioTranscriptionResult } from '@tzurot/common-types/types/jobs';
import { type ConfigCascadeResolver } from '@tzurot/config-resolver';
import { updateStoredVoiceTranscripts } from '@tzurot/conversation-history';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { addValidatedJob } from '../../utils/validatedQueue.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('AIRouter');

/**
 * Resolve `footerStyle` for the STT attribution line via `ConfigCascadeResolver`
 * (hardcoded → admin → channel → user-default). `personalityId` is omitted
 * because standalone voice transcripts belong to the user's message in a
 * channel, before/independent of any character reply.
 *
 * Passing `undefined` as `userId` for `'system'` / unprovisioned callers skips
 * the `User` lookup while still honoring admin-default and channel-tier values.
 * Fails open to `DEFAULT_FOOTER_STYLE` on resolver errors so attribution keeps
 * showing rather than silently dropping on a transient failure.
 */
async function resolveFooterStyle(
  cascadeResolver: ConfigCascadeResolver,
  userId: string | undefined,
  channelId: string | undefined
): Promise<FooterStyle> {
  const effectiveUserId = userId !== undefined && userId !== 'system' ? userId : undefined;
  try {
    const resolved = await cascadeResolver.resolveOverrides(effectiveUserId, undefined, channelId);
    const parsed = FooterStyleSchema.safeParse(resolved.footerStyle);
    return parsed.success ? parsed.data : DEFAULT_FOOTER_STYLE;
  } catch (err) {
    // Fail-open: any DB hiccup leaves the attribution showing — preserves the
    // historical behavior rather than silently suppressing on a transient.
    logger.warn(
      { err, userId: effectiveUserId, channelId },
      'footerStyle lookup failed; defaulting'
    );
    return DEFAULT_FOOTER_STYLE;
  }
}

async function persistRerunTranscriptIfTargeted(
  prisma: RouteDeps['prisma'],
  targetMessageId: string | undefined,
  channelId: string | undefined,
  result: AudioTranscriptionResult
): Promise<void> {
  if (
    targetMessageId === undefined ||
    result.success !== true ||
    result.content === undefined ||
    result.content.trim().length === 0
  ) {
    return;
  }
  const stt =
    result.sttEngine !== undefined && result.sttVersion !== undefined
      ? {
          engine: result.sttEngine,
          version: result.sttVersion,
          transcribedAt: new Date().toISOString(),
        }
      : undefined;
  try {
    await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: targetMessageId,
      channelId,
      transcript: result.content,
      stt,
    });
  } catch (err) {
    logger.warn(
      { err, targetMessageId, channelId },
      'Failed to update stored voice transcripts after re-transcription'
    );
  }
}

/**
 * POST /api/internal/ai/transcribe — transcribe audio attachments.
 *
 * Query parameters:
 * - wait=true: Wait for job completion using Redis pub/sub (no polling).
 *   `result.footerStyle` is resolved from the user's default and
 *   returned alongside the transcript.
 * - wait=false (default): Return job ID immediately. The caller is
 *   responsible for fetching the job result via polling; that path does
 *   NOT inject `footerStyle`, so a polling caller that wants the
 *   toggle must resolve user preferences separately. The sole caller
 *   (bot-client) always uses `?wait=true`, which keeps this safe.
 */
export const handleAiTranscribe = (deps: RouteDeps): RequestHandler => {
  const { cascadeResolver, aiQueue, queueEvents } = deps;
  if (aiQueue === undefined || queueEvents === undefined) {
    return (_req, res) => {
      sendError(res, ErrorResponses.serviceUnavailable('BullMQ queue not configured'));
    };
  }
  return asyncHandler(async (req: Request, res: Response) => {
    const startTime = Date.now();
    const waitForCompletion = req.query.wait === 'true';

    // Validate request body with Zod schema
    const parseResult = TranscribeRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendZodError(res, parseResult.error);
    }

    const { attachments, userId, channelId, enforceQuota, bypassCache, targetMessageId } =
      parseResult.data;
    const requestId = randomUUID();

    if (attachments.length === 0) {
      return sendError(res, ErrorResponses.internalError('No audio attachment provided'));
    }

    // Attachment URL flows through unchanged — ai-worker's AudioProcessor
    // fetches the Discord CDN URL directly (with SSRF validation).
    const audioAttachment = attachments[0];

    // Create audio transcription job using new job type
    const jobData = {
      requestId,
      jobType: JobType.AudioTranscription,
      attachment: audioAttachment,
      context: {
        userId: userId ?? 'system',
        channelId: channelId ?? 'api',
      },
      responseDestination: {
        type: 'api' as const,
      },
      ...(enforceQuota === true && { enforceQuota: true }),
      ...(bypassCache === true && { bypassCache: true }),
    };

    // Add job to queue with automatic validation
    // Throws error if validation fails (caught by asyncHandler)
    const job = await addValidatedJob(aiQueue, JobType.AudioTranscription, jobData, {
      jobId: `${JOB_PREFIXES.AUDIO_TRANSCRIPTION}${requestId}`,
      removeOnComplete: {
        age: INTERVALS.VOICE_TRANSCRIPT_TTL,
        count: QUEUE_CONFIG.COMPLETED_HISTORY_LIMIT,
      },
    });

    logger.info({ jobId: job.id, durationMs: Date.now() - startTime }, 'Created transcribe job');

    // If client wants to wait, use Redis pub/sub. `footerStyle` is
    // resolved only on this path because the sole caller (bot-client)
    // always invokes with `?wait=true`. An async-polling caller would
    // see `footerStyle: undefined` on the result, which the bot-client
    // treats as "render footer" (back-compat fallback) — if a future
    // caller adopts polling and needs the toggle, the resolution needs
    // to move into the non-wait branch (or run unconditionally).
    if (waitForCompletion) {
      try {
        const [result, footerStyle] = await Promise.all([
          job.waitUntilFinished(
            queueEvents,
            TIMEOUTS.JOB_WAIT
          ) as Promise<AudioTranscriptionResult>,
          resolveFooterStyle(cascadeResolver, userId, channelId),
        ]);

        logger.info(
          { jobId: job.id, durationMs: Date.now() - startTime },
          'Transcribe job completed'
        );

        await persistRerunTranscriptIfTargeted(deps.prisma, targetMessageId, channelId, result);

        // Inject the user-default `footerStyle` into the result so the
        // bot-client can gate the `-# via X` attribution line
        // without a separate roundtrip. Resolution runs in parallel with
        // the transcription job, so this adds zero latency on the hot path.
        const enrichedResult: AudioTranscriptionResult = {
          ...result,
          footerStyle,
        };

        return sendCustomSuccess(res, {
          jobId: job.id ?? requestId,
          requestId,
          status: JobStatus.Completed,
          result: enrichedResult,
          timestamp: new Date().toISOString(),
        });
      } catch (error) {
        logger.error({ err: error, jobId: job.id }, `Transcribe job ${job.id} failed`);

        return sendError(
          res,
          ErrorResponses.jobFailed(
            error instanceof Error ? error.message : 'Transcription failed or timed out'
          )
        );
      } finally {
        await job
          .remove()
          .catch(err =>
            logger.debug(
              { err, jobId: job.id },
              'Failed to remove completed standalone transcribe job'
            )
          );
      }
    }

    // Default: return job ID immediately
    sendCustomSuccess(res, {
      jobId: job.id ?? requestId,
      requestId,
      status: JobStatus.Queued,
    });
  });
};
