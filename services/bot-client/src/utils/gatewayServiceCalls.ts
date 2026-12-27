/**
 * Service-to-service gateway calls (typed-client backed).
 *
 * These wrap the generated `ServiceClient` for the bot's own infrastructure
 * calls — channel/admin-settings reads, DM-session writes, conversation
 * personality lookup, diagnostic response-id updates. They previously lived as
 * hand-written `fetch()` methods on `GatewayClient`; they were migrated here so
 * their paths are codegen'd from the route manifest (and so can never drift out
 * of sync with the gateway mounts again).
 *
 * Each helper preserves the old method's ergonomics — bot-side TTL caching for
 * the hot reads, null-on-error for safe reads, and fire-and-forget (log, never
 * throw) for the best-effort writes — so call sites only swap the import, not
 * their control flow. The `ServiceClient` is minted per-call via the cheap,
 * stateless `getServiceClient()` factory.
 */

import { getConfig } from '@tzurot/common-types/config/config';
import { fetch as undiciFetch, Agent } from 'undici';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import { type FooterStyle } from '@tzurot/common-types/constants/footerVocabulary';
import { MULTI_TAG } from '@tzurot/common-types/constants/message';
import { JobStatus } from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { type GetAdminSettingsResponse } from '@tzurot/common-types/schemas/api/adminSettings';
import { SystemSettingsSchema } from '@tzurot/common-types/schemas/api/systemSettings';
import { type GetChannelSettingsResponse } from '@tzurot/common-types/schemas/api/channel';
import {
  TtsRegenerateResponseSchema,
  type TtsRegenerateRequest,
  type TtsRegenerateResponse,
} from '@tzurot/common-types/schemas/api/tts-regenerate';
import { type SttProvider } from '@tzurot/common-types/types/sttProvider';
import {
  TimeoutError,
  AudioTooLongError,
  UnsupportedAudioFormatError,
  SttUnavailableError,
} from '@tzurot/common-types/utils/errors';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';
import type { LoadedPersonality, MessageContext, TranscribeResponse } from '../types.js';
import { getValidatedServiceSecret } from '../startup.js';
import { getServiceClient } from './gatewayClients.js';
import { isConnectionFailure, withGatewayRetry } from './gatewayRetry.js';

const logger = createLogger('gatewayServiceCalls');

/**
 * Channel settings lookups. 30s TTL balances per-message performance with
 * responsiveness to activation changes; 1000-entry cap bounds memory.
 */
const channelSettingsCache = new TTLCache<GetChannelSettingsResponse>({
  ttl: 30 * 1000,
  maxSize: 1000,
});

/**
 * AdminSettings singleton. Longer TTL (changes rarely, admin-only); single
 * entry since it's a singleton.
 */
const adminSettingsCache = new TTLCache<GetAdminSettingsResponse>({
  ttl: 60 * 1000,
  maxSize: 1,
});

const ADMIN_SETTINGS_CACHE_KEY = 'admin-settings';

/**
 * Invalidate channel settings cache for a specific channel.
 * Call when a channel is activated, deactivated, or its settings change.
 */
export function invalidateChannelSettingsCache(channelId: string): void {
  channelSettingsCache.delete(channelId);
  logger.debug({ channelId }, 'Invalidated channel settings cache');
}

/**
 * Clear all channel settings cache entries.
 * Used by pub/sub invalidation for 'all' events and for testing.
 */
export function clearAllChannelSettingsCache(): void {
  channelSettingsCache.clear();
}

/**
 * Invalidate the admin settings cache. Call when admin settings are updated.
 */
export function invalidateAdminSettingsCache(): void {
  adminSettingsCache.delete(ADMIN_SETTINGS_CACHE_KEY);
  logger.debug('Invalidated admin settings cache');
}

/** @internal For testing only. */
export function _clearAdminSettingsCacheForTesting(): void {
  adminSettingsCache.clear();
}

/**
 * Channel settings (activation + override state) for a channel. Cached 30s.
 * Returns null on any gateway error so callers can treat "unknown" as
 * "not activated" without a try/catch. Used per-message by the auto-response
 * processors, so the cache matters.
 */
export async function getChannelSettingsCached(
  channelId: string
): Promise<GetChannelSettingsResponse | null> {
  const cached = channelSettingsCache.get(channelId);
  if (cached !== null) {
    logger.debug({ channelId }, 'Channel settings cache hit');
    return cached;
  }

  const result = await getServiceClient().getChannelSettings(channelId);
  if (!result.ok) {
    logger.warn({ channelId, status: result.status }, 'Channel settings check failed');
    return null;
  }

  // Cache the result (including "no settings" responses).
  channelSettingsCache.set(channelId, result.data);
  logger.debug({ channelId, hasSettings: result.data.hasSettings }, 'Cached channel settings');
  return result.data;
}

/**
 * AdminSettings singleton. Cached 60s; null on error. Reads the service-only
 * `/api/internal/admin-settings` alias (the owner `/api/admin/settings` route
 * hard-rejects service callers via requireUserAuth before the handler's
 * service-or-owner check can run).
 */
export async function getAdminSettingsCached(): Promise<GetAdminSettingsResponse | null> {
  const cached = adminSettingsCache.get(ADMIN_SETTINGS_CACHE_KEY);
  if (cached !== null) {
    logger.debug('Admin settings cache hit');
    return cached;
  }

  const result = await getServiceClient().getAdminSettingsInternal();
  if (!result.ok) {
    logger.warn({ status: result.status }, 'Admin settings fetch failed');
    return null;
  }

  adminSettingsCache.set(ADMIN_SETTINGS_CACHE_KEY, result.data);
  logger.debug('Admin settings fetched and cached');
  return result.data;
}

/**
 * The admin-configured multi-character cap (how many characters may respond to
 * one message). Rides the 60s admin-settings cache, so a fan-out pays no extra
 * gateway roundtrip.
 *
 * Never throws. Falls back to `MULTI_TAG.MAX_TAGS` when the gateway is down,
 * the column has never been seeded, or the stored value fails its schema
 * bounds — a bad or missing setting must not stop characters from responding.
 * Covered by 'getMultiTagCap' in gatewayServiceCalls.test.ts.
 */
export async function getMultiTagCap(): Promise<number> {
  try {
    const settings = await getAdminSettingsCached();
    const raw = settings?.systemSettings?.multiTagMaxCharacters;
    const parsed = SystemSettingsSchema.shape.multiTagMaxCharacters.safeParse(raw);
    if (!parsed.success) {
      return MULTI_TAG.MAX_TAGS;
    }
    return parsed.data;
  } catch (error) {
    logger.warn({ err: error }, 'Multi-tag cap lookup failed; using the in-code floor');
    return MULTI_TAG.MAX_TAGS;
  }
}

/**
 * Record the active personality in a DM channel after a multi-tag fan-out.
 * Idempotent; best-effort (logs on failure, never throws — a transient gateway
 * hiccup must not break the delivery itself).
 *
 * On success, invalidates the 30s channel-settings cache so the next bare DM
 * message sees the newly-recorded active personality instead of the stale
 * previous-session one for up to 30s.
 */
export async function setDmSessionPersonality(
  channelId: string,
  personalitySlug: string
): Promise<void> {
  const result = await getServiceClient().setDmSession({ channelId, personalitySlug });
  if (!result.ok) {
    logger.error(
      { status: result.status, channelId, personalitySlug },
      'Failed to record DM session'
    );
    return;
  }
  invalidateChannelSettingsCache(channelId);
  logger.debug({ channelId, personalitySlug }, 'DM session personality recorded');
}

/**
 * Look up which personality sent a message by Discord message ID (the tier-2
 * DB fallback for reply resolution when the Redis cache misses). Returns null
 * when no message is found (404) or on any error. Works for DMs and guild
 * channels — the query is keyed on `discordMessageId`, with
 * `includeIncognitoEvidence` sent on the wire in string form ('true'/'false')
 * only by the context-menu resolver.
 */
export async function lookupPersonalityFromMessage(
  discordMessageId: string,
  opts?: { includeIncognitoEvidence?: boolean }
): Promise<{
  personalityId: string;
  personalityName?: string;
  personalitySlug?: string;
  role?: string;
  incognito?: boolean | null;
  triggerMemoryExists?: boolean;
} | null> {
  const result = await getServiceClient().lookupPersonalityFromMessage({
    discordMessageId,
    ...(opts?.includeIncognitoEvidence !== undefined && {
      includeIncognitoEvidence: String(opts.includeIncognitoEvidence),
    }),
  });
  if (!result.ok) {
    // 404 (no message) and other errors both resolve to "not found" here.
    logger.debug(
      { discordMessageId, status: result.status },
      'No personality found for Discord message ID'
    );
    return null;
  }
  logger.debug(
    { discordMessageId, personalityId: result.data.personalityId },
    'Found personality via conversation lookup'
  );
  // Normalize null → undefined on personalityName to preserve the original
  // method's contract (the route schema permits null; callers only ever
  // expected string | undefined).
  return {
    personalityId: result.data.personalityId,
    personalityName: result.data.personalityName ?? undefined,
    personalitySlug: result.data.personalitySlug,
    role: result.data.role,
    incognito: result.data.incognito,
    triggerMemoryExists: result.data.triggerMemoryExists,
  };
}

/**
 * Link a diagnostic log with the Discord message IDs of its response chunks so
 * future /inspect lookups by response-message-ID resolve. Fire-and-forget:
 * logs on failure, never throws.
 */
export async function updateDiagnosticResponseIds(
  requestId: string,
  responseMessageIds: string[]
): Promise<void> {
  const result = await getServiceClient().updateDiagnosticResponseIds(requestId, {
    responseMessageIds,
  });
  if (!result.ok) {
    logger.warn({ requestId, status: result.status }, 'Failed to update diagnostic response IDs');
    return;
  }
  logger.debug({ requestId, responseMessageIds }, 'Updated diagnostic response IDs');
}

/**
 * Refresh the caller's retention activity signal for a pure-client slash command
 * — one that renders entirely bot-side (e.g. /help) and never otherwise reaches
 * the gateway. Best-effort: logs on failure, never throws. The interaction path
 * must neither wait on nor fail for this (called fire-and-forget from the funnel).
 */
export async function stampUserActivity(discordId: string): Promise<void> {
  const result = await getServiceClient().stampUserActivity({ discordId });
  if (!result.ok) {
    logger.warn({ discordId, status: result.status }, 'Failed to stamp user activity');
  }
}

/**
 * Submit retries absorb a deploy window: Railway redeploys services in
 * parallel, so bot-client can be live for several seconds before the gateway
 * answers. 2s/4s/8s backoff spans ~14s, comfortably past the ~8s gap observed
 * at the beta.199 release. Every caller has already acked before reaching here
 * — a webhook reply has no interaction deadline at all, and the slash-command
 * path deferred long before this call, leaving a 15-minute follow-up window —
 * so the wait is invisible unless it saves the response.
 */
const SUBMIT_MAX_ATTEMPTS = 4;
const SUBMIT_RETRY_BASE_DELAY_MS = 2000;

/**
 * Submit an async AI generation job. Returns the job/request IDs immediately;
 * the result is delivered later via the Redis result stream (JobTracker).
 * Throws on failure — the chat path needs to surface submission errors.
 */
export async function generate(
  personality: LoadedPersonality,
  context: MessageContext
): Promise<{ jobId: string; requestId: string; duplicate: boolean }> {
  // Attachment-payload context — kept because the gateway downloads
  // extended-context attachments synchronously before responding, so this is
  // the first place to look if the heavy-attachment submit timeout recurs.
  logger.debug(
    {
      contextKeys: Object.keys(context),
    },
    'Submitting generation context'
  );
  const { result, attempts } = await withGatewayRetry(
    () =>
      getServiceClient().aiGenerate({
        personality,
        message: context.messageContent,
        context,
      }),
    {
      maxAttempts: SUBMIT_MAX_ATTEMPTS,
      baseDelayMs: SUBMIT_RETRY_BASE_DELAY_MS,
      operation: 'submitting generation job',
      // Submitting creates a paid job, so only a failed CONNECTION is safe to
      // repeat — see isConnectionFailure. This also keeps the worst case at
      // ~14s instead of four 60s timeouts.
      isRetryable: isConnectionFailure,
      context: { channelId: context.channelId, triggerMessageId: context.triggerMessageId },
    }
  );
  if (!result.ok) {
    logger.error({ status: result.status, error: result.error, attempts }, 'Failed to submit job');
    throw new Error(`Gateway request failed: ${result.status} ${result.error}`);
  }
  // A `duplicate: true` reply on a retry (`attempts > 1`) means an earlier
  // attempt of this call landed before a mid-flight network reset — nobody else
  // is tracking it locally, so adopt it as a normal submission instead of
  // dropping the paid result. Keep `duplicate: true` on attempt 1 so a
  // concurrent duplicate cannot steal tracking while attempt 1 is still inside
  // `createJobChain`, nor re-track a fast job that already completed. If
  // another caller already tracks this jobId, `JobTracker.trackJob` and
  // `registerSubmittedSlot` refuse to overwrite it.
  const adoptedRetry = result.data.duplicate === true && attempts > 1;
  const duplicate = result.data.duplicate === true && !adoptedRetry;
  logger.info(
    { jobId: result.data.jobId, duplicate, ...(adoptedRetry && { attempts, adoptedRetry: true }) },
    duplicate ? 'Duplicate generation request matched existing job' : 'Job submitted successfully'
  );
  return { jobId: result.data.jobId, requestId: result.data.requestId, duplicate };
}

/**
 * Confirm a job result was delivered to Discord (PENDING_DELIVERY → DELIVERED).
 * Best-effort: logs on failure and never throws (the transport catches
 * network/timeout errors and returns a failure result). An unconfirmed row
 * stays PENDING_DELIVERY until the ai-worker cleanup job removes it at its age
 * limit.
 */
export async function confirmDelivery(jobId: string): Promise<void> {
  const result = await getServiceClient().aiConfirmDelivery(jobId);
  if (!result.ok) {
    logger.error({ status: result.status, jobId }, 'Failed to confirm delivery');
    return;
  }
  logger.debug({ jobId }, 'Delivery confirmed');
}

/**
 * Filter a broadcast batch's delivery-log ids down to the still-pending
 * subset — the DM worker's stall-rerun double-DM guard. THROWS on gateway
 * failure: this runs BEFORE any DM is sent, so failing the job here is safe
 * and lets BullMQ's queue-level retry (attempts + backoff) actually re-run
 * the batch. Swallowing the error would complete the job with the whole
 * batch silently undelivered.
 */
export async function filterPendingDeliveries(
  releaseId: string,
  deliveryLogIds: string[]
): Promise<string[]> {
  const result = await getServiceClient().releaseBroadcastPending(releaseId, { deliveryLogIds });
  if (!result.ok) {
    logger.error({ status: result.status, releaseId }, 'Failed to filter pending deliveries');
    throw new Error(`Pending-delivery filter failed: ${result.status} ${result.error}`);
  }
  return result.data.pendingDeliveryLogIds;
}

// Four more gateway seams (filterNotifyEligible, reportNotifyOutcomes,
// reportDeliveries, reportPersonaDmUndeliverable, plus the DeliveryReport
// types) live in retentionGatewayCalls.ts — split out to keep this file under
// its line budget; same typed-client pattern as everything here.

// ---------------------------------------------------------------------------
// Raw-fetch helpers (the three sanctioned exceptions to typed-client usage).
//
//   transcribe — a synchronous job-wait (`?wait=true`) that can legitimately
//     run up to STT_GATEWAY (240s), exceeding the route-manifest's 60s
//     timeoutMs cap. It's a long-poll job pattern, not RPC, so it stays a raw
//     call with its own timeout + transient-network retry.
//   requestTtsRegeneration — the same long-poll shape (TTS job-wait up to
//     JOB_WAIT = 600s), via undici with a raised headers/body timeout.
//   healthCheck — `/health` is a public root-level liveness probe, not part of
//     the gateway's typed `/api/*` contract.
//
// All are allow-listed in gatewayFetchGuard.test.ts via the
// `raw-fetch-allowed:` marker on their fetch lines.
// ---------------------------------------------------------------------------

const TRANSIENT_NETWORK_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'ECONNREFUSED']);
// Total attempts = (MAX - 1) loop iterations + one final attempt outside the
// loop, so MAX=3 means three tries. The final attempt is split out so its
// failure can log the exhausted-retries context before re-throwing.
const TRANSCRIBE_MAX_ATTEMPTS = 3;
const TRANSCRIBE_RETRY_BASE_DELAY_MS = 500;

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const cause = (err as Error & { cause?: { code?: string } }).cause;
  return cause?.code !== undefined && TRANSIENT_NETWORK_CODES.has(cause.code);
}

async function retryTranscribeOnTransientNetworkError<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt < TRANSCRIBE_MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientNetworkError(err)) {
        throw err;
      }
      const delayMs = TRANSCRIBE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      logger.warn(
        { err, attempt, nextDelayMs: delayMs },
        'Transient network error during transcribe; retrying'
      );
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  // Final attempt — log on failure before re-throwing so attempt-count context
  // survives propagation to the caller's error handler.
  try {
    return await fn();
  } catch (err) {
    logger.warn(
      { err, attempt: TRANSCRIBE_MAX_ATTEMPTS },
      'Transcribe failed on final attempt; no more retries'
    );
    throw err;
  }
}

// Bot-client-side shapes (NOT the common-types route schema). The wire
// contract is validated server-side against TranscribeRequestSchema; these
// describe what bot-client builds from Discord attachments / reads off the
// raw transcribe response, so they intentionally live here rather than being
// imported.
interface TranscribeAttachment {
  url: string;
  contentType: string;
  name?: string;
  size?: number;
  isVoiceMessage?: boolean;
  duration?: number;
  waveform?: string;
}

interface TranscribeResult {
  content: string;
  /** Which STT provider produced the transcript; surfaced as user-visible attribution. */
  provider?: SttProvider;
  /**
   * User's resolved `footerStyle` default. `'off'` ⇒ suppress the
   * `-# via X` footer; any other value or `undefined` ⇒ render it.
   */
  footerStyle?: FooterStyle;
  metadata?: { processingTimeMs?: number };
}

async function transcribeOnce(
  attachments: TranscribeAttachment[],
  userId: string | undefined,
  channelId: string | undefined
): Promise<TranscribeResult> {
  // raw-fetch-allowed: synchronous STT job-wait (up to 240s) exceeds the typed
  // client's 60s timeoutMs cap — long-poll job pattern, not RPC.
  const response = await fetch(`${getConfig().GATEWAY_URL}/api/internal/ai/transcribe?wait=true`, {
    method: 'POST',
    headers: {
      'Content-Type': CONTENT_TYPES.JSON,
      'X-Service-Auth': getValidatedServiceSecret(),
    },
    body: JSON.stringify({
      attachments,
      ...(userId !== undefined && { userId }),
      ...(channelId !== undefined && { channelId }),
    }),
    signal: AbortSignal.timeout(TIMEOUTS.STT_GATEWAY),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Transcription request failed: ${response.status} (${errorText.length} chars)`);
  }

  const data = (await response.json()) as TranscribeResponse;

  if (data.status !== JobStatus.Completed) {
    throw new Error(`Transcription job ${data.jobId} status: ${data.status}`);
  }

  // A failed transcription RESOLVES the job (success:false) rather than rejecting, so
  // it arrives here as a Completed status with empty content + a structured
  // failureReason. Reconstruct a typed error from that reason — Error instances can't
  // survive the BullMQ/Redis job boundary, so failureReason is the wire carrier — so
  // VoiceTranscriptionService can show "taking too long" / "too long" / "couldn't read
  // that audio format" instead of the generic "couldn't transcribe".
  const failureReason = data.result?.failureReason;
  if (failureReason === 'timeout') {
    // VOICE_ENGINE_API is the timeout that actually fires upstream (the ai-worker's
    // per-call STT budget); STT_GATEWAY is the bot's own wall. Use the upstream value
    // so TimeoutError.timeoutMs is accurate if it's ever read for diagnostics.
    throw new TimeoutError(TIMEOUTS.VOICE_ENGINE_API, 'voice transcription');
  }
  if (failureReason === 'too_long') {
    throw new AudioTooLongError(data.result?.error);
  }
  if (failureReason === 'unsupported_format') {
    throw new UnsupportedAudioFormatError(data.result?.error);
  }
  if (failureReason === 'unavailable') {
    // The per-provider retries within the cascade already ran server-side
    // (job-level retries deliberately fast-fail this shape) — surface a
    // retry-aware message, not the generic one.
    throw new SttUnavailableError(data.result?.error);
  }

  if (
    data.result?.content === undefined ||
    data.result.content === null ||
    data.result.content.length === 0
  ) {
    throw new Error('No transcript in job result');
  }

  logger.info({ jobId: data.jobId }, 'Transcription completed');
  return {
    content: data.result.content,
    provider: data.result.provider,
    footerStyle: data.result.footerStyle,
    metadata: data.result.metadata,
  };
}

/**
 * Request voice transcription (synchronous). Retries on transient network
 * errors (api-gateway container swap during Railway deploy surfaces as
 * `UND_ERR_SOCKET`/`ECONNRESET`/`ECONNREFUSED`); idempotent because the
 * ai-worker job is keyed by requestId. HTTP-level errors are NOT retried.
 */
export async function transcribe(
  attachments: TranscribeAttachment[],
  userId?: string,
  channelId?: string
): Promise<TranscribeResult> {
  try {
    return await retryTranscribeOnTransientNetworkError(() =>
      transcribeOnce(attachments, userId, channelId)
    );
  } catch (error) {
    logger.error({ err: error }, 'Transcription failed');
    throw error;
  }
}

/** Liveness probe against the gateway's public /health endpoint. */
export async function healthCheck(): Promise<boolean> {
  try {
    // raw-fetch-allowed: /health is a public root-level liveness probe, not part
    // of the typed /api/* contract.
    const response = await fetch(`${getConfig().GATEWAY_URL}/health`);
    return response.ok;
  } catch (error) {
    logger.error({ err: error }, 'Health check failed');
    return false;
  }
}

// ---------------------------------------------------------------------------
// TTS regeneration (long-poll, USER-audience route)
// ---------------------------------------------------------------------------

/**
 * Socket-level ceiling for the TTS-regeneration long-poll: the request's own
 * abort budget plus a margin, so the AbortSignal is always the timer that
 * fires first (and reports a clean TimeoutError) rather than undici's.
 */
const TTS_REGEN_SOCKET_TIMEOUT_MS = GATEWAY_TIMEOUTS.TTS_REGENERATE + 30_000;

/**
 * Dispatcher for the long-poll. Node's fetch (undici) applies a 300s
 * headersTimeout and bodyTimeout by default (undici `lib/dispatcher/client.js`),
 * and the gateway sends no response headers until the TTS job finishes, so
 * without raising both a long synthesis would die at 300s regardless of the
 * request's AbortSignal. Pinned by the `dispatcher` assertion in
 * gatewayServiceCalls.test.ts.
 */
const ttsRegenDispatcher = new Agent({
  headersTimeout: TTS_REGEN_SOCKET_TIMEOUT_MS,
  bodyTimeout: TTS_REGEN_SOCKET_TIMEOUT_MS,
});

/** The Discord user a forwarded-identity request acts as. */
interface ForwardedUser {
  id: string;
  username: string;
  displayName: string;
  bot: boolean | null | undefined;
}

/**
 * POST /api/user/history/tts-regenerate, parsed against the route contract.
 *
 * A synchronous long-poll (the gateway waits on the BullMQ TTS job for up to
 * JOB_WAIT = 600s), far past the route manifest's 60s `timeoutMs` cap, so the
 * typed client cannot carry it; it carries the same forwarded-identity headers
 * the generated user client sends. No retry: re-sending would re-enqueue (and
 * potentially re-bill) a synthesis whose first attempt may still be running.
 * Throws on any non-2xx, timeout or contract mismatch.
 */
export async function requestTtsRegeneration(
  user: ForwardedUser,
  request: TtsRegenerateRequest,
  /** Correlation id the caller minted and logs; sent as `X-Request-ID`. */
  requestId: string
): Promise<TtsRegenerateResponse> {
  // raw-fetch-allowed: synchronous TTS job-wait (up to JOB_WAIT = 600s) exceeds
  // the typed client's 60s timeoutMs cap — long-poll job pattern, not RPC.
  const response = await undiciFetch(`${getConfig().GATEWAY_URL}/api/user/history/tts-regenerate`, {
    method: 'POST',
    headers: {
      'Content-Type': CONTENT_TYPES.JSON,
      'X-Service-Auth': getValidatedServiceSecret(),
      'X-Request-ID': requestId,
      'X-User-Id': user.id,
      'X-User-Username': encodeURIComponent(user.username),
      'X-User-DisplayName': encodeURIComponent(user.displayName),
      'X-User-Is-Bot': String(user.bot),
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(GATEWAY_TIMEOUTS.TTS_REGENERATE),
    dispatcher: ttsRegenDispatcher,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `TTS regeneration request failed: ${response.status} (${errorText.length} chars)`
    );
  }
  const data: unknown = await response.json();
  const parsed = TtsRegenerateResponseSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error('TTS regeneration response did not match its contract');
  }
  return parsed.data;
}
