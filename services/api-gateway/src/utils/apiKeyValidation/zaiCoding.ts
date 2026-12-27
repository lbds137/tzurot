/**
 * z.ai Coding Plan API key validation.
 *
 * z.ai does not expose an `/auth/key`-style introspection endpoint, so we
 * validate by issuing a minimal `chat/completions` request (max_tokens=1)
 * against the coding-plan endpoint and observing the HTTP status and, on 429,
 * the JSON business code (via `classifyZaiBusinessError`):
 *
 * - 200 → key valid
 * - 401/403 → INVALID_KEY
 * - 429 window-exhausted (1308/1310/1316–1321) → QUOTA_EXCEEDED
 * - 429 account-problem (1113/1309, structured field only) → ACCOUNT_PROBLEM
 * - 429 busy (1302/1305/1313), content-refused (1301), or unclassified → UNKNOWN (`HTTP 429`)
 * - any other non-2xx → UNKNOWN (with HTTP status surfaced to caller)
 *
 * Cost: ~1 token from the user's coding-plan quota per validation.
 * Validation runs only on key intake (not on every chat request), so the
 * quota impact is negligible.
 */

import { AI_ENDPOINTS, ZAI_VALIDATION_MODEL } from '@tzurot/common-types/constants/ai';
import { VALIDATION_TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { classifyZaiBusinessError } from '@tzurot/common-types/utils/zaiBusinessCodes';
import { VALIDATION_MESSAGES, type ApiKeyValidationResult } from './types.js';

/** Read a 429 body for business-code classification, rethrowing `AbortError` so timeouts stay TIMEOUT. */
async function readZaiErrorBody(response: Response): Promise<unknown> {
  try {
    if (typeof response.text === 'function') {
      const text = await response.text();
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    }
    if (typeof response.json === 'function') {
      return await response.json();
    }
    return null;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return null;
  }
}

export async function validateZaiCodingKey(apiKey: string): Promise<ApiKeyValidationResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), VALIDATION_TIMEOUTS.API_KEY_VALIDATION);

  try {
    const response = await fetch(`${AI_ENDPOINTS.ZAI_CODING_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: ZAI_VALIDATION_MODEL,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
      }),
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      return { valid: false, errorCode: 'INVALID_KEY', error: VALIDATION_MESSAGES.INVALID_KEY };
    }

    if (response.status === 429) {
      const body = await readZaiErrorBody(response);
      switch (classifyZaiBusinessError(body)) {
        case 'window-exhausted':
          return {
            valid: false,
            errorCode: 'QUOTA_EXCEEDED',
            error: VALIDATION_MESSAGES.QUOTA_EXCEEDED_ZAI,
          };
        case 'account-problem':
          return {
            valid: false,
            errorCode: 'ACCOUNT_PROBLEM',
            error: VALIDATION_MESSAGES.ACCOUNT_PROBLEM_ZAI,
          };
        case 'busy':
        case 'content-refused':
        case null:
          return { valid: false, errorCode: 'UNKNOWN', error: 'HTTP 429' };
      }
    }

    if (!response.ok) {
      return { valid: false, errorCode: 'UNKNOWN', error: `HTTP ${response.status}` };
    }

    return { valid: true };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { valid: false, errorCode: 'TIMEOUT', error: VALIDATION_MESSAGES.TIMEOUT };
    }

    return {
      valid: false,
      errorCode: 'UNKNOWN',
      error: error instanceof Error ? error.message : VALIDATION_MESSAGES.FALLBACK,
    };
  } finally {
    clearTimeout(timeout);
  }
}
