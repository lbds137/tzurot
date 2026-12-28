/**
 * TTS synthesis runner — dispatch + outer budget + Redis storage, shared by
 * every TTS-producing job.
 *
 * Extracted from TTSStep (which still consumes it for the generation
 * pipeline) so the TTS-regenerate job synthesizes through the SAME budget,
 * abort, normalization and storage mechanism instead of re-deriving it.
 *
 * The outer 300s budget races the entire dispatcher + normalize + store call
 * so a stuck normalizer (e.g., ffmpeg hang) can't deadlock the caller. When
 * the timeout wins the race, requests already in flight run to completion in
 * the background (server-side inference can't be interrupted) and their
 * result is discarded (stored audio expires via Redis TTL) — but the abort
 * signal stops any NEW dispatches: the chunker won't start further batches
 * and the dispatcher won't try fallback providers for a result nobody will
 * receive.
 */

import {
  type TtsProviderId,
  type ResolvedTtsConfig,
} from '@tzurot/common-types/services/tts/TtsProvider';
import { type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { TimeoutError } from '@tzurot/common-types/utils/errors';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { dispatchTts } from './TtsDispatcher.js';
import { ttsProviderRegistry } from './ttsProviderRegistry.js';
import { normalizeLoudness } from './audioNormalizer.js';
import { fetchVoiceVersion } from './voiceReferenceHelper.js';
import { redisService } from '../../redis.js';

const logger = createLogger('ttsSynthesisRunner');

/** Total TTS budget across prepare + synthesize + normalize.
 *
 * Sized for the common worst case: the primary provider (BYOK) fails — e.g. a
 * content-guardrail block — and the dispatcher falls back to self-hosted, which
 * may have to cold-start from serverless sleep before it can synthesize:
 *   primary attempt (~15s) + voice-engine cold start (up to the 120s warmup
 *   budget, ~52s typical — see voiceEngineWarmup) + multi-chunk synthesis of a
 *   long reply (~190s for ~3.5k chars) + margin.
 *
 * The cold start is charged against this same budget, so a long synthesis right
 * after a cold start is the binding case (~260s) — hence 300s, not less. A
 * pathological full-120s cold start + very-long synthesis can still exceed it
 * (accepted edge case); the cleaner fix — start the synthesis timeout at
 * warmup-completion so the cold start doesn't eat the synthesis budget — is
 * tracked as TASK-191. */
const TTS_MAX_TOTAL_MS = 300_000;

/** Full outcome of one synthesis run: the Redis-storage fields plus the
 *  dispatcher's attribution and optional bot-owner notices. */
export interface TtsSynthesisOutcome {
  /** Redis key of the stored audio (`tts-audio:{jobId}`). */
  key: string;
  audioSize: number;
  contentType: string;
  /** Provider that actually produced the audio (post-fallback walk). */
  providerUsed: TtsProviderId;
  /** Whether `providerUsed` differed from the user's configured provider. */
  usedFallback: boolean;
  /** Bot-owner-visible diagnostics from the dispatcher's fallback walk.
   *  Empty/undefined on the happy path. */
  notices?: string[];
}

export interface TtsSynthesisInput {
  text: string;
  slug: string;
  resolvedConfig: ResolvedTtsConfig;
  audioProviderKeys: ReadonlyMap<AudioProviderId, string>;
  /**
   * Passed to every provider as `TtsContext.existingVoiceOnly`: the keys belong
   * to someone other than the voice's author, so no provider may clone.
   */
  existingVoiceOnly?: boolean;
  /**
   * BullMQ job id — the Redis storage key's stable half. `undefined` means
   * "no stable id available": the dispatch still runs (its side effects and
   * error surface are the caller's contract), but the audio is not stored and
   * the outcome is null. Callers pass `job.id ?? job.data.requestId`.
   */
  jobId: string | undefined;
}

/**
 * Run one full TTS synthesis: dispatch (with the provider fallback walk), EBU
 * R128 loudness normalization, Redis storage. Returns null when storage was
 * skipped (no stable job id) or the Redis write failed — text delivery is
 * unaffected either way; a THROWN error means synthesis itself failed.
 */
export async function synthesizeAndStoreTtsAudio(
  input: TtsSynthesisInput
): Promise<TtsSynthesisOutcome | null> {
  const { text, slug, resolvedConfig, audioProviderKeys } = input;
  let timedOut = false;
  let timeoutId: NodeJS.Timeout | undefined;
  const abortController = new AbortController();

  const work = (async () => {
    // Resolved once per synthesis, so every provider in the fallback walk speaks
    // the current sample. A failure rejects the run: there is no unversioned key.
    const voiceVersion = await fetchVoiceVersion(slug);
    // BYOK key threading: the base ctx intentionally has no `byokKey` field —
    // the dispatcher's `buildCtxForProvider` hydrates the per-provider key
    // from `audioProviderKeys` before each `prepare()`/`synthesize()` call.
    // Provider-side `byokKey === undefined` guards (e.g.,
    // MistralTtsProvider.prepare) only fire on direct calls in tests; in
    // production, the dispatcher path always supplies the key from the map.
    const dispatchResult = await dispatchTts({
      text,
      resolvedConfig,
      ctx: {
        slug,
        voiceVersion,
        modelId: resolvedConfig.modelId ?? undefined,
        signal: abortController.signal,
        existingVoiceOnly: input.existingVoiceOnly,
      },
      audioProviderKeys,
      registry: ttsProviderRegistry,
    });
    const stored = await storeTtsAudio(
      input.jobId,
      dispatchResult.audioBuffer,
      dispatchResult.outputFormat,
      slug
    );
    // Bind to a local so TS narrowing carries through subsequent checks
    // without needing `?.length ?? 0` defensiveness inside the warn block.
    const notices = dispatchResult.notices;
    const hasNotices = notices !== undefined && notices.length > 0;
    if (stored === null && hasNotices) {
      // Notices are observability-only — losing them on a Redis write failure
      // doesn't change behavior, but the silent drop is surprising. Log so a
      // future debug session can correlate "missing owner notice" with a
      // Redis incident in the same window.
      logger.warn(
        { slug, noticeCount: notices.length },
        'TTS notices dropped: storeTtsAudio returned null (likely Redis write failure)'
      );
    }
    if (stored === null) {
      return null;
    }
    // Always attach providerUsed/usedFallback — they're load-bearing for
    // the diagnostic UI's silent-fallback detection. Notices remain
    // optional (only set when something noteworthy happened).
    const baseResult: TtsSynthesisOutcome = {
      ...stored,
      providerUsed: dispatchResult.providerUsed,
      usedFallback: dispatchResult.usedFallback,
    };
    return hasNotices ? { ...baseResult, notices } : baseResult;
  })();

  void work.then(
    result => {
      if (timedOut) {
        logger.warn(
          { slug, audioSize: result?.audioSize },
          'TTS completed after timeout (result discarded)'
        );
      }
    },
    (err: unknown) => {
      if (timedOut) {
        logger.warn({ err, slug }, 'TTS failed after timeout (result already discarded)');
      }
    }
  );

  return Promise.race([
    // clearTimeout is a no-op if the timeout already fired (timedOut path);
    // it's still needed to cancel the pending timer when work completes
    // first, otherwise the timer keeps the event loop alive past the response.
    work.finally(() => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }),
    new Promise<null>((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        const timeoutError = new TimeoutError(TTS_MAX_TOTAL_MS, 'TTS processing');
        // Halt the orphaned work's NEW dispatches (chunk batches, fallback
        // providers) — its in-flight requests run to completion regardless.
        abortController.abort(timeoutError);
        reject(timeoutError);
      }, TTS_MAX_TOTAL_MS);
    }),
  ]);
}

/**
 * Persist the synthesized audio to Redis under `tts-audio:{jobId}`, applying
 * EBU R128 loudness normalization to -14 LUFS first. Failure-tolerant — if
 * normalization throws (ffmpeg missing, malformed input), the unnormalized
 * buffer is stored so the user gets less-pleasant audio rather than no audio.
 */
async function storeTtsAudio(
  jobId: string | undefined,
  audioBuffer: Buffer,
  outputFormat: string,
  slug: string
): Promise<{ key: string; audioSize: number; contentType: string } | null> {
  if (jobId === undefined) {
    logger.warn({ slug }, 'TTS: no job ID available, skipping audio storage');
    return null;
  }

  let storedBuffer = audioBuffer;
  let storedContentType = outputFormatToContentType(outputFormat);
  try {
    const normalized = await normalizeLoudness(audioBuffer);
    storedBuffer = normalized;
    // normalizeLoudness emits Opus-in-Ogg (single ffmpeg pass: loudnorm +
    // libopus). Discord-friendly compressed output, ~10x smaller than the
    // uncompressed WAV path that preceded this consolidation.
    storedContentType = 'audio/ogg';
  } catch (error) {
    // On normalize failure (ffmpeg missing, pipe error), fall back to the
    // raw audioBuffer. For multi-chunk synthesis this is the concatenated
    // WAV — potentially several MiB on long output. DiscordResponseSender
    // bounds the upload via DISCORD_LIMITS.FILE_UPLOAD_MAX_BYTES (8 MiB)
    // and substitutes a small notice attachment when exceeded, so the
    // pathological-size case fails loud rather than silently truncating.
    logger.warn(
      { err: error, slug, originalBytes: audioBuffer.length },
      'Audio loudness normalization failed — storing unnormalized output'
    );
  }

  const key = await redisService.storeTTSAudio(jobId, storedBuffer);
  return { key, audioSize: storedBuffer.length, contentType: storedContentType };
}

/** Map TtsCapabilities.outputFormat to its HTTP content-type. */
function outputFormatToContentType(format: string): string {
  switch (format) {
    case 'mp3':
      return 'audio/mpeg';
    case 'opus':
      return 'audio/ogg';
    case 'pcm':
      return 'audio/pcm';
    case 'wav':
    default:
      return 'audio/wav';
  }
}
