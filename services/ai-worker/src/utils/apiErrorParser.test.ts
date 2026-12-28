/**
 * API Error Parser Tests
 *
 * Tests for parsing LangChain/OpenRouter errors into structured info.
 */

import { describe, it, expect } from 'vitest';
import {
  parseApiError,
  ApiError,
  resolveApiErrorInfo,
  shouldRetryError,
  getErrorLogContext,
  errorLogContextFromInfo,
  extractAffordableTokens,
  isAccountCreditExhaustion,
} from './apiErrorParser.js';
import {
  ApiErrorType,
  ApiErrorCategory,
  ERROR_MESSAGES,
  MAX_ERROR_MESSAGE_LENGTH,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { FREE_TIER_QUOTA_ERROR_MESSAGE } from '../services/FreeTierRequestQuota.js';
import { UNROUTED_BODY_ERROR } from '../services/modelFactory/OpenRouterFetch.js';
import { classifyQuotaFailure } from '../services/quotaFallback.js';

describe('parseApiError', () => {
  describe('free-tier fair-share sentinel', () => {
    it('classifies the exact message the quota throws as FREE_TIER_QUOTA (non-retryable, BYOK CTA)', () => {
      // Locks the sentinel ↔ /free-tier fair-share/i pattern ↔ user-message chain:
      // if the thrown constant drifts out of the pattern, this fails.
      const info = parseApiError(new Error(FREE_TIER_QUOTA_ERROR_MESSAGE));
      expect(info.category).toBe(ApiErrorCategory.FREE_TIER_QUOTA);
      expect(info.shouldRetry).toBe(false); // window hasn't rolled — retrying won't help
      expect(info.userMessage).toBe(USER_ERROR_MESSAGES[ApiErrorCategory.FREE_TIER_QUOTA]);
      expect(info.userMessage).toContain('/settings apikey set');
    });

    it('does NOT collide with the broad QUOTA_EXCEEDED patterns', () => {
      // The sentinel deliberately avoids "limit"/"daily"/"exceeded" wording.
      expect(parseApiError(new Error(FREE_TIER_QUOTA_ERROR_MESSAGE)).category).not.toBe(
        ApiErrorCategory.QUOTA_EXCEEDED
      );
    });
  });
  describe('HTTP status code extraction', () => {
    it('should extract status from error.status', () => {
      const error = { status: 429, message: 'Rate limited' };
      const result = parseApiError(error);
      expect(result.statusCode).toBe(429);
      expect(result.category).toBe(ApiErrorCategory.RATE_LIMIT);
    });

    it('should extract status from error.response.status', () => {
      const error = { response: { status: 401 }, message: 'Unauthorized' };
      const result = parseApiError(error);
      expect(result.statusCode).toBe(401);
      expect(result.category).toBe(ApiErrorCategory.AUTHENTICATION);
    });

    it('should extract status from error.cause.status', () => {
      const error = { cause: { status: 402 }, message: 'Payment required' };
      const result = parseApiError(error);
      expect(result.statusCode).toBe(402);
      expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
    });

    it('should parse status from error message', () => {
      const error = new Error('Request failed with status code 429');
      const result = parseApiError(error);
      expect(result.statusCode).toBe(429);
      expect(result.category).toBe(ApiErrorCategory.RATE_LIMIT);
    });

    it('should parse status with different message formats', () => {
      const error1 = new Error('status: 500');
      expect(parseApiError(error1).statusCode).toBe(500);

      const error2 = new Error('status=403');
      expect(parseApiError(error2).statusCode).toBe(403);
    });

    // PR #864 bounded-quantifier regression guards. `statusPattern` uses
    // `\s{0,8}` / `\s{1,8}` after the ReDoS fix. If bounds were narrowed to
    // `\s{1,2}`, multi-space variants would stop matching.
    it('parses status with multi-space variants (bounded-quantifier regression)', () => {
      // Up to ~8 spaces between tokens — upper bound of \s{1,8}
      expect(parseApiError(new Error('status    code    429')).statusCode).toBe(429);
      expect(parseApiError(new Error('status        code        429')).statusCode).toBe(429);
    });

    it('parses status with tab/newline whitespace variants', () => {
      expect(parseApiError(new Error('status\tcode\t500')).statusCode).toBe(500);
    });

    it('does NOT fire on unbounded whitespace gaps (sanity — way past ceiling)', () => {
      // More than 8 spaces: pattern should not match, returning undefined status.
      // This isn't a strict requirement but confirms the cap works as a ceiling.
      const tooMany = 'status' + ' '.repeat(20) + 'code' + ' '.repeat(20) + '429';
      expect(parseApiError(new Error(tooMany)).statusCode).toBeUndefined();
    });
  });

  describe('error classification', () => {
    it('should classify 401 as permanent authentication error', () => {
      const error = { status: 401 };
      const result = parseApiError(error);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.category).toBe(ApiErrorCategory.AUTHENTICATION);
      expect(result.shouldRetry).toBe(false);
    });

    it('should classify 402 as permanent quota error', () => {
      const error = { status: 402 };
      const result = parseApiError(error);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
      expect(result.shouldRetry).toBe(false);
    });

    it('should classify 403 as permanent content policy error', () => {
      const error = { status: 403 };
      const result = parseApiError(error);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.category).toBe(ApiErrorCategory.CONTENT_POLICY);
      expect(result.shouldRetry).toBe(false);
    });

    it('should classify 429 as transient rate limit error', () => {
      const error = { status: 429 };
      const result = parseApiError(error);
      expect(result.type).toBe(ApiErrorType.TRANSIENT);
      expect(result.category).toBe(ApiErrorCategory.RATE_LIMIT);
      expect(result.shouldRetry).toBe(true);
    });

    it('should classify 500 as transient server error', () => {
      const error = { status: 500 };
      const result = parseApiError(error);
      expect(result.type).toBe(ApiErrorType.TRANSIENT);
      expect(result.category).toBe(ApiErrorCategory.SERVER_ERROR);
      expect(result.shouldRetry).toBe(true);
    });
  });

  describe('message pattern detection', () => {
    it('should detect quota exceeded from message', () => {
      const error = new Error('Error: You have exceeded your quota');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
      expect(result.shouldRetry).toBe(false);
    });

    it('should detect daily limit from message', () => {
      const error = new Error('50 requests per day limit reached');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
      expect(result.shouldRetry).toBe(false);
    });

    it('should detect rate limit from message', () => {
      const error = new Error('Too many requests, slow down');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.RATE_LIMIT);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect authentication error from message', () => {
      const error = new Error('Invalid API key provided');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.AUTHENTICATION);
      expect(result.shouldRetry).toBe(false);
    });

    it('should detect content policy from message', () => {
      const error = new Error('Content policy violation detected');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.CONTENT_POLICY);
      expect(result.shouldRetry).toBe(false);
    });

    it('should detect context window from message', () => {
      const error = new Error('Context length exceeded maximum');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
      // 400 errors are now retryable (some AI APIs return 400 for transient issues)
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect model not found from message', () => {
      const error = new Error('Model not found: some-model');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
      expect(result.shouldRetry).toBe(false);
    });

    it('should detect timeout from message', () => {
      const error = new Error('Request timed out');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.TIMEOUT);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect server error from message', () => {
      const error = new Error('Internal server error occurred');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.SERVER_ERROR);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect SDK parsing error (Cannot read properties of undefined)', () => {
      const error = new Error("Cannot read properties of undefined (reading 'message')");
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.SERVER_ERROR);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect SDK parsing error (unexpected end of JSON)', () => {
      const error = new Error('Unexpected end of JSON input');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.SERVER_ERROR);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect SDK parsing error (is not a function)', () => {
      const error = new Error('response.json is not a function');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.SERVER_ERROR);
      expect(result.shouldRetry).toBe(true);
    });
  });

  describe('content error detection', () => {
    it('should detect empty response error', () => {
      const error = new Error(ERROR_MESSAGES.EMPTY_RESPONSE);
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.EMPTY_RESPONSE);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect censored response error', () => {
      const error = new Error(ERROR_MESSAGES.CENSORED_RESPONSE);
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.CENSORED);
      expect(result.shouldRetry).toBe(true);
    });
  });

  describe('special-case detection (pre-status)', () => {
    it('should classify AbortError by name as TIMEOUT', () => {
      const error = new Error('Request was aborted');
      error.name = 'AbortError';
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.TIMEOUT);
      expect(result.type).toBe(ApiErrorType.TRANSIENT);
      expect(result.shouldRetry).toBe(true);
    });

    it('should classify error with "Request was aborted" message as TIMEOUT', () => {
      const error = new Error('Request was aborted due to timeout');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.TIMEOUT);
      expect(result.shouldRetry).toBe(true);
    });

    it('should classify AbortError even when wrapped with a status code', () => {
      // Some LangChain wrappers attach a fake status to abort errors — special-case
      // must still win over status-based classification.
      const error = Object.assign(new Error('Request was aborted'), {
        name: 'AbortError',
        status: 500,
      });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.TIMEOUT);
    });

    it('should classify "Received 404 when fetching URL" as permanent MEDIA_NOT_FOUND', () => {
      // OpenRouter/vision APIs wrap media-fetch 404s inside a 400 response.
      // Without the special case, the wrapping 400 would make this retryable BAD_REQUEST.
      const error = new Error('400 Received 404 when fetching URL https://cdn.discord.com/foo.png');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MEDIA_NOT_FOUND);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.shouldRetry).toBe(false);
    });

    it('should classify MEDIA_NOT_FOUND even when error object carries status 400', () => {
      const error = Object.assign(new Error('Received 404 when fetching URL'), { status: 400 });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MEDIA_NOT_FOUND);
      expect(result.shouldRetry).toBe(false);
    });

    it('should classify the actual prod OpenRouter variant "400 Received 404 status code when fetching image from URL"', () => {
      // Verified prod log sample (Railway 2026-04-14). Google AI Studio via
      // OpenRouter wraps media-fetch 404s with extra phrasing ("status code",
      // "image from") that the original minimal regex failed to match —
      // this test locks in the fix for that prod miss.
      const error = new Error(
        '400 Received 404 status code when fetching image from URL: https://i.redd.it/ks0yn4k5ed6f1.jpeg'
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MEDIA_NOT_FOUND);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.shouldRetry).toBe(false);
    });

    it('should classify OpenRouter variant with "status code" but without "image from"', () => {
      const error = new Error(
        '400 Received 404 status code when fetching URL: https://cdn.discordapp.com/attachments/123/456/image.png'
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MEDIA_NOT_FOUND);
      expect(result.shouldRetry).toBe(false);
    });

    it('should classify variant with "image from" but without "status code"', () => {
      const error = new Error(
        'Received 404 when fetching image from URL https://example.com/photo.jpg'
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MEDIA_NOT_FOUND);
      expect(result.shouldRetry).toBe(false);
    });

    it('should NOT match loosely-related "404" and "fetching URL" across distant parts of a message', () => {
      // Defensive: the regex limits distance between anchors to prevent
      // false positives on longer messages that mention both "404" and
      // "fetching URL" in unrelated contexts. The bounded .{0,40}? / .{0,30}?
      // quantifiers restrict matching to a single error-message span.
      const error = new Error(
        'Received 404 from upstream validation service. Separately, a retry fetching the secondary URL succeeded eventually after many attempts and some other long explanation.'
      );
      const result = parseApiError(error);
      // Two assertions for defense in depth:
      // - `category !== MEDIA_NOT_FOUND`: confirms the regex guard didn't
      //   false-match the distant-anchor wording.
      // - `shouldRetry === true`: asserts the behavioral contract the
      //   production code actually depends on — this error must remain
      //   retryable. If a future refactor classified this error as any
      //   OTHER permanent category (AUTHENTICATION, QUOTA_EXCEEDED, etc.)
      //   the category check would pass but the behavior check would fail.
      expect(result.category).not.toBe(ApiErrorCategory.MEDIA_NOT_FOUND);
      expect(result.shouldRetry).toBe(true);
    });
  });

  describe('provider content-refusal detection (data_inspection_failed)', () => {
    // The OpenAI SDK's BadRequestError shape as OpenRouter delivers it: the
    // message is only the generic envelope text, and the upstream provider's
    // body (carrying the refusal code) is a STRING in error.error.metadata.raw.
    const buildOpenRouterUpstreamError = (raw: string): Error =>
      Object.assign(new Error('400 Provider returned error'), {
        status: 400,
        error: {
          message: 'Provider returned error',
          code: 400,
          metadata: { raw, provider_name: 'Alibaba', is_byok: false },
        },
      });
    const alibabaTextRefusalRaw =
      'data: {"error":{"code":"data_inspection_failed","param":null,"message":"Input text data may contain inappropriate content.","type":"data_inspection_failed"},"id":"chatcmpl-504609cb-81e7-9934-b24e-a40716306b6d"}\n\n';

    it('classifies the SDK-shaped OpenRouter 400 whose upstream body carries data_inspection_failed as PROVIDER_CONTENT_REFUSED', () => {
      const result = parseApiError(buildOpenRouterUpstreamError(alibabaTextRefusalRaw));
      expect(result.category).toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
      expect(result.shouldRetry).toBe(false);
    });

    it('classifies an upstream body carrying only the Alibaba text-input wording as PROVIDER_CONTENT_REFUSED', () => {
      const raw =
        'data: {"error":{"message":"Input text data may contain inappropriate content.","type":"filtered"}}\n\n';
      const result = parseApiError(buildOpenRouterUpstreamError(raw));
      expect(result.category).toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
    });

    it('negative control: the same envelope with an ordinary validation error in the upstream body stays BAD_REQUEST', () => {
      // The wording also matches the broad MODEL_NOT_FOUND `invalid.*model`
      // pattern, so this pins that only the provider-refusal group is scanned
      // in the upstream body.
      const raw =
        '{"error":{"code":"invalid_parameter","message":"invalid value for max_tokens on this model: must be <= 8192"}}';
      const result = parseApiError(buildOpenRouterUpstreamError(raw));
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('classifies a wrapper that inlines data_inspection_failed into the message as PROVIDER_CONTENT_REFUSED', () => {
      const error = Object.assign(
        new Error(
          '400 Provider returned error: data_inspection_failed - Input image data may contain inappropriate content'
        ),
        { status: 400 }
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.shouldRetry).toBe(false);
    });

    it('classifies PROVIDER_CONTENT_REFUSED (not BAD_REQUEST) even though the error carries status 400 — precedence over HTTP status', () => {
      const error = Object.assign(
        new Error('400 Provider returned error: data_inspection_failed'),
        { status: 400 }
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
      expect(result.category).not.toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('classifies the second pattern alone (full Alibaba phrase) with no status code', () => {
      const error = new Error('Input image data may contain inappropriate content');
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
    });

    it('negative control: a generic "may contain inappropriate content" fragment from an unknown provider does NOT classify as a provider refusal', () => {
      const error = Object.assign(
        new Error('The image may contain inappropriate content and was rejected'),
        { status: 400 }
      );
      const result = parseApiError(error);
      expect(result.category).not.toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
    });

    it('negative control: a plain 400 with an unrelated message still classifies BAD_REQUEST', () => {
      const error = Object.assign(new Error('400 Invalid request parameters'), { status: 400 });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });
  });

  describe('unpublished model id detection ("not a valid model")', () => {
    const specimen = 'z-ai/glm-5.3 is not a valid model ID';

    it('classifies a bare error (no status) as MODEL_NOT_FOUND', () => {
      const error = new Error(specimen);
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });

    it('classifies the error as MODEL_NOT_FOUND even when wrapped in a 400 — the production shape; the 400 wrapper must not win and read as BAD_REQUEST', () => {
      const error = Object.assign(new Error(specimen), { status: 400 });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });

    it('classifies the error as MODEL_NOT_FOUND when the 400 arrives via response.status', () => {
      const error = Object.assign(new Error(specimen), { response: { status: 400 } });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });

    it('does NOT hoist the broader "invalid.*model" pattern — a 400-wrapped unrelated invalid-model message stays BAD_REQUEST', () => {
      const error = Object.assign(new Error('400 Invalid model parameter supplied'), {
        status: 400,
      });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('does NOT match a "not a valid model <other-noun>" sibling — the pattern is anchored through "model ID", so a 400-wrapped parameter rejection stays BAD_REQUEST', () => {
      const error = Object.assign(new Error("'temperature' is not a valid model parameter"), {
        status: 400,
      });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('is permanent (shouldRetry === false)', () => {
      const error = Object.assign(new Error(specimen), { status: 400 });
      const result = parseApiError(error);
      expect(result.shouldRetry).toBe(false);
    });

    it('is retarget-eligible: classifyQuotaFailure resolves it to MODEL_NOT_FOUND for the production 400-wrapped shape', () => {
      const error = Object.assign(new Error(specimen), { status: 400 });
      expect(classifyQuotaFailure(error)).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });
  });

  describe('harness-only 403 detection', () => {
    const specimen =
      '403 thinkingmachines/inkling:free is only available on agentic harnesses. Try plugging it into a coding agent or productivity app listed on https://openrouter.ai/apps';

    it('classifies a non-Error value through the pattern group', () => {
      expect(parseApiError(specimen).category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });

    it('classifies a bare error (no status) as MODEL_NOT_FOUND', () => {
      const error = new Error(specimen);
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });

    it('classifies the error as MODEL_NOT_FOUND when wrapped in a 403, not CONTENT_POLICY, while preserving statusCode 403', () => {
      const error = Object.assign(new Error(specimen), { status: 403 });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
      expect(result.category).not.toBe(ApiErrorCategory.CONTENT_POLICY);
      expect(result.statusCode).toBe(403);
    });

    it('keeps a content-policy 403 as CONTENT_POLICY', () => {
      const error = Object.assign(new Error('403 Your request was flagged by our content policy'), {
        status: 403,
      });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.CONTENT_POLICY);
    });

    it('does NOT hoist a broader access phrase — "model is only available on paid plans" on a 403 stays CONTENT_POLICY', () => {
      const error = Object.assign(new Error('model is only available on paid plans'), {
        status: 403,
      });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.CONTENT_POLICY);
    });

    it('is permanent (shouldRetry === false)', () => {
      const error = Object.assign(new Error(specimen), { status: 403 });
      const result = parseApiError(error);
      expect(result.shouldRetry).toBe(false);
    });

    it('is retarget-eligible: classifyQuotaFailure resolves it to MODEL_NOT_FOUND for the 403-wrapped shape', () => {
      const error = Object.assign(new Error(specimen), { status: 403 });
      expect(classifyQuotaFailure(error)).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });
  });

  describe('OpenRouter routing-exhaustion detection', () => {
    // The exact error shape probed through LangChain's ChatOpenAI against
    // OpenRouter with an unsatisfiable `provider` routing object: status 404,
    // code 404, LangChain's own lc_error_code still says MODEL_NOT_FOUND, and
    // the message carries OpenRouter's privacy-guidance phrasing. The
    // pattern-relevant prefix is verbatim from the probe; the tail after
    // "Troubleshooting URL:" was truncated in the probe record.
    const probedLangChainError = Object.assign(
      new Error(
        '404 All providers have been ignored. To change your default ignored providers, visit: https://openrouter.ai/settings/privacy\n\nTroubleshooting URL: https://openrouter.ai/docs/troubleshooting'
      ),
      { status: 404, code: 404, lc_error_code: 'MODEL_NOT_FOUND' }
    );

    it('classifies the probed LangChain 404 fixture as ROUTING_EXHAUSTED, not MODEL_NOT_FOUND', () => {
      const result = parseApiError(probedLangChainError);
      expect(result.category).toBe(ApiErrorCategory.ROUTING_EXHAUSTED);
      expect(result.category).not.toBe(ApiErrorCategory.MODEL_NOT_FOUND);
      expect(result.statusCode).toBe(404);
    });

    it('is transient (shouldRetry === true) with the SERVER_ERROR user message', () => {
      const result = parseApiError(probedLangChainError);
      expect(result.shouldRetry).toBe(true);
      expect(result.userMessage).toBe(USER_ERROR_MESSAGES[ApiErrorCategory.SERVER_ERROR]);
    });

    it('classifies the second exhaustion wording ("No allowed providers are available") as ROUTING_EXHAUSTED', () => {
      const error = Object.assign(
        new Error('404 No allowed providers are available for the selected model'),
        { status: 404, code: 404 }
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.ROUTING_EXHAUSTED);
    });

    it('hoists even without a status code — the message wording alone is the signal', () => {
      expect(
        parseApiError(new Error('No allowed providers are available for the selected model'))
          .category
      ).toBe(ApiErrorCategory.ROUTING_EXHAUSTED);
      expect(
        parseApiError(
          new Error(
            'All providers have been ignored. To change your default ignored providers, visit: https://openrouter.ai/settings/privacy'
          )
        ).category
      ).toBe(ApiErrorCategory.ROUTING_EXHAUSTED);
    });

    it('negative control: a plain 404 model-not-found still classifies as MODEL_NOT_FOUND', () => {
      const error = Object.assign(new Error('404 model not found: some-vendor/some-model'), {
        status: 404,
        code: 404,
      });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
      expect(result.shouldRetry).toBe(false);
    });

    it('does NOT hoist a provider-availability sentence unrelated to routing', () => {
      // The patterns anchor on OpenRouter's two routing wordings, not a bare
      // "providers" mention — an ordinary overload message keeps status routing.
      const error = Object.assign(new Error('503 providers are currently overloaded'), {
        status: 503,
      });
      expect(parseApiError(error).category).toBe(ApiErrorCategory.SERVER_ERROR);
    });

    it('is retarget-eligible: classifyQuotaFailure resolves the probed fixture to ROUTING_EXHAUSTED', () => {
      expect(classifyQuotaFailure(probedLangChainError)).toBe(ApiErrorCategory.ROUTING_EXHAUSTED);
    });
  });

  describe('z.ai model-not-found detection (code 1214)', () => {
    const zaiSpecimen = Object.assign(
      new Error(
        '400 Provider returned error: {"code":"1214","message":"modelCode: does not exist"}'
      ),
      { status: 400 }
    );

    it('classifies a 400-wrapped code-1214 modelCode-does-not-exist error as MODEL_NOT_FOUND', () => {
      const result = parseApiError(zaiSpecimen);
      expect(result.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });

    it('is PERMANENT (fail-fast), not TRANSIENT — the whole point of the hoist', () => {
      const result = parseApiError(zaiSpecimen);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.shouldRetry).toBe(false);
    });

    it('does NOT match when the code is 1215 (a neighboring code) even with the same message shape', () => {
      const error = Object.assign(
        new Error(
          '400 Provider returned error: {"code":"1215","message":"modelCode: does not exist"}'
        ),
        { status: 400 }
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('does NOT match a longer code that merely starts with 1214, even with the same message shape', () => {
      const error = Object.assign(
        new Error(
          '400 Provider returned error: {"code":"12140","message":"modelCode: does not exist"}'
        ),
        { status: 400 }
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('does NOT match when code 1214 appears without the modelCode-does-not-exist message shape', () => {
      const error = Object.assign(
        new Error(
          '400 Provider returned error: {"code":"1214","message":"something else entirely"}'
        ),
        { status: 400 }
      );
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('is retarget-eligible: classifyQuotaFailure resolves it to MODEL_NOT_FOUND', () => {
      expect(classifyQuotaFailure(zaiSpecimen)).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
    });
  });

  describe('z.ai content-safety refusal detection', () => {
    const zaiRefusalSpecimen = Object.assign(
      new Error(
        '400 Provider returned error: System detected potentially unsafe or sensitive content'
      ),
      { status: 400 }
    );

    it('classifies the prod specimen as PROVIDER_CONTENT_REFUSED', () => {
      const result = parseApiError(zaiRefusalSpecimen);
      expect(result.category).toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
    });

    it('is PERMANENT (fail-fast), not TRANSIENT', () => {
      const result = parseApiError(zaiRefusalSpecimen);
      expect(result.type).toBe(ApiErrorType.PERMANENT);
      expect(result.shouldRetry).toBe(false);
    });

    it('does NOT match a paraphrase that lacks the anchored phrase', () => {
      const error = Object.assign(
        new Error('400 Provider returned error: System detected unsafe content'),
        { status: 400 }
      );
      const result = parseApiError(error);
      expect(result.category).not.toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);
      expect(result.category).toBe(ApiErrorCategory.BAD_REQUEST);
    });

    it('retargets the z.ai TEXT refusal on the general quota-fallback path', () => {
      // The z.ai content-safety pattern fires on plain text turns, not just
      // image attachments, so this specimen must retarget the same way
      // CONTENT_POLICY does — the general generation path never carries raw
      // image bytes, so PROVIDER_CONTENT_REFUSED reaching it here is a text
      // refusal, not the vision-fallback image case.
      expect(classifyQuotaFailure(zaiRefusalSpecimen)).toBe(
        ApiErrorCategory.PROVIDER_CONTENT_REFUSED
      );
    });
  });

  describe('network error detection', () => {
    function buildDroppedConnectionError(options?: {
      middleMessage?: string;
      innerCode?: string;
    }): Error {
      const inner = Object.assign(new Error('other side closed'), {
        code: options?.innerCode ?? 'UND_ERR_SOCKET',
      });
      const middle = new TypeError(options?.middleMessage ?? 'fetch failed', { cause: inner });
      return new Error('Connection error.', { cause: middle });
    }

    it('should detect ECONNRESET as network error', () => {
      const error = { code: 'ECONNRESET', message: 'Connection reset' };
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.NETWORK);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect ETIMEDOUT as network error', () => {
      const error = { code: 'ETIMEDOUT', message: 'Connection timed out' };
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.NETWORK);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect ECONNREFUSED as network error', () => {
      const error = { code: 'ECONNREFUSED', message: 'Connection refused' };
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.NETWORK);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect ENOTFOUND as network error', () => {
      const error = { code: 'ENOTFOUND', message: 'DNS lookup failed' };
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.NETWORK);
      expect(result.shouldRetry).toBe(true);
    });

    it('should detect three-level nested fetch-failed / UND_ERR_SOCKET drop as NETWORK', () => {
      const error = buildDroppedConnectionError();
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.NETWORK);
      expect(result.shouldRetry).toBe(true);
    });

    it('should walk the cause chain to an innermost network code even when the middle message is not "fetch failed"', () => {
      const error = buildDroppedConnectionError({ middleMessage: 'terminated' });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.NETWORK);
      expect(result.shouldRetry).toBe(true);
    });

    it('should let an outer HTTP status 503 win over a nested network cause chain', () => {
      const error = Object.assign(buildDroppedConnectionError(), { status: 503 });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.SERVER_ERROR);
    });

    it('should classify an error whose cause is an ordinary Error as UNKNOWN', () => {
      const error = new Error('Connection error.', { cause: new Error('something went wrong') });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.UNKNOWN);
    });
  });

  describe('OpenRouterFetch fail-closed unrouted-body refusal characterization', () => {
    const refusalMessage = `${UNROUTED_BODY_ERROR} (body type: String; no provider routing resolved)`;

    it('classifies the plain refusal Error (no status, no transient code) as UNKNOWN, not NETWORK', () => {
      const error = new Error(refusalMessage);
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.UNKNOWN);
      expect(result.category).not.toBe(ApiErrorCategory.NETWORK);
    });

    it('discrimination twin: the same refusal message with code ECONNRESET classifies as NETWORK', () => {
      const error = Object.assign(new Error(refusalMessage), { code: 'ECONNRESET' });
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.NETWORK);
    });
  });

  describe('request ID extraction', () => {
    it('should extract x-request-id from response headers', () => {
      const error = {
        response: {
          status: 500,
          headers: {
            'x-request-id': 'req-123-abc',
          },
        },
      };
      const result = parseApiError(error);
      expect(result.requestId).toBe('req-123-abc');
    });

    it('should handle missing request ID', () => {
      const error = { status: 500 };
      const result = parseApiError(error);
      expect(result.requestId).toBeUndefined();
    });
  });

  describe('rate-limit reset header extraction', () => {
    it('extracts X-RateLimit-Reset from error.error.metadata.headers (OpenRouter envelope, ms)', () => {
      const error = {
        status: 429,
        message: 'Rate limit exceeded: free-models-per-day-high-balance',
        error: {
          metadata: {
            headers: {
              'X-RateLimit-Limit': '2000',
              'X-RateLimit-Remaining': '0',
              'X-RateLimit-Reset': '1777507200000',
            },
          },
        },
      };
      const result = parseApiError(error);
      expect(result.rateLimitResetMs).toBe(1777507200000);
    });

    it('normalizes seconds-format reset (HTTP convention) to milliseconds', () => {
      // HTTP standard for X-RateLimit-Reset is seconds (10-digit Unix epoch);
      // most providers (GitHub, Stripe, Twitter) follow that convention. We
      // detect by magnitude and multiply by 1000 if needed.
      const error = {
        status: 429,
        message: 'Rate limit exceeded',
        error: {
          metadata: {
            headers: {
              'X-RateLimit-Reset': '1777507200', // seconds, 10-digit
            },
          },
        },
      };
      const result = parseApiError(error);
      expect(result.rateLimitResetMs).toBe(1777507200000); // converted to ms
    });

    it('extracts X-RateLimit-Reset from error.response.headers (SDK shape)', () => {
      const error = {
        status: 429,
        message: 'Rate limit exceeded',
        response: {
          status: 429,
          headers: {
            'X-RateLimit-Reset': '1777507200000',
          },
        },
      };
      const result = parseApiError(error);
      expect(result.rateLimitResetMs).toBe(1777507200000);
    });

    it('handles case-insensitive header name', () => {
      const error = {
        status: 429,
        message: 'Rate limit exceeded',
        error: {
          metadata: {
            headers: {
              'x-ratelimit-reset': '1777507200000',
            },
          },
        },
      };
      const result = parseApiError(error);
      expect(result.rateLimitResetMs).toBe(1777507200000);
    });

    it('returns undefined when reset header missing on 429', () => {
      const error = {
        status: 429,
        message: 'Rate limit exceeded',
      };
      const result = parseApiError(error);
      expect(result.rateLimitResetMs).toBeUndefined();
    });

    it('does not populate resetMs for non-rate-limit errors even if a header is present', () => {
      // Defensive: if some upstream error happens to carry a reset header
      // unrelated to rate limiting, don't surface it as a rate-limit signal.
      const error = {
        status: 500,
        message: 'Internal server error',
        error: {
          metadata: {
            headers: {
              'X-RateLimit-Reset': '1777507200000',
            },
          },
        },
      };
      const result = parseApiError(error);
      expect(result.rateLimitResetMs).toBeUndefined();
    });

    it('does not populate resetMs for QUOTA_EXCEEDED errors (intentional exclusion)', () => {
      // QUOTA_EXCEEDED is a hard PERMANENT classification — no time-bounded
      // reset window applies. The rate-limit cache should NOT cache these,
      // even if a header is present. The exclusion keeps the cache from
      // trying to wait-and-retry against a permanent state. See parseApiError
      // docs.
      //
      // NB: status 429 is routed to RATE_LIMIT by classifyHttpStatus before
      // message-pattern matching runs, so the QUOTA_EXCEEDED classification
      // only fires for non-429 statuses (like 402 below) or for errors with
      // no status that match QUOTA_EXCEEDED message patterns.
      const error = {
        status: 402,
        message: 'Insufficient credits — daily limit reached',
        error: {
          metadata: {
            headers: {
              'X-RateLimit-Reset': '1777507200000',
            },
          },
        },
      };
      const result = parseApiError(error);
      expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
      expect(result.rateLimitResetMs).toBeUndefined();
    });

    it('returns undefined for malformed reset value', () => {
      const error = {
        status: 429,
        message: 'Rate limit exceeded',
        error: {
          metadata: {
            headers: {
              'X-RateLimit-Reset': 'not-a-number',
            },
          },
        },
      };
      const result = parseApiError(error);
      expect(result.rateLimitResetMs).toBeUndefined();
    });
  });

  describe('reference ID generation', () => {
    it('should always generate a reference ID', () => {
      const error = new Error('Some error');
      const result = parseApiError(error);
      expect(result.referenceId).toBeDefined();
      expect(typeof result.referenceId).toBe('string');
      expect(result.referenceId.length).toBeGreaterThan(0);
    });

    it('should generate unique reference IDs', () => {
      const error1 = new Error('Error 1');
      const error2 = new Error('Error 2');
      const result1 = parseApiError(error1);
      const result2 = parseApiError(error2);
      expect(result1.referenceId).not.toBe(result2.referenceId);
    });
  });

  describe('user message assignment', () => {
    it('should provide user-friendly message for each category', () => {
      const testCases = [
        { status: 401, expectedSubstring: 'API key' },
        { status: 402, expectedSubstring: 'usage limit' },
        { status: 429, expectedSubstring: 'requests' },
        { status: 500, expectedSubstring: 'AI service' },
      ];

      for (const { status, expectedSubstring } of testCases) {
        const result = parseApiError({ status });
        expect(result.userMessage.toLowerCase()).toContain(expectedSubstring.toLowerCase());
      }
    });
  });

  describe('edge cases', () => {
    it('should handle null error', () => {
      const result = parseApiError(null);
      expect(result.type).toBe(ApiErrorType.UNKNOWN);
      expect(result.category).toBe(ApiErrorCategory.UNKNOWN);
    });

    it('should handle undefined error', () => {
      const result = parseApiError(undefined);
      expect(result.type).toBe(ApiErrorType.UNKNOWN);
      expect(result.category).toBe(ApiErrorCategory.UNKNOWN);
    });

    it('should handle string error', () => {
      const result = parseApiError('Something went wrong');
      expect(result.technicalMessage).toBe('Something went wrong');
    });

    it('should handle Error object', () => {
      const error = new Error('Test error message');
      const result = parseApiError(error);
      expect(result.technicalMessage).toBe('Test error message');
    });
  });
});

describe('ApiError', () => {
  describe('constructor', () => {
    it('should create error with message and info', () => {
      const info = parseApiError({ status: 429 });
      const error = new ApiError('Rate limited', info);
      expect(error.message).toBe('Rate limited');
      expect(error.info).toEqual(info);
      expect(error.name).toBe('ApiError');
    });
  });
});

describe('shouldRetryError', () => {
  it('should return true for transient errors', () => {
    expect(shouldRetryError({ status: 429 })).toBe(true);
    expect(shouldRetryError({ status: 500 })).toBe(true);
    expect(shouldRetryError({ status: 502 })).toBe(true);
    expect(shouldRetryError({ status: 503 })).toBe(true);
    expect(shouldRetryError({ code: 'ECONNRESET' })).toBe(true);
  });

  it('should return false for permanent errors', () => {
    expect(shouldRetryError({ status: 401 })).toBe(false);
    expect(shouldRetryError({ status: 402 })).toBe(false);
    expect(shouldRetryError({ status: 403 })).toBe(false);
    // Note: 400 is now retryable (some AI APIs return 400 for transient issues)
  });

  it('should return true for 400 errors (now retryable)', () => {
    expect(shouldRetryError({ status: 400 })).toBe(true);
  });

  it('should return true for unknown errors (conservative approach)', () => {
    expect(shouldRetryError(new Error('Unknown error'))).toBe(true);
  });

  it('honors explicit ApiError.info.shouldRetry override (does not re-parse)', () => {
    // Regression guard for the rate-limit cache short-circuit pattern: a
    // synthetic ApiError carrying message 'Rate limit cached' would re-parse
    // as RATE_LIMIT (transient → shouldRetry: true) if we didn't honor the
    // explicit override. Without this short-circuit, the cached-rate-limit
    // error could trigger an outer retry loop that bounces against the
    // cache → throws → loops until exhausted.
    const syntheticError = new ApiError('Rate limit cached', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.RATE_LIMIT,
      shouldRetry: false,
      userMessage: 'rate limited',
      referenceId: 'test-ref',
    });
    expect(shouldRetryError(syntheticError)).toBe(false);
  });

  it('falls back to re-parse for non-ApiError instances', () => {
    // Plain Error with rate-limit message → re-parsed as RATE_LIMIT transient.
    expect(shouldRetryError(new Error('Rate limit exceeded'))).toBe(true);
  });
});

describe('resolveApiErrorInfo', () => {
  it('keeps every field from an ApiError verbatim, including the sentinel referenceId', () => {
    // 'Rate limit cached' would re-parse to a fresh (non-sentinel) referenceId
    // and RATE_LIMIT-transient (shouldRetry: true) if the ApiError's `.info`
    // were discarded — this pins that the resolver honors it instead.
    const syntheticError = new ApiError('Rate limit cached', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.RATE_LIMIT,
      statusCode: 429,
      userMessage: 'Too many requests — please wait a moment.',
      referenceId: 'rate-limit-cache-hit',
      shouldRetry: false,
      requestId: 'req-from-provider',
      rateLimitResetMs: 12345,
    });

    const result = resolveApiErrorInfo(syntheticError);

    expect(result.referenceId).toBe('rate-limit-cache-hit');
    expect(result.category).toBe(ApiErrorCategory.RATE_LIMIT);
    expect(result.shouldRetry).toBe(false);
    expect(result.userMessage).toBe('Too many requests — please wait a moment.');
    expect(result.statusCode).toBe(429);
    expect(result.requestId).toBe('req-from-provider');
    expect(result.rateLimitResetMs).toBe(12345);
  });

  it('returns a copy — mutating the result does not mutate the ApiError.info', () => {
    const syntheticError = new ApiError('Credit exhaustion cached', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      statusCode: 402,
      userMessage: 'Out of credits.',
      technicalMessage: 'original technical message',
      referenceId: 'credit-exhaustion-cache-hit',
      shouldRetry: false,
    });

    const result = resolveApiErrorInfo(syntheticError);
    result.technicalMessage = 'mutated by caller';

    expect(syntheticError.info.technicalMessage).toBe('original technical message');
  });

  it('falls back to parseApiError for non-ApiError instances, generating a base36 referenceId', () => {
    const result = resolveApiErrorInfo(new Error('Request failed with status 429'));

    expect(result.referenceId).toMatch(/^[0-9a-z]+$/);
    expect(result.shouldRetry).toBe(true);
  });
});

describe('getErrorLogContext', () => {
  it('should return safe logging context', () => {
    const error = {
      status: 429,
      response: {
        headers: {
          'x-request-id': 'req-abc',
        },
      },
    };
    const context = getErrorLogContext(error);

    expect(context.errorCategory).toBe(ApiErrorCategory.RATE_LIMIT);
    expect(context.errorType).toBe(ApiErrorType.TRANSIENT);
    expect(context.statusCode).toBe(429);
    expect(context.shouldRetry).toBe(true);
    expect(context.referenceId).toBeDefined();
    // Uses explicit naming to distinguish from internal job requestId
    expect(context.openRouterRequestId).toBe('req-abc');
  });

  it('should truncate long technical messages', () => {
    const longMessage = 'a'.repeat(1000);
    const error = new Error(longMessage);
    const context = getErrorLogContext(error);

    expect((context.technicalMessage as string).length).toBeLessThanOrEqual(
      MAX_ERROR_MESSAGE_LENGTH
    );
  });

  it('should not include sensitive data', () => {
    const error = new Error('Error with API key: sk-abc123');
    const context = getErrorLogContext(error);

    // The function truncates but doesn't sanitize - that's handled by logSanitizer
    expect(context).not.toHaveProperty('apiKey');
    expect(context).not.toHaveProperty('token');
    expect(context).not.toHaveProperty('password');
  });

  it('keeps the sentinel referenceId for a cache-hit ApiError instead of regenerating one', () => {
    const syntheticError = new ApiError('Rate limit cached', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.RATE_LIMIT,
      statusCode: 429,
      userMessage: 'Too many requests — please wait a moment.',
      referenceId: 'rate-limit-cache-hit',
      shouldRetry: false,
    });

    const context = getErrorLogContext(syntheticError);

    expect(context.referenceId).toBe('rate-limit-cache-hit');
  });

  it('errorLogContextFromInfo passes the given referenceId through without re-classifying', () => {
    const context = errorLogContextFromInfo({
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.RATE_LIMIT,
      userMessage: 'Too many requests — please wait a moment.',
      referenceId: 'passthrough-reference-id',
      shouldRetry: false,
    });

    expect(context.referenceId).toBe('passthrough-reference-id');
  });
});

describe('extractAffordableTokens', () => {
  it('extracts affordable token counts from real OpenRouter 402 strings', () => {
    expect(
      extractAffordableTokens(
        new Error(
          'This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 103510.'
        )
      )
    ).toBe(103510);
    expect(
      extractAffordableTokens(
        new Error(
          'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 937'
        )
      )
    ).toBe(937);
    expect(
      extractAffordableTokens(
        new Error(
          'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 32646. To increase, visit https://openrouter.ai/settings/credits'
        )
      )
    ).toBe(32646);
    expect(extractAffordableTokens(new Error('You can only afford 0 tokens'))).toBe(0);
    expect(extractAffordableTokens(new Error('You can only afford 12,345 tokens'))).toBe(12345);
  });

  it('returns null when the phrase is absent or input has no affordable token count', () => {
    expect(extractAffordableTokens(new Error('402 Payment Required'))).toBeNull();
    expect(extractAffordableTokens(new Error('You requested up to 65536 tokens'))).toBeNull();
    expect(extractAffordableTokens(null)).toBeNull();
    expect(extractAffordableTokens(undefined)).toBeNull();
    expect(extractAffordableTokens(42)).toBeNull();
  });

  it('extracts affordable tokens from raw string inputs', () => {
    expect(extractAffordableTokens('can only afford 500')).toBe(500);
  });

  it('prefers the canonical OpenRouter top-level phrase over an earlier bare "can only afford"', () => {
    const error = new Error(
      'Upstream error: provider said you can only afford 500. OpenRouter: You requested up to 65536 tokens, but can only afford 2000.'
    );
    expect(extractAffordableTokens(error)).toBe(2000);
  });

  it('returns the first bare "can only afford" count when no canonical prefix is present', () => {
    const error = new Error('First says can only afford 1500; second says can only afford 3000');
    expect(extractAffordableTokens(error)).toBe(1500);
  });
});

describe('isAccountCreditExhaustion', () => {
  it('returns true for the canonical OpenRouter account-level message', () => {
    // Verbatim production-log fixture from 2026-04-29 18:11.
    const error = new Error(
      '402 Insufficient credits. This account never purchased credits. Make sure your key is on the correct account or org, and if so, purchase more at https://openrouter.ai/settings/credits'
    );
    expect(isAccountCreditExhaustion(error)).toBe(true);
  });

  it('returns true for "Insufficient credits" without an "afford" qualifier', () => {
    const error = new Error('402 Insufficient credits.');
    expect(isAccountCreditExhaustion(error)).toBe(true);
  });

  it('returns false for request-level "can only afford" messages', () => {
    // Request-level 402 — different remediation (reduce max_tokens), not cacheable.
    const error = new Error(
      '402 Insufficient credits. This request requested up to 65536 tokens, but can only afford 11111.'
    );
    expect(isAccountCreditExhaustion(error)).toBe(false);
  });

  it('returns false when "requested up to N tokens" appears (alternate request-level wording)', () => {
    const error = new Error('Insufficient: requested up to 8000 tokens, balance 200');
    expect(isAccountCreditExhaustion(error)).toBe(false);
  });

  it('returns false when both signatures co-occur (request-level qualifier wins)', () => {
    // Production OpenRouter messages could combine "Insufficient credits"
    // with the request-level "can only afford" qualifier. The request-level
    // signature must dominate so we don't cache a 402 that could succeed
    // with a smaller max_tokens.
    const error = new Error('Insufficient credits. This request can only afford 5000 tokens.');
    expect(isAccountCreditExhaustion(error)).toBe(false);
  });

  it('returns false for ambiguous messages with no recognized signature', () => {
    // Conservative default: when neither pattern hits, don't cache (false positive
    // would block valid requests for up to 24h; false negative wastes a round-trip).
    const error = new Error('402 Payment required (some unknown wording)');
    expect(isAccountCreditExhaustion(error)).toBe(false);
  });

  it('matches "insufficient credits" pattern even for 429s — status-code gating is parseApiError\'s responsibility', () => {
    // The helper is pattern-only; gating on statusCode === 402 happens in
    // parseApiError. Documents the layered check explicitly: helper says
    // yes for ANY message matching the credit-pattern, parser layer is what
    // ensures only 402s get routed to CREDIT_EXHAUSTION.
    const error = new Error('429 too many requests; insufficient credits-per-minute throttle');
    expect(isAccountCreditExhaustion(error)).toBe(true);
  });

  it('returns true for real OpenRouter low-balance 402 wording without "insufficient" when affordable < 1024', () => {
    const error = new Error(
      'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 937'
    );
    expect(isAccountCreditExhaustion(error)).toBe(true);
  });

  it('enforces the MINIMAL_REPLY_MAX_TOKENS (1024) boundary on "can only afford N"', () => {
    expect(isAccountCreditExhaustion(new Error('can only afford 0'))).toBe(true);
    expect(isAccountCreditExhaustion(new Error('can only afford 1023'))).toBe(true);
    expect(isAccountCreditExhaustion(new Error('can only afford 1024'))).toBe(false);
  });

  it('returns false for request-level wording without a parseable affordable count', () => {
    expect(isAccountCreditExhaustion(new Error('requested up to 65536 tokens'))).toBe(false);
  });

  it('handles non-Error inputs (defensive)', () => {
    expect(isAccountCreditExhaustion('Insufficient credits')).toBe(true);
    expect(isAccountCreditExhaustion(null)).toBe(false);
    expect(isAccountCreditExhaustion(undefined)).toBe(false);
    expect(isAccountCreditExhaustion(42)).toBe(false);
  });
});

describe('parseApiError - 402 sub-classification', () => {
  it('routes account-level 402 to CREDIT_EXHAUSTION category', () => {
    const error = Object.assign(
      new Error(
        '402 Insufficient credits. This account never purchased credits. Make sure your key is on the correct account or org, and if so, purchase more at https://openrouter.ai/settings/credits'
      ),
      { status: 402 }
    );
    const result = parseApiError(error);
    expect(result.category).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
    expect(result.type).toBe(ApiErrorType.PERMANENT);
    expect(result.shouldRetry).toBe(false);
  });

  it('keeps request-level 402 ("can only afford") at QUOTA_EXCEEDED', () => {
    const error = Object.assign(
      new Error(
        '402 Insufficient credits. This request requested up to 65536 tokens, but can only afford 11111.'
      ),
      { status: 402 }
    );
    const result = parseApiError(error);
    expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
    expect(result.type).toBe(ApiErrorType.PERMANENT);
  });

  it('does NOT route a 429 with credit-mention to CREDIT_EXHAUSTION', () => {
    // Status code is the gating layer — even if message matches credit-pattern,
    // a non-402 stays at its native category (RATE_LIMIT in this case).
    const error = Object.assign(new Error('429 Rate limited (insufficient credits-per-minute)'), {
      status: 429,
    });
    const result = parseApiError(error);
    expect(result.category).toBe(ApiErrorCategory.RATE_LIMIT);
  });

  it('routes real prod 402 with "can only afford 937" (< 1024) to CREDIT_EXHAUSTION', () => {
    const error = Object.assign(
      new Error(
        'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 937'
      ),
      { status: 402 }
    );
    const result = parseApiError(error);
    expect(result.category).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
    expect(result.type).toBe(ApiErrorType.PERMANENT);
    expect(result.shouldRetry).toBe(false);
  });

  it('keeps real prod 402 with "can only afford 1024" (>= 1024) at QUOTA_EXCEEDED', () => {
    const error = Object.assign(
      new Error(
        'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 1024'
      ),
      { status: 402 }
    );
    const result = parseApiError(error);
    expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
    expect(result.type).toBe(ApiErrorType.PERMANENT);
    expect(result.shouldRetry).toBe(false);
  });

  it('keeps a generic 402 with no credit-pattern at QUOTA_EXCEEDED', () => {
    const error = Object.assign(new Error('402 Payment Required'), { status: 402 });
    const result = parseApiError(error);
    expect(result.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
  });
});
