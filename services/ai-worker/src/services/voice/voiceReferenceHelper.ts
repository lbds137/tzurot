/**
 * Voice Reference Helper
 *
 * Fetches voice reference audio, and the version of that audio, from the
 * api-gateway. Shared by the TTS synthesis runner (version),
 * ElevenLabsVoiceService and MistralTtsProvider (BYOK cloning) and
 * VoiceRegistrationService (self-hosted voice-engine registration).
 *
 * The /voice-references route is service-auth-protected; this helper
 * sends `X-Service-Auth: ${INTERNAL_SERVICE_SECRET}` on every request.
 * Missing secret is fail-fast — the helper throws before fetching rather
 * than letting api-gateway respond 403. The fail-fast surfaces a config
 * misconfiguration as a clear call-site error (with the right
 * environment variable named) rather than a generic 403 from the
 * gateway that's harder to attribute.
 */

import { z, ZodError } from 'zod';

import { getConfig } from '@tzurot/common-types/config/config';
import { TimeoutError } from '@tzurot/common-types/utils/errors';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { computeVoiceVersion, isVoiceVersion } from '@tzurot/common-types/utils/ttsVoiceKey';
import { withRetry, RetryError } from '../../utils/retry.js';

const logger = createLogger('VoiceReferenceHelper');

/** Timeout for voice reference fetch (15s) — tighter than TTSStep's outer timeout
 * so the failure surfaces as a gateway fetch error rather than a generic TTS timeout. */
const VOICE_REFERENCE_TIMEOUT_MS = 15_000;

/**
 * Per-attempt timeout for the version fetch. Three of these plus the two
 * backoff delays stay under `VERSION_GLOBAL_TIMEOUT_MS` (pinned by
 * voiceReferenceHelper.test.ts).
 */
const VERSION_TIMEOUT_MS = 5_000;
/** Total budget for the version fetch and its retries. */
const VERSION_GLOBAL_TIMEOUT_MS = 20_000;

const versionResponseSchema = z.object({ version: z.string().refine(isVoiceVersion) });

export interface VoiceReferenceResult {
  audioBuffer: Buffer;
  contentType: string;
  /**
   * Duration in seconds, parsed from the buffer's container header where
   * cheaply possible. `undefined` if the format isn't recognized — callers
   * fall back to whatever reactive validation the downstream API does.
   *
   * Currently parsed for: WAV (RIFF header). Other formats (mp3/ogg/m4a/flac)
   * would need format-specific parsers; not implemented because the only
   * caller needing duration today (`MistralTtsProvider`'s 30s pre-flight)
   * primarily sees WAV.
   */
  durationSec?: number;
}

/** The sample's bytes no longer match the version the caller is building for. */
export class VoiceReferenceChangedError extends Error {
  constructor(slug: string) {
    super(`Voice reference for "${slug}" changed while it was being used`);
    this.name = 'VoiceReferenceChangedError';
  }
}

/** The gateway's `error` code for a voice reference it does not have (api-gateway `voiceReferences.ts`). */
const GATEWAY_NOT_FOUND_CODE = 'NOT_FOUND';

/**
 * The gateway answered with a non-2xx status. `gatewayErrorCode` is set only
 * for a 404 whose JSON body carries an `error` code, so a proxy's 404 can be
 * told apart from the gateway's own "no sample" answer.
 */
class GatewayStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly gatewayErrorCode?: string
  ) {
    super(message);
    this.name = 'GatewayStatusError';
  }
}

/**
 * The `error` code of a JSON error body, or undefined when the body has none
 * (a proxy's HTML page, an empty body). Never throws.
 */
async function readGatewayErrorCode(response: globalThis.Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body === 'object' && body !== null && 'error' in body) {
      return typeof body.error === 'string' ? body.error : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

interface GatewayAccess {
  gatewayUrl: string;
  serviceSecret: string;
}

function resolveGatewayAccess(): GatewayAccess {
  const config = getConfig();
  const gatewayUrl = config.GATEWAY_URL;
  if (gatewayUrl === undefined) {
    throw new Error('GATEWAY_URL not configured — cannot fetch voice reference');
  }
  const serviceSecret = config.INTERNAL_SERVICE_SECRET;
  if (serviceSecret === undefined || serviceSecret.length === 0) {
    throw new Error(
      'INTERNAL_SERVICE_SECRET not configured — cannot fetch voice reference (the gateway route requires service auth)'
    );
  }
  return { gatewayUrl, serviceSecret };
}

interface GatewayRequest {
  slug: string;
  /** Appended after the encoded slug, e.g. `/version`. */
  pathSuffix: string;
  /** Names the thing being fetched in error messages. */
  what: string;
  timeoutMs: number;
}

/** GET under `/voice-references/{slug}`; throws on a timeout or a non-2xx. */
async function getFromGateway(
  access: GatewayAccess,
  request: GatewayRequest
): Promise<globalThis.Response> {
  const { slug, pathSuffix, what, timeoutMs } = request;
  const url = `${access.gatewayUrl}/voice-references/${encodeURIComponent(slug)}${pathSuffix}`;

  let response: globalThis.Response;
  try {
    response = await fetch(url, {
      headers: { 'X-Service-Auth': access.serviceSecret },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // AbortSignal.timeout() throws a DOMException with name 'TimeoutError' — that's
    // the Web API sentinel, not our custom TimeoutError. Detect by name string, then
    // re-throw as our typed sentinel so callers can use instanceof.
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new TimeoutError(timeoutMs, `${what} fetch for "${slug}"`, error);
    }
    throw error;
  }

  if (!response.ok) {
    throw new GatewayStatusError(
      `Failed to fetch ${what} for "${slug}": ${response.status} ${response.statusText}`,
      response.status,
      response.status === 404 ? await readGatewayErrorCode(response) : undefined
    );
  }
  return response;
}

/** Retry network errors, timeouts and 5xx; not a 4xx or a malformed body. */
function isTransientGatewayFailure(error: unknown): boolean {
  if (error instanceof GatewayStatusError) {
    return error.status >= 500;
  }
  return !(error instanceof ZodError || error instanceof SyntaxError);
}

/**
 * Fetch the current version of a slug's voice sample, retrying transient
 * failures. Rejects when the slug has no sample (the gateway's NOT_FOUND 404),
 * and with the 404 itself for any other 404.
 */
export async function fetchVoiceVersion(slug: string): Promise<string> {
  const access = resolveGatewayAccess();

  try {
    const result = await withRetry(
      async () => {
        const response = await getFromGateway(access, {
          slug,
          pathSuffix: '/version',
          what: 'voice reference version',
          timeoutMs: VERSION_TIMEOUT_MS,
        });
        return versionResponseSchema.parse(await response.json()).version;
      },
      {
        maxAttempts: 3,
        initialDelayMs: 500,
        maxDelayMs: 1000,
        globalTimeoutMs: VERSION_GLOBAL_TIMEOUT_MS,
        operationName: `voice reference version fetch (${slug})`,
        logger,
        shouldRetry: isTransientGatewayFailure,
      }
    );
    return result.value;
  } catch (error) {
    throw error instanceof RetryError ? error.lastError : error;
  }
}

/**
 * Current version of a slug's voice sample, or null when the gateway has no
 * sample (or no such character). Only the gateway's own NOT_FOUND 404 maps to
 * null. Every other failure rethrows, including a 404 from a proxy or any
 * other non-gateway source, so a cleanup never mistakes an outage for "nothing
 * to keep". A rethrown failure fails the cleanup job, which BullMQ then retries.
 */
export async function findVoiceVersion(slug: string): Promise<string | null> {
  try {
    return await fetchVoiceVersion(slug);
  } catch (error) {
    if (
      error instanceof GatewayStatusError &&
      error.status === 404 &&
      error.gatewayErrorCode === GATEWAY_NOT_FOUND_CODE
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Fetch a slug's voice sample.
 *
 * @param expectedVersion The version the caller is building a voice copy for
 * @throws VoiceReferenceChangedError when the downloaded bytes have a different
 *   version, so new audio is never stored under an old version
 */
export async function fetchVoiceReference(
  slug: string,
  expectedVersion: string
): Promise<VoiceReferenceResult> {
  const access = resolveGatewayAccess();
  logger.info({ slug }, 'Fetching voice reference from gateway');

  const response = await getFromGateway(access, {
    slug,
    pathSuffix: '',
    what: 'voice reference',
    timeoutMs: VOICE_REFERENCE_TIMEOUT_MS,
  });

  const audioBuffer = Buffer.from(await response.arrayBuffer());
  if (computeVoiceVersion(audioBuffer) !== expectedVersion) {
    throw new VoiceReferenceChangedError(slug);
  }
  const contentType = response.headers.get('content-type') ?? 'audio/wav';
  const durationSec = parseAudioDurationSec(audioBuffer, contentType);

  return { audioBuffer, contentType, durationSec };
}

/**
 * Best-effort duration parser. Returns `undefined` for unrecognized formats
 * rather than throwing — callers should treat duration as advisory.
 */
export function parseAudioDurationSec(
  audioBuffer: Buffer,
  contentType: string
): number | undefined {
  if (isWavBuffer(audioBuffer, contentType)) {
    return parseWavDurationSec(audioBuffer);
  }
  return undefined;
}

function isWavBuffer(audioBuffer: Buffer, contentType: string): boolean {
  if (contentType.includes('wav') || contentType.includes('wave')) {
    return true;
  }
  // Fallback: detect by RIFF/WAVE magic bytes — some servers return generic
  // 'application/octet-stream' for WAV uploads.
  return (
    audioBuffer.length >= 12 &&
    audioBuffer.toString('ascii', 0, 4) === 'RIFF' &&
    audioBuffer.toString('ascii', 8, 12) === 'WAVE'
  );
}

/**
 * Parse a WAV (RIFF/WAVE) buffer's duration in seconds.
 *
 * Walks the RIFF chunk list to find both `fmt ` (for the stored byteRate) and
 * `data` (audio bytes). Duration = `data_bytes / byteRate`. Reads the stored
 * `byteRate` field directly rather than deriving it from sampleRate × channels
 * × bytesPerSample — the derived formula is only correct for PCM
 * (audioFormat=1) and silently produces wrong durations for compressed WAV
 * formats (ADPCM, A-law, μ-law). The stored byteRate is correct for any
 * audioFormat.
 *
 * Assumes `fmt ` appears before `data` in the chunk stream — universally true
 * in practice (Mistral references, Discord exports, every standard WAV
 * encoder), but technically a non-conforming WAV could place `data` first. In
 * that case `byteRate` is missing when we hit the data-chunk break and the
 * function returns `undefined` (safe degradation; caller falls through to the
 * reactive Mistral 400 path).
 *
 * Returns `undefined` when the buffer is too short, the chunks aren't found,
 * or `byteRate === 0` — the caller proceeds without the optimization rather
 * than failing the whole TTS path on a malformed reference.
 */
function parseWavDurationSec(audioBuffer: Buffer): number | undefined {
  // RIFF header: 12 bytes ("RIFF" + chunk size + "WAVE")
  if (audioBuffer.length < 12) {
    return undefined;
  }
  if (
    audioBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    audioBuffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return undefined;
  }

  let byteRate: number | undefined;
  let dataSize: number | undefined;

  // Walk subchunks starting at byte 12.
  let offset = 12;
  while (offset + 8 <= audioBuffer.length) {
    const chunkId = audioBuffer.toString('ascii', offset, offset + 4);
    const chunkSize = audioBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'fmt ' && chunkSize >= 16 && dataStart + 16 <= audioBuffer.length) {
      // fmt chunk layout (PCM, 16 bytes — extended formats add fields after
      // bitsPerSample, but byteRate is at the same offset for all): audioFormat(2)
      // numChannels(2) sampleRate(4) byteRate(4) blockAlign(2) bitsPerSample(2).
      // The `chunkSize >= 16` guard prevents reading past the chunk's declared
      // bounds — a malformed WAV with `chunkSize=4` could otherwise pass the
      // buffer-length check and read garbage from the next chunk's territory.
      byteRate = audioBuffer.readUInt32LE(dataStart + 8);
    } else if (chunkId === 'data') {
      dataSize = chunkSize;
      break; // data chunk found — stop walking
    }

    // RIFF chunks are word-aligned: pad odd sizes by 1 byte.
    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (byteRate === undefined || dataSize === undefined || byteRate === 0) {
    return undefined;
  }

  return dataSize / byteRate;
}
