/**
 * API Error Parser
 *
 * Parses errors from LangChain/OpenRouter API calls and extracts structured
 * error information for retry logic, user messaging, and logging.
 *
 * LangChain wraps OpenRouter API errors in various ways. This module handles:
 * - HTTP status codes from API responses
 * - Error messages containing status info
 * - Network errors (ECONNRESET, ETIMEDOUT, etc.)
 * - OpenRouter-specific error patterns (quota, rate limit, etc.)
 *
 * @see https://openrouter.ai/docs/errors - OpenRouter error codes reference
 */

import { AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import {
  ApiErrorType,
  ApiErrorCategory,
  USER_ERROR_MESSAGES,
  TransientErrorCode,
  ERROR_MESSAGES,
  MAX_ERROR_MESSAGE_LENGTH,
  generateErrorReferenceId,
  classifyHttpStatus,
  isPermanentError,
} from '@tzurot/common-types/constants/error';
import { type ApiErrorInfo } from '@tzurot/common-types/types/schemas/generation';

/**
 * OpenRouter's wording when a model id is not in its catalog — the shape a
 * staggered provider release produces for a model that exists upstream but is
 * not yet published on OpenRouter. Named separately from the broader
 * MODEL_NOT_FOUND group below because `detectSpecialCases` hoists this pattern,
 * not the whole group, above HTTP-status classification: OpenRouter returns it
 * wrapped in a 400, which would otherwise read as BAD_REQUEST.
 *
 * Anchored through "model ID" — the full verified specimen shape — so sibling
 * "not a valid model <other-noun>" wordings (e.g. a rejected request
 * parameter) keep their BAD_REQUEST classification and surface as the config
 * bugs they are instead of entering the retarget cascade.
 */
const INVALID_MODEL_ID_PATTERN = /not a valid model id/i;

/**
 * OpenRouter's wording for a model it restricts to listed agent apps — an
 * access gate returned as a 403, which status mapping would read as a content
 * refusal. Only this specimen phrase is hoisted, not a broader access pattern.
 */
const OPENROUTER_HARNESS_ONLY_PATTERN = /only available on agentic harnesses/i;

/**
 * z.ai's error-code token for "the configured model id is not a real z.ai
 * model" — body code `1214` paired with a `modelCode: does not exist`
 * message, wrapped in a 400. This deliberately survives the client-boundary
 * prefix-stripping fix (`toZaiWireModelId`): it is the live defense for a
 * genuinely nonexistent CONFIGURED model, not dead code left over from before
 * that fix.
 *
 * Anchored on the code token in "code position" rather than a bare `/1214/`
 * — a bare numeric match collides with timestamps and character counts
 * elsewhere in the message. The exact JSON framing of z.ai's error body is
 * unverified, so this anchors on token proximity (`code` immediately
 * followed by the number, allowing for quoting/colon/whitespace variance)
 * rather than a fixed JSON shape.
 *
 * The trailing `(?!\d)` pins the exact code rather than a prefix of a longer
 * run, so a future `12140` reads as the different code it is. That matters
 * because this token doubles as the drift signal: without the boundary, a
 * renumbering that kept `1214` as a prefix would keep matching silently
 * instead of surfacing. No leading boundary is needed — the character class
 * admits only quotes, colon and whitespace, so a preceding digit already
 * blocks the match.
 *
 * The separator class is `*` rather than `+` on purpose, so a hypothetical
 * unseparated `code1214` still matches: the wire framing here was recorded
 * as prose rather than captured raw, so narrowing it would be tightening
 * against a shape nobody has observed. The cost is that a concatenation
 * like `errorCode1214` also matches, which the required co-match on the
 * message shape below makes practically unreachable.
 */
const ZAI_MODEL_NOT_FOUND_CODE_PATTERN = /code["':\s]*"?1214(?!\d)/i;

/**
 * The message-shape half of the z.ai model-not-found signal — paired with
 * `ZAI_MODEL_NOT_FOUND_CODE_PATTERN` above. Both must match for the hoist to
 * fire: the code token alone is not enough to avoid collisions, and the
 * message shape alone is not distinctive enough to trust without the code.
 */
const ZAI_MODEL_NOT_FOUND_MESSAGE_PATTERN = /modelcode.*does not exist/i;

/**
 * z.ai's content-safety refusal wording, wrapped in a 400. Anchored on the
 * distinctive core rather than the full observed sentence so leading-phrase
 * variance is tolerated, while staying specific enough that an unrelated
 * paraphrase does not match.
 */
const ZAI_CONTENT_SAFETY_REFUSAL_PATTERN = /potentially unsafe or sensitive content/i;

/**
 * Patterns to detect specific error types from error messages
 */
const ERROR_PATTERNS = {
  // Our OWN shared-free-key fair-share quota (FreeTierRequestQuota throws an
  // ApiError with this distinctive sentinel). Listed FIRST so it wins over the
  // broad QUOTA_EXCEEDED patterns below (`free tier.*limit`, `daily.*limit`) —
  // the sentinel avoids those words to stay unambiguous either way.
  FREE_TIER_QUOTA: [/free-tier fair-share/i],
  // OpenRouter quota/payment errors
  QUOTA_EXCEEDED: [
    /quota.*exceeded/i,
    /exceeded.*quota/i,
    /insufficient.*credits/i,
    /payment.*required/i,
    /billing/i,
    /daily.*limit/i,
    /50 requests per day/i,
    /free tier.*limit/i,
  ],
  // Rate limiting
  RATE_LIMIT: [/rate.*limit/i, /too many requests/i, /throttl/i, /slow down/i],
  // Authentication
  AUTHENTICATION: [
    /invalid.*api.*key/i,
    /unauthorized/i,
    /authentication.*failed/i,
    /api.*key.*invalid/i,
  ],
  // A provider's INPUT filter refused the payload. Listed before
  // CONTENT_POLICY so the narrower provider-refusal reading wins. Two
  // providers are covered so far: Alibaba's (Qwen on OpenRouter) INPUT
  // filter, which returns body code `data_inspection_failed` with "Input
  // image data may contain inappropriate content" or, for text input, "Input
  // text data may contain inappropriate content"; and z.ai's content-safety
  // refusal, anchored on "potentially unsafe or sensitive content". Through
  // the OpenAI SDK, Alibaba's code arrives in the OpenRouter upstream body
  // (`error.error.metadata.raw`), not in the generic message, so this group
  // is also scanned there (see detectSpecialCases). The
  // advance-not-terminate semantics rest on a provider refusing what another
  // would accept. The two entries are NOT equally evidenced: other providers
  // were observed describing the image Alibaba's filter refused; for z.ai the
  // refusal was observed permanent for that model, but no other provider was
  // observed accepting the same payload (unverified). Broaden only with
  // per-provider evidence — the narrower reading still matters even though
  // both categories advance the fallback loop: PROVIDER_CONTENT_REFUSED
  // renders a different user-facing placeholder than CONTENT_POLICY and
  // drives the piggyback tier's z.ai free-tier failure reactor, so a generic
  // phrase would mis-attribute an ordinary content-policy refusal to a
  // specific provider's input filter.
  PROVIDER_CONTENT_REFUSED: [
    /data_inspection_failed/i,
    /input image data may contain inappropriate content/i,
    /input text data may contain inappropriate content/i,
    ZAI_CONTENT_SAFETY_REFUSAL_PATTERN,
  ],
  // Content policy
  CONTENT_POLICY: [
    /content.*policy/i,
    /safety.*filter/i,
    /moderation/i,
    /blocked.*content/i,
    /refused.*generate/i,
  ],
  // Context window
  CONTEXT_WINDOW: [
    /context.*length/i,
    /maximum.*context/i,
    /token.*limit/i,
    /too.*long/i,
    /context.*window/i,
  ],
  // Model availability
  MODEL_NOT_FOUND: [
    /model.*not.*found/i,
    /model.*unavailable/i,
    /invalid.*model/i,
    INVALID_MODEL_ID_PATTERN,
    OPENROUTER_HARNESS_ONLY_PATTERN,
  ],
  // OpenRouter provider-routing exhaustion: the request's routing rules (an
  // `only` pin or an `ignore` list) left no eligible host — "All providers have
  // been ignored" (probed: observed from an `ignore` list covering every `only`
  // host) or "No allowed providers are available" (which routing shape produces
  // this wording is not verified beyond that one probe), both wrapped in a 404.
  // Consumed by detectSpecialCases ahead of status extraction so the 404 does
  // not map to MODEL_NOT_FOUND; the detectCategoryFromMessage `case
  // 'ROUTING_EXHAUSTED'` arm's deciding-path behavior is unverified and it
  // exists so the key-to-category switch stays exhaustive.
  ROUTING_EXHAUSTED: [/no allowed providers are available/i, /all providers have been ignored/i],
  // Timeout
  TIMEOUT: [/timeout/i, /timed.*out/i, /deadline.*exceeded/i],
  // Server errors
  SERVER_ERROR: [/internal.*server/i, /bad.*gateway/i, /service.*unavailable/i, /server.*error/i],
  // SDK parsing errors - LangChain fails to parse malformed API responses
  // Common with free-tier models that may return unexpected response formats
  SDK_PARSING: [
    /Cannot read properties of undefined/i,
    /Cannot read property.*of undefined/i,
    /is not a function/i,
    /unexpected end of JSON/i,
  ],
};

/**
 * Type guard to check if value is a non-null object
 * Provides proper type narrowing instead of unsafe type assertions
 */
function isErrorObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Extract HTTP status code from various error object structures
 * LangChain errors may have status in different places
 */
function extractStatusCode(error: unknown): number | undefined {
  if (!isErrorObject(error)) {
    return undefined;
  }

  // Direct status property
  if (typeof error.status === 'number') {
    return error.status;
  }

  // Response object with status
  // eslint-disable-next-line sonarjs/no-collapsible-if -- Null guard before property access; collapsing reduces readability
  if (isErrorObject(error.response)) {
    if (typeof error.response.status === 'number') {
      return error.response.status;
    }
  }

  // Status in cause
  // eslint-disable-next-line sonarjs/no-collapsible-if -- Null guard before property access; collapsing reduces readability
  if (isErrorObject(error.cause)) {
    if (typeof error.cause.status === 'number') {
      return error.cause.status;
    }
  }

  // Parse status from error message (e.g., "Request failed with status code 429")
  // Cap message length to prevent ReDoS on very long error messages
  if (error instanceof Error) {
    const messageToSearch = error.message.substring(0, MAX_ERROR_MESSAGE_LENGTH);
    // ReDoS defense: bounded `\s` quantifiers prevent adjacent-group backtracking; real status messages have ≤2 spaces.
    const statusPattern = /status(?:\s{1,8}code)?\s{0,8}[=:]?\s{0,8}(\d{3})/i;
    const statusMatch = statusPattern.exec(messageToSearch);
    if (statusMatch !== null) {
      return parseInt(statusMatch[1], 10);
    }
  }

  return undefined;
}

/**
 * Extract OpenRouter request ID from error headers for support
 */
function extractRequestId(error: unknown): string | undefined {
  if (!isErrorObject(error)) {
    return undefined;
  }

  // Check headers in response
  if (isErrorObject(error.response) && isErrorObject(error.response.headers)) {
    const headers = error.response.headers;
    // OpenRouter uses x-request-id header
    const requestId = headers['x-request-id'] ?? headers['X-Request-Id'];
    if (typeof requestId === 'string') {
      return requestId;
    }
  }

  return undefined;
}

/**
 * Pull a header value out of a header bag using a case-insensitive lookup.
 * OpenRouter (and the OpenAI SDK that wraps it) inconsistently lowercases
 * header keys depending on the response path; treat both forms as equivalent.
 */
function lookupHeaderCaseInsensitive(
  headers: Record<string, unknown>,
  name: string
): string | undefined {
  const lowerName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName && typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

/**
 * Extract `X-RateLimit-Reset` (Unix milliseconds) from a 429 error.
 *
 * The OpenAI SDK nests headers in two known shapes:
 * - `error.response.headers` — when the SDK populated the response object
 * - `error.error.metadata.headers` — when OpenRouter forwarded the upstream
 *   provider's headers via its standard error envelope (most common path)
 *
 * Returns undefined when no reset header is present (e.g., per-minute rate
 * limits without daily-quota framing) or when the value isn't parseable.
 */
function extractRateLimitResetMs(error: unknown): number | undefined {
  if (!isErrorObject(error)) {
    return undefined;
  }

  let resetRaw: string | undefined;

  // Path precedence: SDK-populated `response.headers` is checked before the
  // OpenRouter envelope, so a value present in both is read from Path 1. The
  // envelope (Path 2) is the more common production path for OpenRouter 429s,
  // but Path 1 winning when both are populated is intentional — the SDK shape
  // is the canonical one when the SDK has parsed the response, and we should
  // prefer what the SDK saw to what OpenRouter forwarded.

  // Path 1: error.response.headers (SDK-populated response object)
  if (isErrorObject(error.response) && isErrorObject(error.response.headers)) {
    resetRaw = lookupHeaderCaseInsensitive(error.response.headers, 'X-RateLimit-Reset');
  }

  // Path 2: error.error.metadata.headers (OpenRouter envelope — most common production path)
  if (
    resetRaw === undefined &&
    isErrorObject(error.error) &&
    isErrorObject(error.error.metadata) &&
    isErrorObject(error.error.metadata.headers)
  ) {
    resetRaw = lookupHeaderCaseInsensitive(error.error.metadata.headers, 'X-RateLimit-Reset');
  }

  if (resetRaw === undefined) {
    return undefined;
  }

  const parsed = parseInt(resetRaw, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return undefined;
  }

  // Normalize to milliseconds. The HTTP convention for `X-RateLimit-Reset` is
  // **seconds** (10-digit Unix epoch, e.g., `1745961600`), but OpenRouter's
  // `:free` daily-quota responses ship **milliseconds** (13-digit, e.g.,
  // `1777507200000`). Detect by magnitude: anything below ~1e11 is too small
  // to be a year-2026+ ms timestamp, so treat as seconds and multiply.
  // Threshold of 1e11 = year 5138 if interpreted as seconds, year 1973 if
  // interpreted as ms — well clear of any plausible production timestamp.
  const SECONDS_TO_MS_THRESHOLD = 1e11;
  return parsed < SECONDS_TO_MS_THRESHOLD ? parsed * 1000 : parsed;
}

/**
 * Read the upstream provider's raw error body that OpenRouter forwards in its
 * error envelope (`error.error.metadata.raw`), capped to
 * MAX_ERROR_MESSAGE_LENGTH for the same ReDoS reason as message scans.
 * Returns undefined when the envelope or a string `raw` is absent.
 */
function readUpstreamRawError(error: unknown): string | undefined {
  if (
    isErrorObject(error) &&
    isErrorObject(error.error) &&
    isErrorObject(error.error.metadata) &&
    typeof error.error.metadata.raw === 'string'
  ) {
    return error.error.metadata.raw.substring(0, MAX_ERROR_MESSAGE_LENGTH);
  }
  return undefined;
}

/**
 * Detect error category from error message using pattern matching
 */
function detectCategoryFromMessage(message: string): ApiErrorCategory | null {
  for (const [category, patterns] of Object.entries(ERROR_PATTERNS)) {
    for (const pattern of patterns) {
      if (pattern.test(message)) {
        // Map pattern key to ApiErrorCategory
        switch (category) {
          case 'FREE_TIER_QUOTA':
            return ApiErrorCategory.FREE_TIER_QUOTA;
          case 'QUOTA_EXCEEDED':
            return ApiErrorCategory.QUOTA_EXCEEDED;
          case 'RATE_LIMIT':
            return ApiErrorCategory.RATE_LIMIT;
          case 'AUTHENTICATION':
            return ApiErrorCategory.AUTHENTICATION;
          case 'PROVIDER_CONTENT_REFUSED':
            return ApiErrorCategory.PROVIDER_CONTENT_REFUSED;
          case 'CONTENT_POLICY':
            return ApiErrorCategory.CONTENT_POLICY;
          case 'CONTEXT_WINDOW':
            return ApiErrorCategory.BAD_REQUEST;
          case 'MODEL_NOT_FOUND':
            return ApiErrorCategory.MODEL_NOT_FOUND;
          case 'ROUTING_EXHAUSTED':
            return ApiErrorCategory.ROUTING_EXHAUSTED;
          case 'TIMEOUT':
            return ApiErrorCategory.TIMEOUT;
          case 'SERVER_ERROR':
            return ApiErrorCategory.SERVER_ERROR;
          case 'SDK_PARSING':
            // SDK parsing errors are usually transient - model returned malformed response
            return ApiErrorCategory.SERVER_ERROR;
        }
      }
    }
  }
  return null;
}

/**
 * Extract the affordable token count from an OpenRouter 402 error message
 * (e.g., `"You requested up to 65536 tokens, but can only afford 937"`).
 *
 * Anchors on OpenRouter's canonical top-level phrase
 * (`requested up to <M> tokens, but can only afford <N>`) first so nested
 * upstream provider snippets cannot shadow OpenRouter's top-level count, and
 * falls back to bare `can only afford <N>` when the canonical prefix is absent.
 * Returns `null` when absent or not a safe non-negative integer.
 */
export function extractAffordableTokens(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error);
  const match =
    /requested up to\s+\d[\d,]*\s+tokens,?\s*but can only afford\s+(\d[\d,]*)/i.exec(message) ??
    /can only afford\s+(\d[\d,]*)/i.exec(message);
  if (match === null) {
    return null;
  }
  const parsed = Number(match[1].replace(/,/g, ''));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Detect whether a 402 error represents **account-level credit exhaustion**
 * (zero credits, or remaining balance below `AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS`)
 * versus **request-level affordability** (affordable budget >= minimal reply
 * floor, where a single reduced `max_tokens` retry can still succeed).
 *
 * - **Account-level**: user must top up at the provider. Cacheable as
 *   `CREDIT_EXHAUSTION` (`low-credit` → free tier demotion). Matches when
 *   `extractAffordableTokens` returns `< AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS`
 *   (even when the message omits `"insufficient"`), or on `"never purchased
 *   credits"` / `"insufficient...credits"` without a request-level qualifier.
 *   Treating `affordable < AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS` as
 *   account-level is a deliberate request-dependent heuristic — OpenRouter's
 *   reported `N` depends on input size and model price — bounded by
 *   `CreditExhaustionCache`'s 10-minute TTL and cleared on `/settings apikey set`
 *   (see `doc-29`).
 * - **Request-level**: `extractAffordableTokens` returns
 *   `>= AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS`, or the message carries
 *   request-level phrasing without a parseable token count.
 *   Stays `QUOTA_EXCEEDED` so `modelInvocation` can attempt one capped retry.
 *
 * Used by `parseApiError` to override the default 402 → QUOTA_EXCEEDED routing
 * with `CREDIT_EXHAUSTION` when the account-level signature matches.
 */
export function isAccountCreditExhaustion(error: unknown): boolean {
  const affordable = extractAffordableTokens(error);
  if (affordable !== null) {
    return affordable < AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS;
  }

  const message = error instanceof Error ? error.message : String(error);
  if (/can only afford/i.test(message) || /requested up to.*tokens/i.test(message)) {
    return false;
  }

  return /never purchased credits/i.test(message) || /insufficient.*credits/i.test(message);
}

/**
 * Detect classifier special cases that must run before HTTP status extraction.
 *
 * AbortError: thrown by the OpenAI SDK when LangChain's internal `timeout`
 * option fires. Has no HTTP status, and "Request was aborted" doesn't match
 * the generic TIMEOUT regex patterns, so it would otherwise fall through to
 * UNKNOWN (shouldRetry=true) and amplify into retry storms at the caller's
 * maxAttempts × timeout budget.
 *
 * Media-URL 404: OpenRouter/vision APIs wrap a media-fetch 404 inside a 400
 * response body; must classify as MEDIA_NOT_FOUND before the wrapping 400
 * reads as retryable BAD_REQUEST.
 *
 * Provider content refusal: a provider's INPUT filter (e.g. Alibaba's
 * `data_inspection_failed`) also arrives wrapped in a 400; must classify as
 * PROVIDER_CONTENT_REFUSED for the same reason. The refusal patterns are read
 * from the message AND from the OpenRouter upstream body
 * (`error.error.metadata.raw`), where the SDK-shaped error carries the code
 * while its message says only "400 Provider returned error". Only this group
 * is scanned in the upstream body, so an ordinary validation 400 there stays
 * BAD_REQUEST.
 *
 * Unpublished model id: OpenRouter's "not a valid model" wording for a model
 * that exists upstream but isn't yet published on OpenRouter also arrives
 * wrapped in a 400; must classify as MODEL_NOT_FOUND before the wrapping 400
 * reads as retryable BAD_REQUEST and dead-ends the quota-fallback retarget.
 *
 * OpenRouter harness-only 403: OpenRouter's "only available on agentic
 * harnesses" wording for a model restricted to listed agent apps arrives as a
 * 403; must classify as MODEL_NOT_FOUND before status mapping reads the 403 as
 * CONTENT_POLICY.
 *
 * OpenRouter routing exhaustion: when the request's provider routing rules
 * leave no eligible host, OpenRouter answers 404 with either "All providers
 * have been ignored" or "No allowed providers are available"; status mapping
 * would read the 404 as the permanent MODEL_NOT_FOUND. The miss is USUALLY
 * host availability under the routing rules (an outage drains the eligible
 * set), so it must classify as the transient ROUTING_EXHAUSTED instead — a
 * permanent classification would let the vision chain long-cache it and the
 * quota fallback give up on a model that usually recovers once an eligible
 * host returns (usually transient — see ApiErrorCategory.ROUTING_EXHAUSTED
 * for when it is not).
 *
 * z.ai model-not-found (code 1214): z.ai's own "the configured model id
 * doesn't exist" error also arrives wrapped in a 400; must classify as
 * MODEL_NOT_FOUND for the same reason as the unpublished-model-id case above.
 *
 * z.ai content-safety refusal: z.ai's content-safety refusal wording also
 * arrives wrapped in a 400; must classify as PROVIDER_CONTENT_REFUSED for the
 * same reason as the Alibaba input-filter case above.
 */
function detectSpecialCases(error: unknown): ApiErrorCategory | null {
  // AbortError is always an Error subclass at the runtime level. If a future
  // LangChain version ever wraps the abort in a plain object, this check falls
  // through to UNKNOWN — acceptable safety behavior, but update this guard.
  if (!(error instanceof Error)) {
    return null;
  }

  // Cap the scanned message length to match `extractStatusCode`'s ReDoS
  // prevention convention. The bounded quantifiers below make catastrophic
  // backtracking essentially impossible on their own, but keeping this
  // function consistent with the rest of the file prevents a future pattern
  // addition (e.g., one with unbounded `.*`) from accidentally regressing
  // that safety.
  const messageToSearch = error.message.substring(0, MAX_ERROR_MESSAGE_LENGTH);
  if (error.name === 'AbortError' || /request was aborted/i.test(messageToSearch)) {
    return ApiErrorCategory.TIMEOUT;
  }
  // OpenRouter/vision API wrap media-fetch 404s inside a 400 response body.
  // Must catch before status extraction so the wrapping 400 doesn't classify
  // this as retryable BAD_REQUEST.
  //
  // Observed prod variants (verified from Railway logs):
  //   "400 Received 404 when fetching URL"                        ← minimal
  //   "400 Received 404 status code when fetching URL"            ← OpenRouter variant
  //   "400 Received 404 status code when fetching image from URL" ← Google AI Studio variant
  //   "400 Received 404 when fetching image from URL"             ← plausible variant
  //
  // The regex allows up to ~40 chars between "received 404" and "fetching",
  // and up to ~30 chars between "fetching" and "url", using non-greedy
  // matching to restrict to a single error-message span. This covers every
  // observed variant without matching loosely-related content across
  // different parts of a longer error message.
  //
  // Bound calibration: the widest observed gap between "received 404" and
  // "fetching" in the four documented prod variants is `" status code when "`
  // (~18 chars). The `{0,40}` bound gives ~2.2× headroom, and `{0,30}`
  // between "fetching" and "url" covers `" image from "` (~12 chars) with
  // ~2.5× headroom. If a future provider variant has wider filler text,
  // tighten the bounds only after confirming the new max-gap; loosening
  // beyond ~50 chars starts to risk false matches on compound error
  // messages that mention both 404s and URLs in unrelated clauses.
  if (/received 404.{0,40}?fetching.{0,30}?url/i.test(messageToSearch)) {
    return ApiErrorCategory.MEDIA_NOT_FOUND;
  }
  // A provider input-filter refusal arrives wrapped in a 400 ("400 Provider
  // returned error" carrying `data_inspection_failed`). Like the media-404
  // case above it must be caught BEFORE status extraction, or the wrapping
  // 400 classifies as retryable BAD_REQUEST and the caller re-attempts the
  // same provider that just refused. Reads the shared ERROR_PATTERNS group
  // so the pattern list keeps a single home.
  if (ERROR_PATTERNS.PROVIDER_CONTENT_REFUSED.some(pattern => pattern.test(messageToSearch))) {
    return ApiErrorCategory.PROVIDER_CONTENT_REFUSED;
  }
  // The SDK-shaped error carries the code only in the upstream body; scan
  // it for this group alone so other upstream wording keeps status routing.
  const upstreamRaw = readUpstreamRawError(error);
  if (
    upstreamRaw !== undefined &&
    ERROR_PATTERNS.PROVIDER_CONTENT_REFUSED.some(pattern => pattern.test(upstreamRaw))
  ) {
    return ApiErrorCategory.PROVIDER_CONTENT_REFUSED;
  }
  // An unpublished-model id arrives wrapped in a 400, exactly like the
  // media-404 and provider-refusal cases above, so it must be caught BEFORE
  // status extraction — a 400 otherwise classifies as BAD_REQUEST, which the
  // quota-fallback retarget gate treats as non-retargetable and dead-ends.
  // Deliberately narrower than the full MODEL_NOT_FOUND group: only this
  // specimen-grounded phrase is hoisted, so the broader `invalid.*model` /
  // `model.*not.*found` patterns keep their existing post-status precedence
  // and no unrelated error is re-routed. A 404 already maps to
  // MODEL_NOT_FOUND via status, so this changes only the 400-wrapped shape.
  if (INVALID_MODEL_ID_PATTERN.test(messageToSearch)) {
    return ApiErrorCategory.MODEL_NOT_FOUND;
  }
  // z.ai's own model-not-found error (code 1214) arrives wrapped in a 400,
  // exactly like the three cases above. Requires BOTH the code token and the
  // message shape — either alone is not distinctive enough (see the
  // pattern doc comments above for why each half exists).
  if (
    ZAI_MODEL_NOT_FOUND_CODE_PATTERN.test(messageToSearch) &&
    ZAI_MODEL_NOT_FOUND_MESSAGE_PATTERN.test(messageToSearch)
  ) {
    return ApiErrorCategory.MODEL_NOT_FOUND;
  }
  // OpenRouter's harness-only access gate arrives as a 403; catch it before
  // status extraction maps 403 to CONTENT_POLICY.
  if (OPENROUTER_HARNESS_ONLY_PATTERN.test(messageToSearch)) {
    return ApiErrorCategory.MODEL_NOT_FOUND;
  }
  // OpenRouter routing exhaustion arrives as a 404; catch it before status
  // extraction maps 404 to MODEL_NOT_FOUND. The hoist exists because the two
  // routing wordings share no wording with a genuine catalog miss — the model
  // id is valid and listed, but no host matching the request's routing rules
  // is currently eligible — and a permanent MODEL_NOT_FOUND would be cached
  // long-cooldown by the vision negative cache and abandoned by the quota
  // fallback, even though the same id usually succeeds once an eligible host
  // returns (usually transient — see ApiErrorCategory.ROUTING_EXHAUSTED for
  // when it is not).
  if (ERROR_PATTERNS.ROUTING_EXHAUSTED.some(pattern => pattern.test(messageToSearch))) {
    return ApiErrorCategory.ROUTING_EXHAUSTED;
  }

  return null;
}

/**
 * Check if error is a network error based on error code
 */
function isNetworkError(error: unknown): boolean {
  if (!isErrorObject(error)) {
    return false;
  }

  const code = error.code;

  if (typeof code === 'string') {
    return Object.values(TransientErrorCode).includes(code as TransientErrorCode);
  }

  return false;
}

/**
 * Check if error indicates an empty or censored response
 */
function detectContentError(error: unknown): ApiErrorCategory | null {
  if (!(error instanceof Error)) {
    return null;
  }

  const message = error.message.toLowerCase();

  if (
    message.includes(ERROR_MESSAGES.EMPTY_RESPONSE.toLowerCase()) ||
    message.includes(ERROR_MESSAGES.EMPTY_RESPONSE_INDICATOR)
  ) {
    return ApiErrorCategory.EMPTY_RESPONSE;
  }

  if (message.includes('censored') || message.includes(ERROR_MESSAGES.CENSORED_RESPONSE_TEXT)) {
    return ApiErrorCategory.CENSORED;
  }

  return null;
}

/**
 * Resolve category + type from error, running detection layers in priority order:
 * 1. Special cases (see `detectSpecialCases`) — must win over HTTP status
 * 2. HTTP status classification (most reliable when no special case)
 * 3. Message pattern matching (fallback for errors without status)
 * 4. Content-specific detection (empty/censored response text)
 * 5. Network error codes (ECONNRESET, etc.)
 */
function resolveCategoryAndType(
  error: unknown,
  statusCode: number | undefined,
  errorMessage: string
): { category: ApiErrorCategory; type: ApiErrorType } {
  const specialCase = detectSpecialCases(error);
  if (specialCase !== null) {
    return {
      category: specialCase,
      type: isPermanentError(specialCase) ? ApiErrorType.PERMANENT : ApiErrorType.TRANSIENT,
    };
  }

  if (statusCode !== undefined) {
    const classification = classifyHttpStatus(statusCode);
    if (classification.category !== ApiErrorCategory.UNKNOWN) {
      return classification;
    }
  }

  const messageCategory = detectCategoryFromMessage(errorMessage);
  if (messageCategory !== null) {
    return {
      category: messageCategory,
      type: isPermanentError(messageCategory) ? ApiErrorType.PERMANENT : ApiErrorType.TRANSIENT,
    };
  }

  const contentCategory = detectContentError(error);
  if (contentCategory !== null) {
    return { category: contentCategory, type: ApiErrorType.TRANSIENT };
  }

  if (isNetworkError(error)) {
    return { category: ApiErrorCategory.NETWORK, type: ApiErrorType.TRANSIENT };
  }

  return { category: ApiErrorCategory.UNKNOWN, type: ApiErrorType.UNKNOWN };
}

/**
 * Parse an error from LangChain/OpenRouter and extract structured info
 *
 * @param error - The error to parse
 * @returns Structured error info for retry logic and user messaging
 *
 * @example
 * try {
 *   await invokeModelGuarded(model, messages);
 * } catch (error) {
 *   const errorInfo = parseApiError(error);
 *   if (!errorInfo.shouldRetry) {
 *     // Fast-fail, don't retry
 *   }
 *   // errorInfo.category/referenceId drive the rendered error (precedence in
 *   // bot-client's buildErrorContent); userMessage is a schema-contract field
 *   // Use errorInfo.referenceId for support
 * }
 */
export function parseApiError(error: unknown): ApiErrorInfo {
  const referenceId = generateErrorReferenceId();
  const statusCode = extractStatusCode(error);
  const requestId = extractRequestId(error);
  const errorMessage = error instanceof Error ? error.message : String(error);

  const resolved = resolveCategoryAndType(error, statusCode, errorMessage);
  // Sub-classify 402s: account-level credit exhaustion (including "can only
  // afford N" with N < AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS) routes to
  // CREDIT_EXHAUSTION so `LLMInvoker` caches low-credit demotion and Turn 1
  // rescues onto the free default. Request-level 402s with
  // N >= AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS stay QUOTA_EXCEEDED so
  // `modelInvocation` can attempt one affordable-budget retry.
  const category =
    statusCode === 402 &&
    resolved.category === ApiErrorCategory.QUOTA_EXCEEDED &&
    isAccountCreditExhaustion(error)
      ? ApiErrorCategory.CREDIT_EXHAUSTION
      : resolved.category;
  const { type } = resolved;

  // Determine if we should retry
  const shouldRetry = type !== ApiErrorType.PERMANENT;

  // Get user-friendly message
  const userMessage = USER_ERROR_MESSAGES[category];

  // Reset header is only meaningful for rate-limit responses; populating it
  // for other categories would invite consumers to wait for irrelevant
  // timestamps that may have been carried over from upstream noise.
  //
  // **Intentionally excludes QUOTA_EXCEEDED.** OpenRouter routes
  // `daily.*limit/i` and `free tier.*limit/i` patterns to QUOTA_EXCEEDED
  // (classified PERMANENT). A "reset window" timestamp implies a
  // time-bounded transient block; QUOTA_EXCEEDED is a hard limit that
  // doesn't correspond to a wait-and-retry semantics. If OpenRouter ever
  // rephrases the daily-quota response in a way that makes it land in
  // QUOTA_EXCEEDED, the rate-limit cache would correctly NOT cache it —
  // the error is a permanent state for that key+window, not a transient
  // retry opportunity. The test in apiErrorParser.test.ts locks this in.
  const rateLimitResetMs =
    category === ApiErrorCategory.RATE_LIMIT ? extractRateLimitResetMs(error) : undefined;

  return {
    type,
    category,
    statusCode,
    userMessage,
    technicalMessage: errorMessage,
    referenceId,
    shouldRetry,
    requestId,
    rateLimitResetMs,
  };
}

/**
 * Custom error class that carries structured API error info
 */
export class ApiError extends Error {
  public readonly info: ApiErrorInfo;

  constructor(message: string, info: ApiErrorInfo) {
    super(message);
    this.name = 'ApiError';
    this.info = info;
  }
}

/**
 * Resolve the authoritative `ApiErrorInfo` for an error, honoring an
 * `ApiError` instance's `.info` verbatim rather than re-parsing.
 *
 * **Honor explicit `ApiError.info` overrides**: when the error is an
 * `ApiError` instance, its `.info` field is the authoritative answer — the
 * constructor encoded a deliberate decision (e.g., a cache short-circuit's
 * stable sentinel `referenceId`, a forced `category`, or a `shouldRetry`
 * override on what would otherwise classify as transient). Re-parsing via
 * `parseApiError` for an `ApiError` instance would discard that decision and
 * re-derive category/`referenceId`/`shouldRetry` from the message text —
 * which, for synthetic errors with rate-limit- or credit-exhaustion-shaped
 * messages, would silently drop the sentinel and could falsely re-enable
 * retries the override exists to prevent.
 *
 * Returns a shallow copy so callers that fold extra text into
 * `technicalMessage` (e.g. `withFallbackFailure`) never mutate the
 * originating error's `info`.
 */
export function resolveApiErrorInfo(error: unknown): ApiErrorInfo {
  if (error instanceof ApiError) {
    return { ...error.info };
  }
  return parseApiError(error);
}

/**
 * Check if an error should be retried based on its classification
 * Convenience function for retry logic.
 *
 * See `resolveApiErrorInfo` for why an `ApiError` instance's `.info` is
 * honored verbatim instead of re-parsed.
 */
export function shouldRetryError(error: unknown): boolean {
  return resolveApiErrorInfo(error).shouldRetry;
}

/**
 * Build the log context from an ALREADY-RESOLVED `ApiErrorInfo`.
 *
 * Exists so a caller that has already resolved the info can log it without a
 * second classification. A second `resolveApiErrorInfo` call on a plain
 * `Error` re-enters `parseApiError`, which mints a fresh `referenceId` — so
 * the id in the log would not match the id the caller shows the user.
 */
export function errorLogContextFromInfo(info: ApiErrorInfo): Record<string, unknown> {
  return {
    errorCategory: info.category,
    errorType: info.type,
    statusCode: info.statusCode,
    shouldRetry: info.shouldRetry,
    referenceId: info.referenceId,
    // Explicit naming to distinguish from internal job requestId
    openRouterRequestId: info.requestId,
    // Truncate technical message for logs (prevents log flooding)
    technicalMessage: info.technicalMessage?.substring(0, MAX_ERROR_MESSAGE_LENGTH),
  };
}

/**
 * Get logging context for an error (safe for production logs)
 */
export function getErrorLogContext(error: unknown): Record<string, unknown> {
  return errorLogContextFromInfo(resolveApiErrorInfo(error));
}
