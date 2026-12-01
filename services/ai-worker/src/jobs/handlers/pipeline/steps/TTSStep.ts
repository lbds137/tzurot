/**
 * TTS Step
 *
 * Post-generation step that synthesizes the AI response into audio.
 * Non-critical: errors are caught and logged, text response is still delivered.
 *
 * Prerequisites checked before synthesis:
 * - Generation succeeded (result.success === true)
 * - Personality has voice enabled (voiceEnabled === true)
 * - Config cascade allows TTS (voiceResponseMode !== 'never')
 * - If voiceResponseMode === 'voice-only', the trigger was a voice message
 *
 * The actual provider selection + fallback walk lives in `TtsDispatcher`,
 * which reads `ResolvedTtsConfig` (from `TtsConfigResolver`) plus
 * `audioProviderKeys` from `ResolvedAuth`. This step's job is the pipeline
 * glue: prerequisite checks, config resolution, dispatch with the outer
 * 300s budget, and Redis storage of the normalized output.
 */

import { type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { isVoiceEnabled } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { TtsConfigResolver } from '@tzurot/config-resolver';
import type { IPipelineStep, GenerationContext } from '../types.js';
import { synthesizeAndStoreTtsAudio } from '../../../../services/voice/ttsSynthesisRunner.js';
import { resetTtsProviderRegistry } from '../../../../services/voice/ttsProviderRegistry.js';

const logger = createLogger('TTSStep');

/** @internal Test-only — reset cached provider singletons between test files. */
export function resetTTSStepState(): void {
  resetTtsProviderRegistry();
}

export class TTSStep implements IPipelineStep {
  readonly name = 'TTSStep';

  /**
   * @param ttsConfigResolver - Resolves the user's effective TTS config from
   *   the (user, personality) pair. Optional in the constructor signature so
   *   tests that don't exercise TTS can construct the step without standing
   *   up a Prisma client. When undefined, TTS is skipped entirely.
   */
  constructor(private readonly ttsConfigResolver?: TtsConfigResolver) {}

  async process(context: GenerationContext): Promise<GenerationContext> {
    if (!this.shouldRunTTS(context)) {
      return context;
    }

    const { personality } = context.job.data;
    const slug = personality.slug;
    const text = context.result?.content;

    if (text === undefined || text.length === 0) {
      return context;
    }

    if (this.ttsConfigResolver === undefined) {
      logger.debug('No TtsConfigResolver wired — skipping TTS');
      return context;
    }

    try {
      // Resolve effective config (user override → user default → personality
      // default → free default → hardcoded fallback). The DB-side resolver
      // already handles all caching; we just call it.
      const userId = context.job.data.context.userId;
      const { config: resolvedConfig } = await this.ttsConfigResolver.resolveConfig(
        userId,
        personality.id,
        { id: personality.id }
      );

      // Build dispatcher inputs. The audioProviderKeys map carries any BYOK
      // credentials the user has set (populated by AuthStep — empty Map is
      // expected for a user with no audio keys; chat guest mode does NOT imply
      // an empty map, since audio keys resolve per provider). Typed fallback
      // avoids a narrowing cast at the dispatcher boundary.
      const audioProviderKeys =
        context.auth?.audioProviderKeys ?? new Map<AudioProviderId, string>();

      const ttsResult = await synthesizeAndStoreTtsAudio({
        text,
        slug,
        resolvedConfig,
        audioProviderKeys,
        jobId: context.job.id ?? context.job.data.requestId,
      });

      if (ttsResult !== null && context.result?.metadata !== undefined) {
        context.result.metadata.ttsAudioKey = ttsResult.key;
        context.result.metadata.ttsAudioContentType = ttsResult.contentType;
        // Attribution: report what ACTUALLY produced the audio. If the
        // dispatcher fell through from the configured provider to a
        // fallback, the bot-client's diagnostic UI surfaces the divergence
        // so silent fallbacks don't masquerade as the requested provider.
        context.result.metadata.ttsProviderUsed = ttsResult.providerUsed;
        context.result.metadata.ttsUsedFallback = ttsResult.usedFallback;
        if (ttsResult.notices !== undefined && ttsResult.notices.length > 0) {
          context.result.metadata.ttsNotices = ttsResult.notices;
        }
        // Record TTS attribution in the diagnostic flight recorder so the
        // /inspect Token Budget view can render "TTS: provider (via fallback)".
        // Must run before the orchestrator stores the final diagnostic log
        // so the saved log carries the TTS fields.
        context.diagnosticCollector?.recordTtsDispatch({
          providerUsed: ttsResult.providerUsed,
          usedFallback: ttsResult.usedFallback,
        });
        logger.info(
          {
            slug,
            audioSize: ttsResult.audioSize,
            contentType: ttsResult.contentType,
            key: ttsResult.key,
            providerUsed: ttsResult.providerUsed,
            usedFallback: ttsResult.usedFallback,
            noticeCount: ttsResult.notices?.length ?? 0,
          },
          'TTS audio stored in Redis'
        );
      }
    } catch (error) {
      // Non-critical: log warning and return context unchanged (text still delivered)
      logger.warn({ err: error, slug }, 'TTS synthesis failed, delivering text-only response');
    }

    return context;
  }

  private shouldRunTTS(context: GenerationContext): boolean {
    if (context.result?.success !== true) {
      return false;
    }

    // A reroll swaps the text of an existing reply in place; it never produces
    // new audio, so synthesis would only bill a TTS call whose output nothing
    // attaches. The voice clip of a voiced reroll is regenerated afterward by
    // bot-client's tts-regenerate call from the committed text, so skipping
    // here is intentional.
    if (context.job.data.context.reroll !== undefined) {
      return false;
    }

    const { personality } = context.job.data;
    if (!isVoiceEnabled(personality)) {
      return false;
    }

    const voiceResponseMode = context.configOverrides?.voiceResponseMode ?? 'never';

    if (voiceResponseMode === 'never') {
      return false;
    }

    if (voiceResponseMode === 'voice-only') {
      const isVoiceMessage = context.job.data.context.isVoiceMessage === true;
      if (!isVoiceMessage) {
        logger.debug('voiceResponseMode is voice-only but trigger was not a voice message');
        return false;
      }
    }

    return true;
  }
}
