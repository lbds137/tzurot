/**
 * Audio-provider BYOK key resolution, shared by every TTS-producing job.
 *
 * Each provider's key authorizes ALL of that provider's audio endpoints —
 * TTS, STT, cloning. Extracted from AuthStep (which still consumes it for the
 * generation pipeline) so the TTS-regenerate job resolves keys through the
 * SAME mechanism instead of re-deriving the per-provider walk.
 *
 * Independent of the chat guest-mode decision: that verdict comes from
 * OpenRouter/LLM resolution, whereas these are provider-scoped lookups. Each
 * provider's OWN resolution result is the admission guard — a guest-mode
 * result or a missing key keeps that provider out of the map — so a user who
 * is a chat guest but holds a BYOK audio key still gets BYOK TTS/STT.
 * Per-provider resolution failure is logged and tolerated; the dispatcher
 * skips providers whose entry is missing from the map.
 */

import { type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { NoApiKeyAvailableError } from '../../services/ApiKeyResolver.js';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('audioProviderKeys');

/** The slice of ApiKeyResolver the audio walk needs — structural so tests can
 *  pass a stub without standing up the full resolver. */
export interface AudioKeyResolverLike {
  resolveApiKey(
    userId: string,
    provider: AIProvider
  ): Promise<{ apiKey?: string; isGuestMode: boolean; source: string }>;
}

/** Providers whose BYOK key feeds the TTS/STT dispatcher, in map-insertion
 *  order. Keep in sync with AudioProviderId's dispatcher-supported set. */
const AUDIO_KEY_PROVIDERS: { id: AudioProviderId; provider: AIProvider; failNote: string }[] = [
  {
    id: 'elevenlabs',
    provider: AIProvider.ElevenLabs,
    failNote: 'ElevenLabs key resolution failed, falling back to voice-engine',
  },
  {
    id: 'mistral',
    provider: AIProvider.Mistral,
    failNote: 'Mistral key resolution failed (non-fatal — TTS dispatcher will skip Mistral)',
  },
];

/**
 * Resolve audio-provider keys (ElevenLabs + Mistral) for one user. Returns a
 * map with an entry ONLY for providers whose key resolved to a non-guest,
 * non-undefined credential; an empty Map is expected for a keyless user.
 */
export async function resolveAudioProviderKeys(
  resolver: AudioKeyResolverLike | undefined,
  userId: string
): Promise<ReadonlyMap<AudioProviderId, string>> {
  const audioKeysBuilder = new Map<AudioProviderId, string>();
  if (!resolver) {
    return audioKeysBuilder;
  }
  // The lookups are independent (one per provider, no shared state) and both
  // sit on an uncached path for keyless users, so they run concurrently and
  // each owns its failure handling — one provider's error never affects the
  // other.
  const resolutions = await Promise.all(
    AUDIO_KEY_PROVIDERS.map(async ({ id, provider, failNote }) => {
      try {
        return { id, result: await resolver.resolveApiKey(userId, provider) };
      } catch (error) {
        if (error instanceof NoApiKeyAvailableError) {
          // Expected for BYOK-only audio providers: a user without their own
          // key hits this on EVERY job (negative results aren't cached). The
          // fallback is deterministic and the note already names it, so this
          // is compact debug — no stack, no err object.
          logger.debug({ userId, provider: id }, failNote);
        } else {
          // Unexpected resolution failure (DB down, an undecryptable or
          // misconfigured key) — keep the stack; this one IS an incident.
          // Deliberately tolerated for AUDIO keys even when the stored key is
          // unreadable: the text turn still works and voice degrades to the
          // self-hosted engine, unlike the LLM key where silence demoted the
          // user's model tier.
          logger.warn({ err: error, userId }, failNote);
        }
        return { id, result: undefined };
      }
    })
  );

  // Populate in providers-array order (Promise.all preserves it) so map
  // insertion order stays deterministic regardless of resolution timing.
  for (const { id, result } of resolutions) {
    if (result !== undefined && !result.isGuestMode && result.apiKey !== undefined) {
      audioKeysBuilder.set(id, result.apiKey);
      logger.debug({ userId, source: result.source, provider: id }, 'Resolved audio API key');
    }
  }
  return audioKeysBuilder;
}
