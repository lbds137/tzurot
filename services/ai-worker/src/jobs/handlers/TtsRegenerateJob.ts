/**
 * TTS Regenerate Job
 *
 * Re-synthesizes one stored (edited) reply's voice audio through the SAME
 * TTS path a generation uses — same TtsConfigResolver config resolution, same
 * BYOK audio-key walk, same dispatcher fallback walk, same 300s budget, same
 * Redis storage. Config and voice overrides are the reply author's (`userId`);
 * audio keys are the authenticated caller's (`payerUserId`), and when the two
 * differ only a voice already in the caller's provider account is used.
 * Consumed via the BullMQ return value by api-gateway's tts-regenerate route (a
 * synchronous job-wait, like audio-transcription's wait=true branch).
 *
 * The route already gated on voice being ON before enqueueing; this handler
 * RE-CHECKS it defensively because voice can flip (personality flag or Voice
 * Response Mode) between enqueue and execution — a skip here means no bill.
 *
 * The BullMQ return value IS the delivery: the route long-polls it via
 * waitUntilFinished. Like transcription, the result is NOT published to the
 * Redis stream — bot-client tracks the route response, not a stream event for
 * a job it never saw.
 */

import type { Job } from 'bullmq';
import {
  ttsRegenerateJobDataSchema,
  type TtsRegenerateJobData,
  type TtsRegenerateResult,
} from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { ConfigCascadeResolver, TtsConfigResolver } from '@tzurot/config-resolver';
import {
  resolveAudioProviderKeys,
  type AudioKeyResolverLike,
} from '../../services/voice/audioProviderKeys.js';
import { synthesizeAndStoreTtsAudio } from '../../services/voice/ttsSynthesisRunner.js';

const logger = createLogger('TtsRegenerateJob');

export interface TtsRegenerateJobDeps {
  prisma: TtsRegeneratePrisma;
  ttsConfigResolver: TtsConfigResolver;
  /** Optional so test fixtures without a resolver can construct the deps. */
  apiKeyResolver?: AudioKeyResolverLike;
  cascadeResolver?: ConfigCascadeResolver;
}

/** Minimal Prisma surface the job reads. */
interface TtsRegeneratePrisma {
  personality: {
    findFirst(args: {
      where: { id: string };
      select: { voiceEnabled: true; slug: true };
    }): Promise<{ voiceEnabled: boolean; slug: string } | null>;
  };
}

export async function processTtsRegenerateJob(
  job: Job<TtsRegenerateJobData>,
  deps: TtsRegenerateJobDeps
): Promise<TtsRegenerateResult> {
  // Fail closed on a job lacking the payer: nothing parses the full job on the
  // consume side, and an undefined payer would otherwise quietly run as
  // "different payer". Only this field is checked, so blank text still takes the
  // skip below.
  if (!ttsRegenerateJobDataSchema.pick({ payerUserId: true }).safeParse(job.data).success) {
    throw new Error('TTS regeneration job is missing its payer');
  }

  const { text, userId, payerUserId, personalityId, channelId, requestId } = job.data;

  // Nothing to speak (the stored reply is empty): same skip shape as voice-off,
  // before any key resolution or synthesis.
  if (text.trim() === '') {
    logger.info({ jobId: job.id, personalityId }, 'TTS regenerate skipped: empty text');
    return { requestId, success: true, status: 'skipped' };
  }

  // Defensive voice-off re-check (mirrors the route's pre-gate). `voice-only`
  // does NOT block: the reply being regenerated already carried audio.
  const [personality, overrides] = await Promise.all([
    deps.prisma.personality.findFirst({
      where: { id: personalityId },
      select: { voiceEnabled: true, slug: true },
    }),
    deps.cascadeResolver
      ? deps.cascadeResolver.resolveOverrides(userId, personalityId, channelId)
      : Promise.resolve(undefined),
  ]);
  // Fail closed like TTSStep.shouldRunTTS: no resolver (or no mode) means skip.
  if (personality?.voiceEnabled !== true || (overrides?.voiceResponseMode ?? 'never') === 'never') {
    logger.info(
      { jobId: job.id, personalityId, voiceEnabled: personality?.voiceEnabled === true },
      'TTS regenerate skipped: voice turned off'
    );
    return { requestId, success: true, status: 'skipped' };
  }

  // Resolve effective config (user override → user default → personality
  // default → free default → hardcoded fallback). The DB-side resolver
  // already handles all caching; we just call it.
  const { config: resolvedConfig } = await deps.ttsConfigResolver.resolveConfig(
    userId,
    personalityId,
    { id: personalityId }
  );

  // Same BYOK audio-key walk the generation pipeline's AuthStep performs, for
  // the PAYER — an empty Map is expected for a keyless user (voice-engine
  // fallback). Pinned by ttsRegeneratePayerChain.test.ts.
  const audioProviderKeys = await resolveAudioProviderKeys(deps.apiKeyResolver, payerUserId);

  const outcome = await synthesizeAndStoreTtsAudio({
    text,
    slug: personality.slug,
    resolvedConfig,
    audioProviderKeys,
    existingVoiceOnly: payerUserId !== userId,
    jobId: job.id ?? requestId,
  });

  if (outcome === null) {
    // No Redis key means bot-client has nothing to reattach — the caller's
    // edit already succeeded, so this surfaces as a job failure, not a skip.
    throw new Error(
      'TTS regeneration synthesized no storable audio (missing job id or Redis write failed)'
    );
  }

  logger.info(
    {
      jobId: job.id,
      personalityId,
      key: outcome.key,
      contentType: outcome.contentType,
      providerUsed: outcome.providerUsed,
      usedFallback: outcome.usedFallback,
    },
    'TTS regenerate audio stored'
  );

  return {
    requestId,
    success: true,
    status: 'regenerated',
    key: outcome.key,
    contentType: outcome.contentType,
    providerUsed: outcome.providerUsed,
    usedFallback: outcome.usedFallback,
  };
}
