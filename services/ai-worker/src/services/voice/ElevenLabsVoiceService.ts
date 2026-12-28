/**
 * ElevenLabs Voice Service
 *
 * Manages auto-cloned ElevenLabs voices for BYOK users. Mirrors the
 * VoiceRegistrationService pattern: lazy voice cloning from reference audio,
 * in-memory TTL cache, negative cache, and in-flight dedup.
 *
 * Voice lifecycle:
 * 1. First TTS for a slug + sample version: fetch reference audio from gateway,
 *    delete the account's superseded copies of the slug, clone via ElevenLabs
 *    /v1/voices/add → cache voice_id
 * 2. Subsequent TTS: return cached voice_id (30-min TTL)
 * 3. Cache miss after expiry: list user's voices → find by name → re-cache
 *    (no re-clone — cloned voices persist in ElevenLabs account)
 *
 * If the list cannot be read (after retries), no clone is attempted: the call
 * throws ElevenLabsVoiceListUnavailableError and the dispatcher falls back.
 *
 * `findExistingVoice` is the lookup-only entry point: step 2 or 3, never step 1.
 *
 * Voice naming: "tzurot-{slug}_{version}" — identifiable in ElevenLabs dashboard.
 */

import { TTS_VOICE_NAME_PREFIX } from '@tzurot/common-types/constants/ai';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { sha256Hex } from '@tzurot/common-types/utils/sha256Hex';
import { buildTtsVoiceName, buildVoiceKey } from '@tzurot/common-types/utils/ttsVoiceKey';
import { withRetry, RetryError } from '../../utils/retry.js';
import { CloneCacheKernel } from './CloneCacheKernel.js';
import {
  elevenLabsCloneVoice,
  elevenLabsListVoices,
  elevenLabsDeleteVoice,
  ElevenLabsApiError,
  ElevenLabsVoiceListUnavailableError,
  type ElevenLabsVoiceInfo,
} from './ElevenLabsClient.js';
import { isDeterministicFailure } from './deterministicFailure.js';
import { deleteSupersededVoices } from './supersededVoices.js';
import { fetchVoiceReference } from './voiceReferenceHelper.js';

const logger = createLogger('ElevenLabsVoiceService');

/** TTL for successful clone cache entries (30 minutes) */
const CLONE_CACHE_TTL_MS = 30 * 60 * 1000;
/** TTL for failed clone cache entries (5 minutes) */
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
/** Max cached entries */
const CACHE_MAX_SIZE = 200;
/**
 * Global budget for the voice-list retries. The check runs only before an
 * attempt starts, and one list call can take up to 15 s, so the worst case is
 * about 30 s. The retries run inside ElevenLabsTtsProvider's `evictionLock`,
 * so every other key's prepare waits that long too. Not pinned by a test.
 */
const LIST_GLOBAL_TIMEOUT_MS = 20_000;

interface EvictAndCloneOptions {
  slug: string;
  apiKey: string;
  voices: ElevenLabsVoiceInfo[];
  voiceName: string;
  audioBuffer: Buffer;
  contentType: string;
  description: string;
}

export class ElevenLabsVoiceService {
  private readonly cloneCache = new CloneCacheKernel({
    positiveTtlMs: CLONE_CACHE_TTL_MS,
    negativeTtlMs: NEGATIVE_CACHE_TTL_MS,
    maxSize: CACHE_MAX_SIZE,
  });

  /**
   * Ensure a voice is cloned for the given personality slug and sample version.
   *
   * @returns The ElevenLabs voice_id to use for TTS
   * @throws ElevenLabsVoiceListUnavailableError if the account list cannot be read (no clone attempted)
   * @throws Error if reference audio cannot be fetched or clone fails
   */
  async ensureVoiceCloned(slug: string, version: string, apiKey: string): Promise<string> {
    const cacheKey = this.buildCacheKey(buildVoiceKey(slug, version), apiKey);

    return this.cloneCache.resolve({
      cacheKey,
      describe: `ElevenLabs voice clone for "${slug}"`,
      work: () => this.doEnsureCloned(slug, version, apiKey),
      classifyFailure: (error, reason) => {
        // Rate limit (429) is transient — don't negatively cache
        if (error instanceof ElevenLabsApiError && error.isRateLimited) {
          logger.warn({ slug, reason }, 'ElevenLabs voice clone rate limited (not cached)');
          return null;
        }
        if (error instanceof ElevenLabsVoiceListUnavailableError) {
          // No clone was attempted. Cache for the usual 5 min so an outage does
          // not repeat the list retries on every reply. Includes a list 429,
          // which arrives wrapped; only a clone 429 goes uncached above.
          logger.warn(
            { slug, reason },
            'ElevenLabs voice list unavailable — no clone attempted, cached for 5 min'
          );
          return reason;
        }
        logger.warn({ slug, reason }, 'ElevenLabs voice clone failed — cached for 5 min');
        return reason;
      },
    });
  }

  /**
   * Look up a voice already in the key's account. Never clones, evicts or
   * deletes, for callers whose key belongs to someone other than the voice's
   * author.
   *
   * Deliberately outside `cloneCache.resolve`: the key is shared with the
   * account holder's own normal use, so a miss here must not be negatively
   * cached (it would block their next clone), and an in-flight lookup must not
   * be joined by a caller that wants a clone. Nothing is written to any cache,
   * and the negative cache is not read.
   *
   * The positive cache must not be written either. A cached voice counts as
   * warm, and `evictAndClone` skips warm voices, so a lookup by another person
   * would shield the voice from the account holder's own eviction. Pinned by
   * ElevenLabsVoiceService.test.ts ("lookup hit, then a voice-limit clone may
   * evict that voice").
   *
   * @throws Error when the account holds no such voice; list errors propagate
   */
  async findExistingVoice(slug: string, version: string, apiKey: string): Promise<string> {
    const cached = this.cloneCache.getCached(
      this.buildCacheKey(buildVoiceKey(slug, version), apiKey)
    );
    if (cached !== null) {
      return cached;
    }

    const voiceName = buildTtsVoiceName(slug, version);
    const voices = await elevenLabsListVoices(apiKey);
    const existing = voices.find(v => v.name === voiceName);
    if (existing === undefined) {
      throw new Error(`No existing ElevenLabs voice for "${slug}"`);
    }
    logger.info({ slug, voiceId: existing.voiceId }, 'Found existing ElevenLabs voice');
    return existing.voiceId;
  }

  private async doEnsureCloned(slug: string, version: string, apiKey: string): Promise<string> {
    const voiceName = buildTtsVoiceName(slug, version);

    // 1. List voices → find existing → cache & return. A failed list throws
    // ElevenLabsVoiceListUnavailableError: no clone is attempted without the list.
    // Also used to find superseded copies (step 3) and eviction candidates (step 4)
    const voices = await this.listVoicesWithRetry(slug, apiKey);
    const existing = voices.find(v => v.name === voiceName);
    if (existing !== undefined) {
      logger.info({ slug, voiceId: existing.voiceId }, 'Found existing ElevenLabs voice');
      return existing.voiceId;
    }

    // 2. Fetch reference audio from api-gateway
    const { audioBuffer, contentType } = await fetchVoiceReference(slug, version);
    const description = `Auto-cloned by Tzurot for personality "${slug}"`;

    // 3. Delete superseded copies of this slug first, so the clone takes no extra slot
    const remaining = await deleteSupersededVoices({
      voices,
      slug,
      currentName: voiceName,
      deleteVoice: voice => elevenLabsDeleteVoice(voice.voiceId, apiKey),
    });

    // 4. Clone — with eviction fallback on voice limit error
    try {
      logger.info({ slug, audioSize: audioBuffer.length }, 'Cloning voice via ElevenLabs');
      const { voiceId } = await elevenLabsCloneVoice({
        name: voiceName,
        audioBuffer,
        contentType,
        apiKey,
        description,
      });

      logger.info({ slug, voiceId }, 'ElevenLabs voice cloned and cached');
      return voiceId;
    } catch (error) {
      if (error instanceof ElevenLabsApiError && error.isVoiceLimitError) {
        logger.warn({ slug }, 'Voice slot limit reached, attempting eviction');
        return this.evictAndClone({
          slug,
          apiKey,
          voices: remaining,
          voiceName,
          audioBuffer,
          contentType,
          description,
        });
      }
      throw error;
    }
  }

  /**
   * Evict a stale tzurot-prefixed voice and retry the clone.
   *
   * Eviction candidates: tzurot-prefixed voices NOT in the warm clone cache
   * (recently used) and NOT in the inflight map (mid-clone). This is
   * approximate LRU — warm voices survive, cold voices get evicted.
   *
   * Race note: two concurrent requests for the same API key may both hit the
   * voice limit and independently call evictAndClone. If both pick the same
   * victim, one delete returns 404 (swallowed — slot is already freed). Both
   * then retry the clone; whichever finishes second may hit the limit again →
   * negatively cached for 5 min. Low probability and self-healing.
   */
  private async evictAndClone(opts: EvictAndCloneOptions): Promise<string> {
    const { slug, apiKey, voices, voiceName, audioBuffer, contentType, description } = opts;
    const keyDigest = this.getKeyDigest(apiKey);

    const candidates = voices.filter(v => {
      if (!v.name.startsWith(TTS_VOICE_NAME_PREFIX)) {
        return false;
      }
      // Defense-in-depth: voice could be created externally between list and clone
      if (v.name === voiceName) {
        return false;
      }
      const candidateVoiceKey = v.name.slice(TTS_VOICE_NAME_PREFIX.length);
      const candidateKey = `${candidateVoiceKey}:${keyDigest}`;
      return !this.cloneCache.has(candidateKey) && !this.cloneCache.hasInflight(candidateKey);
    });

    if (candidates.length === 0) {
      throw new Error(
        `No evictable voices found for "${slug}" — all tzurot voices are warm in cache`
      );
    }

    // Pick first candidate — ElevenLabs response order is arbitrary, but any cold voice is valid
    const victim = candidates[0];
    logger.info(
      {
        slug,
        evictedVoice: victim.name,
        evictedVoiceId: victim.voiceId,
        candidateCount: candidates.length,
      },
      'Evicting stale voice to free slot'
    );

    try {
      await elevenLabsDeleteVoice(victim.voiceId, apiKey);
    } catch (err) {
      // Concurrent eviction already freed this slot — proceed to clone
      if (err instanceof ElevenLabsApiError && err.status === 404) {
        logger.info(
          { slug, evictedVoice: victim.name },
          'Victim already deleted (concurrent eviction)'
        );
      } else {
        throw err;
      }
    }

    // Clear any stale negative cache for the evicted voice's key so it can be
    // re-cloned immediately if requested (rather than waiting for 5-min expiry)
    const victimVoiceKey = victim.name.slice(TTS_VOICE_NAME_PREFIX.length);
    this.cloneCache.deleteNegative(`${victimVoiceKey}:${keyDigest}`);

    // Retry clone
    const { voiceId } = await elevenLabsCloneVoice({
      name: voiceName,
      audioBuffer,
      contentType,
      apiKey,
      description,
    });

    logger.info({ slug, voiceId, evictedVoice: victim.name }, 'Voice cloned after eviction');
    return voiceId;
  }

  /**
   * List the account's voices, retrying transient failures. A deterministic
   * failure (`isTransient === false`, e.g. a 401) is not retried. Throws
   * ElevenLabsVoiceListUnavailableError once the list cannot be read.
   */
  private async listVoicesWithRetry(slug: string, apiKey: string): Promise<ElevenLabsVoiceInfo[]> {
    try {
      const result = await withRetry(() => elevenLabsListVoices(apiKey), {
        maxAttempts: 3,
        initialDelayMs: 500,
        maxDelayMs: 4000,
        globalTimeoutMs: LIST_GLOBAL_TIMEOUT_MS,
        operationName: `ElevenLabs voice list (${slug})`,
        logger,
        shouldRetry: error => !isDeterministicFailure(error),
      });
      return result.value;
    } catch (error) {
      // withRetry wraps both exhaustion and fast-fail in RetryError; `attempts`
      // is the honest count for either.
      const listError = error instanceof RetryError ? error.lastError : error;
      const attempts = error instanceof RetryError ? error.attempts : 1;
      logger.warn({ err: listError, slug, attempts }, 'ElevenLabs voice list unavailable');
      throw new ElevenLabsVoiceListUnavailableError(
        listError instanceof Error ? listError.message : String(listError)
      );
    }
  }

  /** Cache key: voice key + API key digest (different users = different entries) */
  private buildCacheKey(voiceKey: string, apiKey: string): string {
    return `${voiceKey}:${this.getKeyDigest(apiKey)}`;
  }

  /**
   * Fixed-width SHA-256 digest of the whole API key for cache key differentiation,
   * so no key material appears in cache keys and keys of any length stay distinct.
   */
  private getKeyDigest(apiKey: string): string {
    return sha256Hex(apiKey, { length: 16 });
  }

  /**
   * Invalidate cached voice for a specific slug + sample version + API key.
   * Used by TTSStep when ElevenLabs returns 404 (voice deleted externally)
   * to force re-cloning on the next ensureVoiceCloned() call.
   */
  invalidateVoice(slug: string, version: string, apiKey: string): void {
    this.cloneCache.invalidate(this.buildCacheKey(buildVoiceKey(slug, version), apiKey));
  }

  /** @internal Clear all caches (for testing only). */
  clearCache(): void {
    this.cloneCache.clear();
  }
}
