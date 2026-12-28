/**
 * Voice Registration Service
 *
 * Handles lazy voice registration with the voice-engine service.
 * On first TTS request for a personality, fetches the reference audio from
 * api-gateway and registers it with the voice engine. Caches registration
 * status in-memory (TTLCache, 30 min) to avoid redundant registration calls.
 * The engine voice id and every cache key are the versioned voice key
 * (`{slug}_{version}`), so a replaced sample registers as a new voice.
 */

import { ZodError } from 'zod';

import { isTransientNetworkError } from '@tzurot/common-types/constants/error';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';
import { buildVoiceKey } from '@tzurot/common-types/utils/ttsVoiceKey';
import { VoiceEngineError, type VoiceEngineClient } from './VoiceEngineClient.js';
import { fetchVoiceReference } from './voiceReferenceHelper.js';

const logger = createLogger('VoiceRegistrationService');

/** TTL for successful registration cache entries (30 minutes) */
const REGISTRATION_CACHE_TTL_MS = 30 * 60 * 1000;
/** TTL for failed registration cache entries (5 minutes) — suppresses retry storms
 * when a personality has a misconfigured voice reference (404, bad audio, etc.) */
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;

/** Max number of cached registration statuses */
const REGISTRATION_CACHE_MAX_SIZE = 200;

export class VoiceRegistrationService {
  private readonly registrationCache: TTLCache<boolean>;
  /** Negative cache — suppresses retries for voice keys with known failures (404, timeout) */
  private readonly negativeCache: TTLCache<string>;
  /** In-flight registration promises to prevent concurrent duplicate registrations */
  private readonly inflight = new Map<string, Promise<void>>();

  /** The underlying voice engine client (exposed for callers that need both services). */
  readonly client: VoiceEngineClient;

  constructor(voiceEngineClient: VoiceEngineClient) {
    this.client = voiceEngineClient;
    this.registrationCache = new TTLCache<boolean>({
      ttl: REGISTRATION_CACHE_TTL_MS,
      maxSize: REGISTRATION_CACHE_MAX_SIZE,
    });
    this.negativeCache = new TTLCache<string>({
      ttl: NEGATIVE_CACHE_TTL_MS,
      maxSize: REGISTRATION_CACHE_MAX_SIZE,
    });
  }

  /**
   * Ensure a voice is registered with the voice-engine service.
   * Checks cache first, deduplicates concurrent calls for the same voice key,
   * then queries voice-engine and registers if needed.
   *
   * @throws Error if voice reference cannot be fetched or registration fails
   */
  async ensureVoiceRegistered(slug: string, version: string): Promise<void> {
    const voiceKey = buildVoiceKey(slug, version);

    // Check positive cache
    if (this.registrationCache.get(voiceKey) === true) {
      return;
    }

    // Check negative cache — avoid retrying known failures
    const failReason = this.negativeCache.get(voiceKey);
    if (failReason !== null) {
      throw new Error(`Voice registration for "${slug}" recently failed: ${failReason}`);
    }

    // Deduplicate concurrent registration attempts for the same voice key
    const existing = this.inflight.get(voiceKey);
    if (existing !== undefined) {
      return existing;
    }

    const promise = this.doRegister(slug, version)
      .catch(error => {
        const reason = error instanceof Error ? error.message : String(error);

        // Transient errors (connection failures, 502/503) indicate cold start or
        // sleeping service — don't negatively cache so the next request retries immediately.
        if (isTransientNetworkError(error) || isTransientServiceError(error)) {
          logger.warn({ slug, reason }, 'Voice registration failed (transient error — not cached)');
        } else {
          this.negativeCache.set(voiceKey, reason);
          logger.warn({ slug, reason }, 'Voice registration failed — cached for 5 min');
        }

        throw error; // Re-throw so TTSStep sees the error
      })
      .finally(() => this.inflight.delete(voiceKey));
    this.inflight.set(voiceKey, promise);
    return promise;
  }

  private async doRegister(slug: string, version: string): Promise<void> {
    const voiceKey = buildVoiceKey(slug, version);

    // Check if already registered on the voice-engine
    try {
      const voices = await this.client.listVoices();
      if (voices.includes(voiceKey)) {
        this.registrationCache.set(voiceKey, true);
        return;
      }
    } catch (error) {
      // A ZodError means the voice-engine /v1/voices response drifted from its
      // contract (a programming error, NOT a transient) — log at ERROR so it's
      // distinguishable from a cold-start network failure (the warn case). Either
      // way we fall through and attempt registration.
      if (error instanceof ZodError) {
        logger.error(
          { err: error, slug },
          'voice-engine /v1/voices response failed schema validation (contract drift)'
        );
      } else {
        logger.warn({ err: error, slug }, 'Failed to list voices, attempting registration');
      }
    }

    // Fetch reference audio from api-gateway
    const { audioBuffer, contentType } = await fetchVoiceReference(slug, version);

    // Register with voice-engine
    logger.info({ slug, audioSize: audioBuffer.length }, 'Registering voice with voice-engine');
    await this.client.registerVoice(voiceKey, audioBuffer, contentType);

    this.registrationCache.set(voiceKey, true);
    logger.info({ slug }, 'Voice registered successfully');
  }

  /**
   * Drop the positive and negative cache entries of one slug, across all its
   * versions. A slug never contains `_`, so the `{slug}_` prefix cannot match
   * another character's keys. Needed because a sample removed and then uploaded
   * again would otherwise stay cached as registered (or failed) for the TTL.
   */
  forgetSlug(slug: string): void {
    const prefix = `${slug}_`;
    this.registrationCache.invalidateByPrefix(prefix);
    this.negativeCache.invalidateByPrefix(prefix);
  }

  /** Clear registration caches (for testing). */
  clearCache(): void {
    this.registrationCache.clear();
    this.negativeCache.clear();
  }
}

/**
 * Check if an error is a transient HTTP service error (502/503/504).
 * - 502: Railway load balancer is up but the app hasn't bound its port yet
 * - 503: Voice engine HTTP server is up but models haven't finished loading
 * - 504: Railway load balancer timeout during slow boot
 * None should be negatively cached — the next request should retry immediately.
 */
function isTransientServiceError(error: unknown): boolean {
  if (!(error instanceof VoiceEngineError)) {
    return false;
  }
  return error.status === 502 || error.status === 503 || error.status === 504;
}
