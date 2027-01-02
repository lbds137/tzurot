/**
 * Voice Engine Client
 *
 * HTTP client for the self-hosted voice-engine service (Parakeet TDT STT + Pocket TTS).
 * Uses the native /v1/transcribe endpoint (richer metadata than OpenAI-compatible).
 */

import { getConfig } from '@tzurot/common-types/config/config';
import { isTransientNetworkError } from '@tzurot/common-types/constants/error';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { TimeoutError } from '@tzurot/common-types/utils/errors';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  transcribeResponseSchema,
  healthResponseSchema,
  voicesResponseSchema,
  errorDetailSchema,
} from './voiceEngineSchemas.js';

const logger = createLogger('VoiceEngineClient');

/**
 * Per-call timeout for deleting a slug's stored voices (a small, bounded engine operation).
 * A sleeping engine is expected to time out the first try, and the job's backoff covers
 * the retry (expected, not observed in a live run).
 */
const VOICE_DELETE_TIMEOUT_MS = 10_000;

export interface TranscriptionResult {
  text: string;
  engine?: string;
  version?: string;
}

export interface SynthesisResult {
  audioBuffer: Buffer;
  contentType: string;
}

/** Error from voice-engine HTTP responses (carries status code for caller inspection). */
export class VoiceEngineError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`Voice engine request failed (${status}): ${detail}`);
    this.name = 'VoiceEngineError';
    this.status = status;
  }

  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export class VoiceEngineClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, apiKey?: string, timeoutMs?: number) {
    // ReDoS: {1,64} ceiling; real config values have 0-1 trailing slashes.
    this.baseUrl = baseUrl.replace(/\/{1,64}$/, '');
    this.apiKey = apiKey;
    // Uses VOICE_ENGINE_API timeout (480s, 8 min) — Railway Serverless cold starts
    // take 30-120s for model loading, so a shorter timeout would cause false failures.
    this.timeoutMs = timeoutMs ?? TIMEOUTS.VOICE_ENGINE_API;
  }

  /** Transcribe audio via POST /v1/transcribe (native endpoint). */
  async transcribe(
    audioBuffer: Buffer,
    filename: string,
    contentType: string
  ): Promise<TranscriptionResult> {
    const formData = new FormData();
    // Uint8Array wrapper needed — Buffer isn't assignable to BlobPart in strict TS
    const blob = new Blob([new Uint8Array(audioBuffer)], { type: contentType });
    formData.append('file', blob, filename);

    const response = await this.fetchWithTimeout('/v1/transcribe', {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      const detail = await this.extractErrorDetail(response);
      throw new VoiceEngineError(response.status, detail);
    }

    // Runtime-validate the contract shape (voiceEngineSchemas + the cross-language
    // contract fixtures). A drift throws a ZodError that PROPAGATES to the caller (a
    // contract mismatch is a programming error, not a retryable transient) — far
    // better than leaking undefined down the transcription path.
    return transcribeResponseSchema.parse(await response.json());
  }

  /**
   * Check service health via GET /health. Returns true only when both ASR and TTS
   * models are loaded ("fully ready"). For STT-only checks, use
   * `getHealth().then(h => h.asr)` instead — this method will return false during
   * TTS cold-start even if ASR is already available.
   *
   * @see {@link getHealth} for per-model status without collapsing to a single boolean
   */
  async isHealthy(): Promise<boolean> {
    const health = await this.getHealth();
    // Requires both capabilities — partial availability (ASR up, TTS down) is not
    // considered healthy. Callers needing per-capability checks use getHealth().
    return health.asr && health.tts;
  }

  /** Get per-model health status. Returns `{ asr: false, tts: false }` on any error. */
  async getHealth(): Promise<{ asr: boolean; tts: boolean }> {
    try {
      const response = await this.fetchWithTimeout('/health', { method: 'GET' }, 5_000);
      if (!response.ok) {
        return { asr: false, tts: false };
      }
      // Runtime-validate via the shared contract schema; a drift throws and is
      // caught below (health degrades to false — never trusts a malformed response).
      const body = healthResponseSchema.parse(await response.json());
      return {
        asr: body.asr_loaded,
        tts: body.tts_loaded,
      };
    } catch (err) {
      // Degrade to unhealthy on ANY failure (timeout, network, or a ZodError from
      // a drifted /health shape). Log so a schema drift is distinguishable from a
      // transient — a silent `{ asr: false, tts: false }` otherwise looks identical.
      logger.warn({ err }, 'Voice engine health check failed or returned an unexpected shape');
      return { asr: false, tts: false };
    }
  }

  /** Synthesize speech via POST /v1/tts.
   *  No explicit timeout — inherits `this.timeoutMs` (480s, 8 min) to accommodate
   *  Railway Serverless cold starts. See constructor comment for rationale.
   *
   *  Voice-engine always returns audio/wav (raw PCM in WAV container). Opus
   *  encoding happens downstream in ai-worker's audioNormalizer (single
   *  ffmpeg pass: loudnorm + libopus + ogg muxer). Voice-engine is purely
   *  a synthesis service. */
  async synthesize(text: string, voiceId: string): Promise<SynthesisResult> {
    const formData = new FormData();
    formData.append('text', text);
    formData.append('voice_id', voiceId);

    const response = await this.fetchWithTimeout('/v1/tts', {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      const detail = await this.extractErrorDetail(response);
      throw new VoiceEngineError(response.status, detail);
    }

    const arrayBuffer = await response.arrayBuffer();
    return {
      audioBuffer: Buffer.from(arrayBuffer),
      contentType: response.headers.get('content-type') ?? 'audio/wav',
    };
  }

  /** Register a voice via POST /v1/voices/register. */
  async registerVoice(voiceId: string, audioBuffer: Buffer, contentType: string): Promise<void> {
    const formData = new FormData();
    formData.append('voice_id', voiceId);
    const blob = new Blob([new Uint8Array(audioBuffer)], { type: contentType });
    // Extension is for the multipart filename hint only — voice-engine reads the actual
    // audio format from the Content-Type header, not the file extension.
    formData.append('audio', blob, `${voiceId}.wav`);

    const response = await this.fetchWithTimeout('/v1/voices/register', {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      const detail = await this.extractErrorDetail(response);
      throw new VoiceEngineError(response.status, detail);
    }
  }

  /** List registered voices via GET /v1/voices. */
  async listVoices(): Promise<string[]> {
    const response = await this.fetchWithTimeout('/v1/voices', { method: 'GET' }, 10_000);

    if (!response.ok) {
      const detail = await this.extractErrorDetail(response);
      throw new VoiceEngineError(response.status, detail);
    }

    // Runtime-validate the contract shape (shared fixtures + voiceEngineSchemas). A
    // drift throws a ZodError that propagates (programming error, not retryable);
    // unlike getHealth, which swallows its parse error and degrades to unhealthy.
    const body = voicesResponseSchema.parse(await response.json());
    return body.voices.map(v => v.id);
  }

  /**
   * Delete every stored copy of a slug's voices via DELETE /v1/voices/{slug},
   * optionally keeping one voice id. Resolves true on a 2xx; false when the
   * engine lacks the endpoint (404/405). The success body is not parsed.
   */
  async deleteVoices(slug: string, keepVoiceId?: string): Promise<boolean> {
    const keepQuery = keepVoiceId === undefined ? '' : `?keep=${encodeURIComponent(keepVoiceId)}`;
    const response = await this.fetchWithTimeout(
      `/v1/voices/${encodeURIComponent(slug)}${keepQuery}`,
      { method: 'DELETE' },
      VOICE_DELETE_TIMEOUT_MS
    );

    if (response.ok) {
      return true;
    }
    if (response.status === 404 || response.status === 405) {
      return false;
    }
    const detail = await this.extractErrorDetail(response);
    throw new VoiceEngineError(response.status, detail);
  }

  private async fetchWithTimeout(
    path: string,
    init: RequestInit,
    timeoutOverride?: number
  ): Promise<globalThis.Response> {
    const controller = new AbortController();
    const effectiveTimeout = timeoutOverride ?? this.timeoutMs;
    const timeout = setTimeout(() => controller.abort(), effectiveTimeout);

    const headers: Record<string, string> = {};
    if (this.apiKey !== undefined) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    try {
      return await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          ...headers,
          ...(init.headers !== undefined
            ? Object.fromEntries(new Headers(init.headers).entries())
            : {}),
        },
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new TimeoutError(effectiveTimeout, 'voice engine request', error);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async extractErrorDetail(response: globalThis.Response): Promise<string> {
    try {
      const body = errorDetailSchema.parse(await response.json());
      return body.detail ?? response.statusText;
    } catch {
      // Non-`{detail}` / non-JSON error body — fall back to the HTTP status text.
      return response.statusText;
    }
  }
}

// ---------------------------------------------------------------------------
// Transient error classification — used by callers to decide retry eligibility
// ---------------------------------------------------------------------------

/** Retry configuration for voice-engine operations (shared by TTS + STT callers). */
export const VOICE_ENGINE_RETRY = {
  /** 1 initial + 1 retry — matches ElevenLabs retry budget */
  MAX_ATTEMPTS: 2,
  /** Delay before retry — matches warmup poll interval so engine has time to stabilize */
  INITIAL_DELAY_MS: 3_000,
} as const;

/** Classify errors as transient (worth retrying) for voice-engine operations.
 * Covers: ECONNREFUSED/ECONNRESET/ETIMEDOUT (cold start), 502/503/504 (Railway LB),
 * and TimeoutError (slow response during model loading). */
export function isTransientVoiceEngineError(error: unknown): boolean {
  // Typed sentinel — AbortController timeout or withTimeout wrapper
  if (error instanceof TimeoutError) {
    return true;
  }
  // HTTP-level transient errors from voice-engine responses:
  // - 502: Railway load balancer is up but the app hasn't bound its port yet
  // - 503: Voice engine HTTP server is up but models haven't finished loading
  // - 504: Railway load balancer timeout during slow boot
  if (error instanceof VoiceEngineError) {
    return error.status === 502 || error.status === 503 || error.status === 504;
  }
  // Network-level connection failures (ECONNREFUSED, ECONNRESET, ETIMEDOUT, fetch failed)
  return isTransientNetworkError(error);
}

// ---------------------------------------------------------------------------
// Lazy singleton — created from config on first access
// ---------------------------------------------------------------------------
let _instance: VoiceEngineClient | null = null;
let _checked = false;

/**
 * Get the VoiceEngineClient singleton (or null if VOICE_ENGINE_URL is not configured).
 * Config is read once at first call and cached — subsequent calls return the same result.
 * This matches Railway's restart-on-env-change model (process restarts on config changes).
 */
export function getVoiceEngineClient(): VoiceEngineClient | null {
  if (_checked) {
    return _instance;
  }

  const config = getConfig();
  _checked = true;

  if (config.VOICE_ENGINE_URL === undefined) {
    return null;
  }

  _instance = new VoiceEngineClient(config.VOICE_ENGINE_URL, config.VOICE_ENGINE_API_KEY);
  logger.info({ url: config.VOICE_ENGINE_URL }, 'Voice engine client initialized');
  return _instance;
}

/** Reset singleton (for testing). */
export function resetVoiceEngineClient(): void {
  _instance = null;
  _checked = false;
}
