/**
 * MistralTtsProvider
 *
 * `TtsProvider` adapter for Mistral's Voxtral TTS. Unlike `ElevenLabsTtsProvider`
 * which wraps the existing `ElevenLabsVoiceService`, Mistral has no legacy
 * voice service — the lifecycle (lazy-clone, cache, eviction-mutex) lives
 * directly on this class.
 *
 * Lifecycle (mirrors ElevenLabsVoiceService.ensureVoiceCloned semantics):
 *   1. Check positive cache (voice key + apiKey digest → voiceId, 30-min TTL)
 *   2. Check negative cache (5-min TTL on failures, prevents retry storms)
 *   3. Inflight dedup — concurrent prepare() calls for same voice key share one promise
 *   4. List voices via `GET /v1/audio/voices`, find by name `tzurot-{slug}_{version}`
 *   5. If not found, fetch reference audio from gateway, delete the account's
 *      superseded copies of the slug, clone via
 *      `POST /v1/audio/voices`, cache the returned voice_id
 *   6. **Eviction mutex** serializes the list-then-clone critical section to
 *      prevent the concurrent-clone-double-write race (per three-council
 *      reconciled design)
 *
 * With `ctx.existingVoiceOnly`, `prepare()` instead looks the voice up (step 1,
 * then step 4) and never clones: no in-flight dedup, no negative cache, and a
 * miss or a truncated list without a match throws.
 *
 * Mistral slot quota behavior is undocumented (smoke test didn't probe). If
 * a future MistralApiError surfaces a slot-limit error, eviction code is
 * straightforward to add (mirror ElevenLabsVoiceService.evictAndClone).
 */

import {
  buildPreparedVoiceId,
  type PreparedTts,
  type ResolvedTtsConfig,
  type TtsCapabilities,
  type TtsContext,
  type TtsProvider,
  type TtsProviderId,
} from '@tzurot/common-types/services/tts/TtsProvider';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { sha256Hex } from '@tzurot/common-types/utils/sha256Hex';
import { buildTtsVoiceName, buildVoiceKey } from '@tzurot/common-types/utils/ttsVoiceKey';
import { CloneCacheKernel } from '../CloneCacheKernel.js';
import { isDeterministicFailure } from '../deterministicFailure.js';
import {
  mistralCloneVoice,
  mistralDeleteVoice,
  mistralListVoices,
  mistralTTS,
  MistralApiError,
  MistralGuardrailError,
  MistralReferenceAudioTooLongError,
  MistralVoiceListUnavailableError,
  MISTRAL_MAX_REFERENCE_AUDIO_SEC,
} from '../MistralTtsClient.js';
import { deleteSupersededVoices } from '../supersededVoices.js';
import { fetchVoiceReference } from '../voiceReferenceHelper.js';
import { withRetry, RetryError } from '../../../utils/retry.js';

const logger = createLogger('MistralTtsProvider');

const PROVIDER_ID: TtsProviderId = 'mistral';

/** TTL for successful clone cache entries (30 minutes — same as ElevenLabs). */
const CLONE_CACHE_TTL_MS = 30 * 60 * 1000;
/** TTL for failed clone cache entries (5 minutes). */
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
/** Max cached entries per service. */
const CACHE_MAX_SIZE = 200;

/** Static capabilities of the Mistral path. */
const MISTRAL_CAPABILITIES: TtsCapabilities = {
  // Mistral docs don't publish a hard char cap. Smoke test ran 354-char
  // synthesis without issue. Setting a generous 5000 (same as ElevenLabs)
  // keeps the dispatcher from chunking unnecessarily; if Mistral ever
  // surfaces a 400 on overlong input, a chunker can be added behind this.
  maxCharacters: 5000,
  requiresPrepare: true,
  supportsReferenceAudio: true,
  // Mistral always returns base64-wrapped WAV inside JSON; the client decodes
  // at the boundary before this layer sees the audio.
  outputFormat: 'wav',
};

/**
 * The discriminated return shape of `mistralListVoices` — `{ voices, truncated }`.
 * Aliased so call-site code reads cleanly without repeating the inline
 * `Awaited<ReturnType<...>>` ceremony.
 */
type ListResult = Awaited<ReturnType<typeof mistralListVoices>>;

export class MistralTtsProvider implements TtsProvider {
  readonly id = PROVIDER_ID;
  readonly displayName = 'Mistral Voxtral (BYOK)';
  readonly capabilities = MISTRAL_CAPABILITIES;

  private readonly cloneCache = new CloneCacheKernel({
    positiveTtlMs: CLONE_CACHE_TTL_MS,
    negativeTtlMs: NEGATIVE_CACHE_TTL_MS,
    maxSize: CACHE_MAX_SIZE,
  });

  /**
   * Eviction mutex — serializes prepare() per-instance to prevent the
   * concurrent-clone-double-write race at the list-then-clone critical
   * section. Same pattern as ElevenLabsTtsProvider.
   */
  private evictionLock: Promise<unknown> = Promise.resolve();

  /** Cheap predicate — Mistral requires a BYOK key. No I/O. */
  isAvailable(ctx: TtsContext): boolean {
    return ctx.byokKey !== undefined && ctx.byokKey.length > 0;
  }

  canHandle(config: ResolvedTtsConfig, _ctx: TtsContext): boolean {
    return config.provider === PROVIDER_ID;
  }

  /**
   * Lazy-clone the voice for the given slug + sample version + API key. The eviction mutex
   * serializes this work per-instance. In existing-voice-only mode, look the
   * voice up without cloning.
   */
  async prepare(ctx: TtsContext): Promise<PreparedTts> {
    const { byokKey, slug, voiceVersion } = ctx;
    if (byokKey === undefined || byokKey.length === 0) {
      throw new Error('MistralTtsProvider.prepare requires ctx.byokKey to be set');
    }
    const apiKey = byokKey;

    const next = this.evictionLock.then(() =>
      ctx.existingVoiceOnly === true
        ? this.findExistingVoice(slug, voiceVersion, apiKey)
        : this.ensureVoiceCloned(slug, voiceVersion, apiKey)
    );
    // Don't poison the chain on failure — subsequent prepare() calls should
    // still get a fresh shot.
    this.evictionLock = next.catch(() => {
      /* no-op */
    });
    const voiceId = await next;
    return buildPreparedVoiceId(PROVIDER_ID, voiceId);
  }

  /**
   * Synthesize text via Mistral. Reads byokKey + modelId from ctx — handles
   * stay opaque/provider-agnostic per the dispatcher contract.
   */
  async synthesize(text: string, handle: PreparedTts, ctx: TtsContext): Promise<Buffer> {
    if (handle.kind !== 'voiceId') {
      throw new Error(
        `MistralTtsProvider received an inlineAudio handle — expected voiceId. Got: ${handle.kind}`
      );
    }
    if (ctx.byokKey === undefined || ctx.byokKey.length === 0) {
      throw new Error('MistralTtsProvider.synthesize requires ctx.byokKey to be set');
    }
    const start = Date.now();
    let result: Awaited<ReturnType<typeof mistralTTS>>;
    try {
      result = await mistralTTS({
        text,
        voiceId: handle.id,
        apiKey: ctx.byokKey,
        modelId: ctx.modelId,
      });
    } catch (error) {
      // 404 = voice deleted server-side (Mistral dashboard, /voices DELETE,
      // account expired, etc.). The cached voiceId is dead — evict the
      // positive cache entry so the next prepare() call re-clones rather
      // than feeding the same dead id back through synthesize().
      if (error instanceof MistralApiError && error.status === 404) {
        this.invalidateVoice(ctx.slug, ctx.voiceVersion, ctx.byokKey);
        logger.info(
          { slug: ctx.slug, voiceId: handle.id },
          'Mistral voice 404 — invalidated cache for re-clone on next prepare'
        );
      }
      throw error;
    }
    logger.info(
      {
        event: 'tts.synthesize',
        provider: PROVIDER_ID,
        // null when no explicit model resolved upstream — matches ElevenLabs +
        // SelfHosted log shape so a telemetry consumer aggregating by model
        // sees the same nullish convention everywhere. Actual model resolution
        // lives in TtsConfigResolver, not in the synthesize log line.
        model: ctx.modelId ?? null,
        charCount: text.length,
        outputBytes: result.audioBuffer.length,
        durationMs: Date.now() - start,
      },
      'TTS synthesis'
    );
    return result.audioBuffer;
  }

  /** Invalidate cached voice for slug+version+key (e.g., on 404 from synthesize). */
  invalidateVoice(slug: string, version: string, apiKey: string): void {
    this.cloneCache.invalidate(this.buildCacheKey(buildVoiceKey(slug, version), apiKey));
  }

  /** @internal Test-only cache reset. */
  clearCache(): void {
    this.cloneCache.clear();
  }

  // ===== Internal lifecycle ===============================================

  private async ensureVoiceCloned(slug: string, version: string, apiKey: string): Promise<string> {
    const cacheKey = this.buildCacheKey(buildVoiceKey(slug, version), apiKey);

    // The kernel's inflight dedup is a defensive backstop only here: the
    // eviction mutex in `prepare()` already serializes concurrent calls, so
    // the check is unreachable under the current call shape — kept for any
    // future caller that bypasses the mutex (e.g., direct test invocation).
    return this.cloneCache.resolve({
      cacheKey,
      describe: `Mistral voice clone for "${slug}"`,
      work: () => this.doEnsureCloned(slug, version, apiKey),
      classifyFailure: (error, reason) => {
        // Branch ordering matters: MistralReferenceAudioTooLongError has
        // `isTransient = false`, so `isDeterministicFailure` would match it
        // too. Keep this explicit instanceof check first so the structured
        // `mistral.referenceAudioTooLong` event fires for log consumers — a
        // future refactor that moves or collapses this branch would silently
        // lose the event without breaking tests.
        if (error instanceof MistralReferenceAudioTooLongError) {
          // Deterministic from input. Skip the negative cache (it would add
          // nothing — same input will fail the same way), emit a structured
          // WARN so log consumers can route this distinct case.
          logger.warn(
            {
              event: 'mistral.referenceAudioTooLong',
              slug,
              durationSec: error.durationSec,
              limitSec: error.limitSec,
            },
            'Mistral reference audio exceeds 30s limit — skipping clone; dispatcher will attempt fallback if available'
          );
          return null;
        }
        if (error instanceof MistralVoiceListUnavailableError) {
          // The clone path never ran — the list endpoint failed (truncation
          // or fetch retry-exhaustion). Log message reflects the actual
          // failure mode, distinct from "voice clone failed" which would
          // misattribute. Still cache (isTransient=true) so the next 5 min
          // of prepares short-circuit instead of repeating retry storms.
          logger.warn(
            { event: 'mistral.voiceListUnavailable', slug, listReason: error.reason, reason },
            'Mistral voice list unavailable — cached for 5 min, no clone attempted'
          );
          return reason;
        }
        if (error instanceof MistralGuardrailError) {
          // Same deterministic-not-cached outcome as the generic branch
          // below, but with a structured event so log consumers can route
          // this distinct case (mirrors the referenceAudioTooLong /
          // voiceListUnavailable branches above).
          logger.warn(
            { event: 'mistral.guardrailViolation', slug, code: error.code, reason },
            'Mistral guardrail refused the voice clone (deterministic — not cached)'
          );
          return null;
        }
        if (error instanceof MistralApiError && error.isRateLimited) {
          // Rate-limited (429) is transient but too granular for a 5-min
          // blanket cache — Mistral's retry-after header is more precise.
          logger.warn({ slug, reason }, 'Mistral voice clone rate limited (not cached)');
          return null;
        }
        if (isDeterministicFailure(error)) {
          // Other deterministic failures (e.g., 4xx auth, malformed audio) —
          // caching adds nothing because the same input will keep failing.
          // Returning null is intentional: the kernel still rejects the
          // caller's promise, so the failure surfaces; we just don't poison
          // the cache for the next attempt.
          logger.warn({ slug, reason }, 'Mistral voice clone failed (deterministic — not cached)');
          return null;
        }
        // Transient (5xx, response-shape, network blips) or unknown.
        // Cache for 5 min to prevent retry storms.
        logger.warn({ slug, reason }, 'Mistral voice clone failed — cached for 5 min');
        return reason;
      },
    });
  }

  /**
   * Look up a voice already in the key's account; never clones. Outside
   * `cloneCache.resolve` on purpose: the key is shared with the account
   * holder's own normal use, so a miss must not be negatively cached and an
   * in-flight lookup must not be joined by a caller that wants a clone. Writes
   * no cache and does not read the negative one. Same cache rules as the
   * ElevenLabs lookup, but this one retries a failed list; there is no
   * eviction here. Pinned by MistralTtsProvider.test.ts.
   */
  private async findExistingVoice(slug: string, version: string, apiKey: string): Promise<string> {
    const cached = this.cloneCache.getCached(
      this.buildCacheKey(buildVoiceKey(slug, version), apiKey)
    );
    if (cached !== null) {
      return cached;
    }

    const { voiceId } = await this.findVoiceByName(slug, buildTtsVoiceName(slug, version), apiKey);
    if (voiceId === undefined) {
      throw new Error(`No existing Mistral voice for "${slug}"`);
    }
    return voiceId;
  }

  /**
   * List the account and find this slug version's voice by name. `voiceId` is
   * `undefined` when an exhaustive list has no match (safe to clone). Throws
   * `MistralVoiceListUnavailableError('truncated')` when the pagination cap was
   * hit without a match: later pages could still hold the voice, so cloning
   * would risk a duplicate.
   */
  private async findVoiceByName(
    slug: string,
    voiceName: string,
    apiKey: string
  ): Promise<{ voiceId: string | undefined; voices: ListResult['voices'] }> {
    const listResult = await this.listVoicesWithRetry(slug, apiKey);
    const { voices } = listResult;
    const existing = voices.find(v => v.name === voiceName);
    if (existing !== undefined) {
      logger.info({ slug, voiceId: existing.id }, 'Found existing Mistral voice');
      return { voiceId: existing.id, voices };
    }
    if (listResult.truncated) {
      throw new MistralVoiceListUnavailableError('truncated', `${voices.length} voices listed`);
    }
    return { voiceId: undefined, voices };
  }

  private async doEnsureCloned(slug: string, version: string, apiKey: string): Promise<string> {
    const voiceName = buildTtsVoiceName(slug, version);

    // Step 1: list voices, find by name. `mistralListVoices` walks pages up
    // to VOICE_LIST_MAX_PAGES (20 / 1000 voices) and returns a discriminated
    // result so we can tell whether the list is exhaustive or truncated.
    //
    // Two robustness layers vs. the duplicate-clone risk:
    //
    // 1. Retry transient list failures with exponential backoff. Without the
    //    retry, a single network blip → catch-and-clone → silent duplicate
    //    accumulation, every prepare call adds another same-named voice in
    //    the user's Mistral account.
    //
    // 2. After all retries exhaust OR the list returns truncated AND no match
    //    was found, throw `MistralVoiceListUnavailableError` rather than
    //    falling through to clone. The user sees an explicit error (cached
    //    by the negative cache for 5 min via the transient classifier) rather
    //    than a silent duplicate clone.
    const { voiceId: existingId, voices } = await this.findVoiceByName(slug, voiceName, apiKey);
    if (existingId !== undefined) {
      return existingId;
    }
    // Exhaustive list confirmed no match → safe to clone fresh.

    // Step 2: fetch reference audio from api-gateway
    const { audioBuffer, contentType, durationSec } = await fetchVoiceReference(slug, version);

    // Step 2.5: pre-flight Mistral's 30s reference-audio limit. Cheaper to
    // reject here than to round-trip the full base64 payload to Mistral and
    // get a 400 back — and `MistralReferenceAudioTooLongError` carries
    // structured fields for diagnostic logging at the catch site. Only
    // applies when we could parse the duration; unrecognized formats fall
    // through to the reactive path (Mistral returns 400 if too long).
    if (durationSec !== undefined && durationSec > MISTRAL_MAX_REFERENCE_AUDIO_SEC) {
      throw new MistralReferenceAudioTooLongError(durationSec);
    }

    // Step 3: delete superseded copies of this slug first, so the clone takes no
    // extra slot
    await deleteSupersededVoices({
      voices,
      slug,
      currentName: voiceName,
      deleteVoice: voice => mistralDeleteVoice(voice.id, apiKey),
    });

    // Step 4: clone
    logger.info({ slug, audioSize: audioBuffer.length }, 'Cloning voice via Mistral');
    const cloned = await mistralCloneVoice({
      name: voiceName,
      audioBuffer,
      contentType,
      apiKey,
    });

    logger.info({ slug, voiceId: cloned.id }, 'Mistral voice cloned and cached');
    return cloned.id;
  }

  /**
   * List the account's voices, retrying transient failures. Throws
   * `MistralVoiceListUnavailableError('fetch-failed', ...)` once they are
   * exhausted (or at once for a deterministic failure).
   */
  private async listVoicesWithRetry(slug: string, apiKey: string): Promise<ListResult> {
    try {
      const result = await withRetry(() => mistralListVoices(apiKey), {
        maxAttempts: 3,
        initialDelayMs: 500,
        maxDelayMs: 4000,
        operationName: `Mistral voice list (${slug})`,
        logger,
        // Don't retry deterministic failures (auth, malformed) — they won't
        // recover on retry. Reuses the same predicate the cache logic uses
        // so the two policies stay in sync.
        shouldRetry: error => !isDeterministicFailure(error),
      });
      return result.value;
    } catch (error) {
      const listError = error instanceof RetryError ? error.lastError : error;
      // `withRetry` wraps both retry-exhaustion AND fast-fail (errors that
      // failed `shouldRetry`) in `RetryError` — so a misleading log would
      // claim "retried" for a deterministic 401 that fast-failed at attempt 1.
      // The `attempts` count is the honest signal.
      //
      // The `: 1` fallback is defensive — `withRetry`'s current implementation
      // always throws `RetryError`, but typing the catch as `unknown` and
      // tolerating a future implementation change is cheaper than relying on
      // an invariant that lives in another module.
      const attempts = error instanceof RetryError ? error.attempts : 1;
      logger.warn({ err: listError, slug, attempts }, 'Mistral voice list unavailable');
      // List failed all retries (or fast-failed on a deterministic error like
      // 401 auth). Throw rather than return an empty list, so the clone path
      // never runs — repeated list failures would otherwise produce one
      // duplicate voice per prepare call.
      //
      // Note: this reclassifies deterministic underlying errors (e.g., 401)
      // as transient via MistralVoiceListUnavailableError(isTransient=true),
      // so the negative cache will suppress them for 5 min. Trade-off
      // accepted: a debugging session for a misconfigured key sees one
      // 401-wrapped error followed by 5 min of cache hits, rather than
      // repeated 401s. Preventing duplicate-clone accumulation outweighs
      // the debug-time noise.
      throw new MistralVoiceListUnavailableError(
        'fetch-failed',
        listError instanceof Error ? listError.message : String(listError)
      );
    }
  }

  /** Cache key: voice key + key digest (different users = different entries). */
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
}
