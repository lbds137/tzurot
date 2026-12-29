/**
 * Mistral TTS Client
 *
 * Stateless HTTP functions for the Mistral Voxtral TTS API. Parallel to
 * `ElevenLabsClient` — each call takes an API key (BYOK; one key authorizes
 * all `/v1/audio/*` endpoints).
 *
 * Endpoints used (smoke-test confirmed shapes — see
 * `docs/research/voice-cloning-2026.md` "2026-05-02 Mistral smoke test"):
 *
 * - `POST /v1/audio/voices` — clone a voice from base64 reference audio.
 *   Mistral SILENTLY DROPS slug/languages/gender/age/tags on creation;
 *   only `name` survives. Cache strategy uses `name` as the find-or-create key.
 * - `GET  /v1/audio/voices?limit=50&offset=N` — paginated list. `limit` and
 *   `offset` are the documented REQUEST params; `page`/`page_size`/
 *   `total_pages` exist only in the response (sending them as params is
 *   silently ignored and returns the same window every request). Walks
 *   pagination up to `VOICE_LIST_MAX_PAGES` (20 pages = 1000 voices) before
 *   returning a partial result with a WARN log. The find-by-name path is
 *   resilient to the cap because a missing voice falls through to clone.
 * - `DELETE /v1/audio/voices/{id}` — remove voice (eviction).
 * - `POST /v1/audio/speech` — synthesize. Returns `application/json` with
 *   base64 `audio_data` field — NEVER raw binary, even with
 *   `response_format: 'wav'`. This client decodes at the boundary.
 *
 * Builder functions (`buildVoxtralSpeechBody`, `buildVoxtralVoiceCreateBody`)
 * isolate the request-body construction so when Mistral changes API shape
 * you touch one function. Free engineering hygiene.
 */

import { AI_ENDPOINTS } from '@tzurot/common-types/constants/ai';
import { TimeoutError } from '@tzurot/common-types/utils/errors';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  defineNonEnumerableDetail,
  describeResponseShape,
  MISTRAL_ERROR_LIMITS,
  summarizeMistralErrorBody,
} from './mistralErrorFormatting.js';

const logger = createLogger('MistralTtsClient');

const BASE_URL = AI_ENDPOINTS.MISTRAL_BASE_URL;

/** Timeout for synthesis + clone calls (60s — comparable to ElevenLabs).
 *  Clone uses the same budget because the request body carries a base64-
 *  encoded reference audio buffer whose size isn't bounded — a slow
 *  upload on a constrained connection can exceed the fast timeout even
 *  though the smoke test (332-852ms on a fast link) suggested otherwise. */
const MISTRAL_TIMEOUT_MS = 60_000;
/** Shorter timeout for genuinely lightweight ops (list, delete) — no body
 *  uploads, fixed response size. */
const MISTRAL_FAST_TIMEOUT_MS = 15_000;
/** Default page size for list voices. Smoke test confirmed 50 works. */
const VOICE_LIST_PAGE_SIZE = 50;

/**
 * Mistral's `/v1/audio/voices` (clone) endpoint rejects reference audio with
 * duration > 30s using HTTP 400 ("Reference audio duration {N}s exceeds the
 * maximum allowed duration of 30.0s"). The provider pre-flight-checks this
 * locally to avoid the wasted round-trip + negative-cache poisoning that the
 * reactive path produces. Empirically observed in prod via the
 * `ha-shem-keev-ima` slug (31.78s reference).
 */
export const MISTRAL_MAX_REFERENCE_AUDIO_SEC = 30;

// ============================================================================
// Public types
// ============================================================================

export interface MistralTTSOptions {
  text: string;
  /** UUID returned by `mistralCloneVoice` (not the slug we put in the name). */
  voiceId: string;
  apiKey: string;
  /** Mistral TTS model id. Defaults to `voxtral-mini-tts-latest`. */
  modelId?: string;
  /** Output codec inside the JSON-wrapped response. Defaults to `wav`. */
  responseFormat?: 'pcm' | 'wav' | 'mp3' | 'flac' | 'opus';
}

export interface MistralTTSResult {
  /** Decoded audio bytes (already base64-decoded from the JSON wrapper). */
  audioBuffer: Buffer;
  /** MIME type derived from `responseFormat`. */
  contentType: string;
}

export interface MistralVoiceInfo {
  /** UUID — what TTS calls reference. */
  id: string;
  /** Mistral preserves this field on create (slug/tags/etc. are dropped). */
  name: string;
  /** Null for preset voices; populated UUID for user-cloned. */
  userId: string | null;
}

export interface MistralCloneOptions {
  name: string;
  audioBuffer: Buffer;
  /** Source MIME type — Mistral uses the filename extension to detect format. */
  contentType: string;
  apiKey: string;
}

// ============================================================================
// Errors
// ============================================================================

/** Mistral's content-guardrail error code, as observed in a production 403
 *  response body (`{"type":"guardrail_violation","code":1920}`). */
const MISTRAL_GUARDRAIL_CODE = 1920;

export class MistralTimeoutError extends TimeoutError {
  constructor(timeoutMs: number, endpoint: string, cause: Error) {
    super(timeoutMs, `Mistral ${endpoint}`, cause);
    this.name = 'MistralTimeoutError';
  }
}

export class MistralApiError extends Error {
  readonly status: number;
  /** Raw response body text, kept non-enumerable so the shared `err`
   *  serializer (`extractEnumerableProps`) omits it from `{ err }` logs
   *  (pinned in `MistralTtsClient.test.ts`). */
  declare readonly detail: string;

  constructor(status: number, detail: string, statusText?: string) {
    const summary = summarizeMistralErrorBody(detail, statusText);
    super(
      summary !== undefined
        ? `Mistral API error (${status}): ${summary}`
        : `Mistral API error (${status})`
    );
    this.name = 'MistralApiError';
    this.status = status;
    defineNonEnumerableDetail(this, detail);
    Object.setPrototypeOf(this, MistralApiError.prototype);
  }

  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  /** Transient: 429 + 5xx (worth retrying / falling back). */
  get isTransient(): boolean {
    return this.isRateLimited || this.status >= 500;
  }
}

/**
 * Mistral returned a 2xx HTTP response with a body that doesn't match the
 * expected shape (missing `audio_data`, missing `id`, missing `items`, etc.).
 *
 * Distinct from `MistralApiError` (which carries an HTTP error status) so
 * log analysis doesn't see "MistralApiError(200, ...)" and read it as
 * success. Treated as transient by the dispatcher (the response shape may
 * stabilize on retry — Mistral's API is in active evolution).
 */
export class MistralResponseShapeError extends Error {
  readonly endpoint: string;
  readonly missingField: string;
  readonly responseKeys: readonly string[];

  constructor(endpoint: string, missingField: string, body?: unknown) {
    const shape = body !== undefined ? describeResponseShape(body) : undefined;
    super(
      `Mistral ${endpoint} returned malformed response body: missing ${missingField}${shape !== undefined ? ` (${shape.summary})` : ''}`
    );
    this.name = 'MistralResponseShapeError';
    this.endpoint = endpoint;
    this.missingField = missingField;
    this.responseKeys = shape?.keys ?? [];
    Object.setPrototypeOf(this, MistralResponseShapeError.prototype);
  }

  /** Transient: response-shape failures may stabilize on retry. Field rather
   *  than a getter because the value is a literal constant — `MistralApiError`
   *  uses a getter only because it computes from `status`. Asymmetry is by
   *  design (computed vs. constant), and ESLint's
   *  `class-literal-property-style` enforces field-for-literals. */
  readonly isTransient = true;
}

/**
 * The voice-list endpoint is unusable enough that a find-by-name lookup
 * can't trust its output. Two reasons are surfaced via `reason`:
 *
 * - `truncated`: pagination hit `VOICE_LIST_MAX_PAGES`, so the list returned
 *   only the first 1000 voices. If find-by-name didn't match in that prefix,
 *   the voice could legitimately be on page 21+. Cloning would produce a
 *   duplicate. The caller surfaces this as an error rather than silently
 *   adding to the duplicate count.
 * - `fetch-failed`: every retry attempt of the list endpoint failed (network
 *   blip, persistent rate-limit, Mistral-side outage). Same story: cloning
 *   without a successful list would produce duplicates on every subsequent
 *   call until the list endpoint recovers.
 *
 * `isTransient = true`: both cases can clear naturally — truncation if the
 * user prunes old voices, fetch-failed if the network recovers. The negative
 * cache catches the error for 5 min to suppress retry storms.
 */
export class MistralVoiceListUnavailableError extends Error {
  readonly reason: 'truncated' | 'fetch-failed';

  constructor(reason: 'truncated' | 'fetch-failed', detail?: string) {
    super(
      reason === 'truncated'
        ? `Mistral voice list truncated at ${detail ?? 'pagination cap'} — find-by-name is unreliable; refusing to clone (would risk duplicate)`
        : `Mistral voice list fetch failed after retries${detail !== undefined ? ` — ${detail}` : ''}; refusing to clone (would risk duplicate on persistent list failure)`
    );
    this.name = 'MistralVoiceListUnavailableError';
    this.reason = reason;
    Object.setPrototypeOf(this, MistralVoiceListUnavailableError.prototype);
  }

  readonly isTransient = true;
}

/**
 * Pre-flight rejection: the supplied reference audio exceeds Mistral's
 * documented 30s limit, so calling the clone endpoint would deterministically
 * return HTTP 400. Caller should skip Mistral and fall through to self-hosted
 * without the wasted round-trip. Carries `durationSec` for structured logging.
 *
 * `isTransient = false`: the failure is deterministic from input, so the
 * negative-cache (which exists to suppress retry storms on transient failures)
 * adds nothing — re-running with the same reference will hit this same
 * pre-flight check.
 */
export class MistralReferenceAudioTooLongError extends Error {
  readonly durationSec: number;
  readonly limitSec: number;

  constructor(durationSec: number, limitSec: number = MISTRAL_MAX_REFERENCE_AUDIO_SEC) {
    super(
      `Mistral reference audio duration ${durationSec.toFixed(1)}s exceeds the maximum allowed duration of ${limitSec.toFixed(1)}s`
    );
    this.name = 'MistralReferenceAudioTooLongError';
    this.durationSec = durationSec;
    this.limitSec = limitSec;
    Object.setPrototypeOf(this, MistralReferenceAudioTooLongError.prototype);
  }

  /** Deterministic from input — same audio length will always exceed the
   *  same limit. Field rather than a getter for consistency with
   *  `MistralResponseShapeError` (constant value) and per ESLint's
   *  `class-literal-property-style`. */
  readonly isTransient = false;
}

/**
 * Mistral's content guardrail refused to synthesize the request — a policy
 * block, not a credential or transport problem. Does NOT extend
 * `MistralApiError` because `MistralApiError.isAuthError` treats 403 as an
 * auth failure, which would mislabel a content-policy refusal.
 *
 * `isTransient = false`: the refusal is deterministic from the input text,
 * so it falls through the dispatcher's fallback chain like any other attempt
 * error and is not negative-cached — re-running the same input would hit the
 * same guardrail again.
 *
 * `code` is the response body's own `code` when present, falling back to
 * `MISTRAL_GUARDRAIL_CODE` when the body matched only on `type`.
 *
 * `message` deliberately excludes the raw body: this error is logged through
 * the `err` serializer on every fallback, which copies every enumerable own
 * property except a handled set (`extractEnumerableProps` in
 * `packages/common-types/src/utils/logger.ts`), and a guardrail body may
 * describe the flagged text (not verified whether Mistral's guardrail bodies
 * echo user text). `detail` is defined as a non-enumerable own property below
 * so that serializer cannot pick it up — it stays off every `{ err }` log
 * line while remaining readable by code that names it directly.
 *
 * The user-facing notice this carries is pinned by the dispatcher test
 * `'attaches a guardrail notice when MistralGuardrailError causes fallback'`
 * in `TtsDispatcher.test.ts`.
 */
export class MistralGuardrailError extends Error {
  readonly status = 403;
  readonly code: number | string;
  /** Raw response body text, for logs. Non-enumerable — see class doc. */
  declare readonly detail: string;
  readonly userNotice: string;

  constructor(detail: string, observedCode?: number | string) {
    const code = observedCode ?? MISTRAL_GUARDRAIL_CODE;
    super(`Mistral guardrail violation (code ${code})`);
    this.name = 'MistralGuardrailError';
    this.code = code;
    defineNonEnumerableDetail(this, detail);
    this.userNotice = `Mistral refused to voice this reply under its guardrail policy (code ${code})`;
    Object.setPrototypeOf(this, MistralGuardrailError.prototype);
  }

  readonly isTransient = false;
}

// ============================================================================
// Request body builders (isolated for API volatility per plan section 5)
// ============================================================================

/**
 * Build the JSON body for `POST /v1/audio/speech`.
 *
 * Isolated from the call site so when Mistral changes the API shape (or
 * when an alternate transport emerges that uses a different body shape —
 * e.g., an OpenRouter passthrough path), there's one place to branch.
 * Currently a thin pass-through; the isolation is the value, not the body
 * construction logic.
 */
export function buildVoxtralSpeechBody(opts: MistralTTSOptions): Record<string, unknown> {
  return {
    input: opts.text,
    voice_id: opts.voiceId,
    model: opts.modelId ?? 'voxtral-mini-tts-latest',
    response_format: opts.responseFormat ?? 'wav',
  };
}

/**
 * Build the JSON body for `POST /v1/audio/voices` (cloning).
 *
 * Mistral silently drops slug/languages/gender/age/tags on creation —
 * we only send `name` (the find-or-create key) and the base64 reference.
 * `sample_filename` is sent for format detection.
 */
export function buildVoxtralVoiceCreateBody(opts: MistralCloneOptions): Record<string, unknown> {
  return {
    name: opts.name,
    sample_audio: opts.audioBuffer.toString('base64'),
    sample_filename: filenameFromContentType(opts.contentType),
  };
}

/** Map common audio MIME types to a representative filename for Mistral's
 *  format-detection logic. Explicit cases for the formats current frontends
 *  produce (wav/mpeg/ogg/m4a/flac); raw PCM gets a `.pcm` extension so a
 *  PCM upload doesn't silently masquerade as WAV (PCM data lacks the
 *  44-byte RIFF header WAV expects, so a `.wav` extension would corrupt
 *  Mistral's format detection and probably error out at clone time). The
 *  fallback for genuinely unknown types stays at `.wav` since that's the
 *  most likely format-detection success for a generic audio payload. */
function filenameFromContentType(contentType: string): string {
  if (contentType.includes('mpeg')) {
    return 'reference.mp3';
  }
  if (contentType.includes('ogg')) {
    return 'reference.ogg';
  }
  if (contentType.includes('flac')) {
    return 'reference.flac';
  }
  if (contentType.includes('mp4') || contentType.includes('m4a')) {
    return 'reference.m4a';
  }
  if (contentType.includes('pcm')) {
    return 'reference.pcm';
  }
  return 'reference.wav';
}

/** Map Mistral's `response_format` to the corresponding HTTP content-type. */
function contentTypeForFormat(format: string): string {
  switch (format) {
    case 'mp3':
      return 'audio/mpeg';
    case 'opus':
      return 'audio/opus';
    case 'flac':
      return 'audio/flac';
    case 'pcm':
      return 'audio/pcm';
    case 'wav':
    default:
      return 'audio/wav';
  }
}

// ============================================================================
// HTTP plumbing
// ============================================================================

async function mistralFetch(
  endpoint: string,
  init: RequestInit & { timeoutMs?: number }
): Promise<globalThis.Response> {
  const { timeoutMs = MISTRAL_TIMEOUT_MS, ...fetchInit } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${BASE_URL}${endpoint}`, {
      ...fetchInit,
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new MistralTimeoutError(timeoutMs, endpoint, error);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readResponseError(response: globalThis.Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return `<failed to read body for status ${response.status}>`;
  }
}

/** Parses a 403 response body for Mistral's guardrail-violation signal —
 *  either the numeric/string error code or the `type` discriminator. Returns
 *  `null` when the body doesn't match either signal, else an object carrying
 *  the body's own `code` as observed (`undefined` when the body has no
 *  `code` field or carries one that is not a number or string). */
function parseGuardrailBody(detail: string): { code: number | string | undefined } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  // not verified: Mistral's error `code` has been reported as both a number
  // and a string in the wider ecosystem, and the single logged production
  // sample does not settle which — compare as a string so either shape matches.
  const isGuardrail =
    String(record.code) === String(MISTRAL_GUARDRAIL_CODE) || record.type === 'guardrail_violation';
  if (!isGuardrail) {
    return null;
  }
  const code = record.code;
  let sanitizedCode: number | string | undefined;
  if (typeof code === 'number') {
    sanitizedCode = Number.isFinite(code) ? code : undefined;
  } else if (typeof code === 'string') {
    sanitizedCode = code.length <= MISTRAL_ERROR_LIMITS.MAX_TYPE_LENGTH ? code : undefined;
  }
  return { code: sanitizedCode };
}

/** Classify a non-ok Mistral response into the right error type. Isolated so
 *  every call site (speech, clone, list, delete) shares one classification
 *  point rather than each independently checking for the guardrail shape. */
async function mistralErrorFromResponse(
  response: globalThis.Response
): Promise<MistralApiError | MistralGuardrailError> {
  const detail = await readResponseError(response);
  if (response.status === 403) {
    const guardrailBody = parseGuardrailBody(detail);
    if (guardrailBody !== null) {
      return new MistralGuardrailError(detail, guardrailBody.code);
    }
  }
  return new MistralApiError(response.status, detail, response.statusText);
}

const VOICES_ENDPOINT = '/v1/audio/voices';
const SPEECH_ENDPOINT = '/v1/audio/speech';

function requireJsonObject(
  json: unknown,
  endpoint: string,
  missingField: string
): Record<string, unknown> {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new MistralResponseShapeError(endpoint, missingField, json);
  }
  return json as Record<string, unknown>;
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Synthesize speech via Mistral. Decodes the base64 `audio_data` field at
 * the boundary so callers get a raw `Buffer`.
 */
export async function mistralTTS(opts: MistralTTSOptions): Promise<MistralTTSResult> {
  const responseFormat = opts.responseFormat ?? 'wav';
  const body = buildVoxtralSpeechBody({ ...opts, responseFormat });

  const response = await mistralFetch('/audio/speech', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    timeoutMs: MISTRAL_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw await mistralErrorFromResponse(response);
  }

  const json: unknown = await response.json();
  const record = requireJsonObject(json, SPEECH_ENDPOINT, 'audio_data');
  if (typeof record.audio_data !== 'string' || record.audio_data.length === 0) {
    throw new MistralResponseShapeError(SPEECH_ENDPOINT, 'audio_data', json);
  }

  const audioBuffer = Buffer.from(record.audio_data, 'base64');
  logger.debug(
    { voiceId: opts.voiceId, charCount: opts.text.length, audioBytes: audioBuffer.length },
    'Mistral TTS synthesized'
  );

  return {
    audioBuffer,
    contentType: contentTypeForFormat(responseFormat),
  };
}

/**
 * Clone a voice from reference audio. Returns the `id` (UUID) Mistral assigns;
 * the `name` we sent is preserved on the server side as the cache key.
 */
export async function mistralCloneVoice(opts: MistralCloneOptions): Promise<MistralVoiceInfo> {
  const body = buildVoxtralVoiceCreateBody(opts);

  const response = await mistralFetch('/audio/voices', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    timeoutMs: MISTRAL_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw await mistralErrorFromResponse(response);
  }

  const json: unknown = await response.json();
  const record = requireJsonObject(json, VOICES_ENDPOINT, 'id');
  if (typeof record.id !== 'string' || record.id.length === 0) {
    throw new MistralResponseShapeError(VOICES_ENDPOINT, 'id', json);
  }

  logger.info({ voiceId: record.id, name: opts.name }, 'Mistral voice cloned');

  return {
    id: record.id,
    name: typeof record.name === 'string' ? record.name : opts.name,
    userId: typeof record.user_id === 'string' ? record.user_id : null,
  };
}

/** Safety cap on pagination — at limit=50, this is 1000 voices.
 *  Beyond this, something pathological is going on (compromised account
 *  or runaway clone-bug), so the cap prevents an infinite loop on a bad
 *  Mistral response while still covering any realistic legitimate scale. */
const VOICE_LIST_MAX_PAGES = 20;

/** Fetch a single window of the voices listing. Internal helper for the
 *  pagination walker. */
async function fetchVoicesPage(apiKey: string, offset: number): Promise<MistralVoiceInfo[]> {
  const response = await mistralFetch(
    `/audio/voices?limit=${VOICE_LIST_PAGE_SIZE}&offset=${offset}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: MISTRAL_FAST_TIMEOUT_MS,
    }
  );

  if (!response.ok) {
    throw await mistralErrorFromResponse(response);
  }

  const json: unknown = await response.json();
  const record = requireJsonObject(json, VOICES_ENDPOINT, 'items');
  if (!Array.isArray(record.items)) {
    throw new MistralResponseShapeError(VOICES_ENDPOINT, 'items', json);
  }

  return (record.items as { id: string; name: string; user_id: string | null }[]).map(item => ({
    id: item.id,
    name: item.name,
    userId: item.user_id,
  }));
}

/**
 * List all voices in the account, walking the pagination if necessary.
 *
 * Returns a discriminated record so callers can tell whether the result
 * is exhaustive (`truncated: false`) or capped at `VOICE_LIST_MAX_PAGES`
 * (`truncated: true`). The find-by-name lookup in `MistralTtsProvider`
 * uses the `truncated` flag to refuse cloning when no match is found in
 * a truncated list (the unmatched voice could be on page 21+, and cloning
 * without certainty would silently produce duplicates).
 *
 * The `VOICE_LIST_MAX_PAGES` cap (1000 voices) is a soft safety net against
 * a runaway pagination loop on pathological responses.
 */
export async function mistralListVoices(
  apiKey: string
): Promise<{ voices: MistralVoiceInfo[]; truncated: boolean }> {
  const byId = new Map<string, MistralVoiceInfo>();
  let offset = 0;

  for (let pageCount = 0; pageCount < VOICE_LIST_MAX_PAGES; pageCount++) {
    const items = await fetchVoicesPage(apiKey, offset);

    let newItems = 0;
    for (const item of items) {
      if (!byId.has(item.id)) {
        byId.set(item.id, item);
        newItems++;
      }
    }
    offset += items.length;

    // A short page means the listing is exhausted — exhaustive result.
    if (items.length < VOICE_LIST_PAGE_SIZE) {
      return { voices: [...byId.values()], truncated: false };
    }
    // A full page with zero new ids means the provider is repeating a window
    // regardless of offset — walking further can't surface anything new. The
    // visible window IS the account's listing as far as we can ever observe,
    // so this returns `truncated: false`: marking it truncated would make
    // find-by-name refuse to clone permanently, while the worst case of
    // treating it exhaustive (a duplicate clone) is recoverable via purge.
    if (newItems === 0) {
      logger.warn(
        { event: 'mistral.voiceListRepeatedWindow', offset, uniqueCount: byId.size },
        'Mistral voice list repeated a full page with no new ids — treating visible window as exhaustive'
      );
      return { voices: [...byId.values()], truncated: false };
    }
  }

  logger.warn(
    {
      event: 'mistral.voiceListTruncated',
      maxPages: VOICE_LIST_MAX_PAGES,
      returnedCount: byId.size,
    },
    'Mistral voice list pagination cap reached — find-by-name will refuse to clone if voice not found in truncated prefix'
  );
  return { voices: [...byId.values()], truncated: true };
}

/**
 * Delete a cloned voice. Used by eviction logic if Mistral ever surfaces a
 * slot quota (currently undocumented per smoke test). Idempotent — 404
 * on already-deleted is swallowed by callers.
 */
export async function mistralDeleteVoice(voiceId: string, apiKey: string): Promise<void> {
  const response = await mistralFetch(`/audio/voices/${encodeURIComponent(voiceId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    timeoutMs: MISTRAL_FAST_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw await mistralErrorFromResponse(response);
  }

  logger.info({ voiceId }, 'Mistral voice deleted');
}
