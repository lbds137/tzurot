/**
 * POST /api/internal/ai/transcribe
 * Transcribe audio attachments via ElevenLabs STT (BYOK) or voice-engine
 */

import { type Request, type Response, type RequestHandler } from 'express';
import { randomUUID } from 'crypto';
import { JobStatus, JobType, JOB_PREFIXES } from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { TranscribeRequestSchema } from '@tzurot/common-types/schemas/api/transcribe';
import {
  FooterStyleSchema,
  normalizeLegacyConfigOverrides,
} from '@tzurot/common-types/schemas/api/configOverrides';
import {
  DEFAULT_FOOTER_STYLE,
  type FooterStyle,
} from '@tzurot/common-types/constants/footerVocabulary';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type AudioTranscriptionResult } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { addValidatedJob } from '../../utils/validatedQueue.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('AIRouter');

/**
 * Resolve the user's `footerStyle` user-default for the STT footer
 * attribution line. Hardcoded default is `compact`; only a user-default `off`
 * (or a stored legacy `showModelFooter: false`, mapped by
 * `normalizeLegacyConfigOverrides`) suppresses the attribution. Returns the
 * default for unknown users so the attribution keeps showing in the "system"
 * / unprovisioned case.
 *
 * Inlined here (rather than going through the full ConfigCascadeResolver)
 * because the cascade is overkill for one field with no personality or
 * channel scope.
 */
async function resolveFooterStyle(prisma: PrismaClient, discordId: string): Promise<FooterStyle> {
  if (discordId === 'system') {
    return DEFAULT_FOOTER_STYLE;
  }
  try {
    const user = await prisma.user.findFirst({
      // eslint-disable-next-line no-restricted-syntax -- transcribe endpoint receives the Discord ID directly in the request body (not via requireProvisionedUser middleware); a single non-cascading lookup keyed on it is the simplest way to read the user-default
      where: { discordId },
      select: { configDefaults: true },
    });
    // Prisma's `Json?` can be an array or primitive, and an unrelated invalid
    // field must not hide this one, so only the one field is validated; any
    // shape that does not yield a valid style fails open to the default.
    const defaults = normalizeLegacyConfigOverrides(user?.configDefaults ?? null);
    if (defaults === null || typeof defaults !== 'object' || Array.isArray(defaults)) {
      return DEFAULT_FOOTER_STYLE;
    }
    const parsed = FooterStyleSchema.safeParse((defaults as Record<string, unknown>).footerStyle);
    return parsed.success ? parsed.data : DEFAULT_FOOTER_STYLE;
  } catch (err) {
    // Fail-open: any DB hiccup leaves the attribution showing — preserves the
    // historical behavior rather than silently suppressing on a transient.
    logger.warn({ err, discordId }, 'footerStyle lookup failed; defaulting');
    return DEFAULT_FOOTER_STYLE;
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
  const { prisma, aiQueue, queueEvents } = deps;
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

    const { attachments, userId } = parseResult.data;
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
        channelId: 'api',
      },
      responseDestination: {
        type: 'api' as const,
      },
    };

    // Add job to queue with automatic validation
    // Throws error if validation fails (caught by asyncHandler)
    const job = await addValidatedJob(aiQueue, JobType.AudioTranscription, jobData, {
      jobId: `${JOB_PREFIXES.AUDIO_TRANSCRIPTION}${requestId}`,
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
          resolveFooterStyle(prisma, userId ?? 'system'),
        ]);

        logger.info(
          { jobId: job.id, durationMs: Date.now() - startTime },
          'Transcribe job completed'
        );

        // Inject the user-default `footerStyle` into the result so the
        // bot-client can gate the `-# Transcript: X` attribution line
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
