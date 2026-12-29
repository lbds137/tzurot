/**
 * Narrow error-formatting helpers shared by Mistral TTS and STT clients.
 *
 * Raw provider HTTP response bodies can echo user text, prompt fragments, or
 * arbitrary upstream diagnostics. These helpers keep error messages and
 * enumerable properties bounded to structured metadata while preserving the
 * raw body only on a non-enumerable `detail` property for direct inspection.
 */

export const MISTRAL_ERROR_LIMITS = {
  /** Maximum length of a parsed error `type` or guardrail code string. */
  MAX_TYPE_LENGTH: 64,
  /** Maximum length of a parsed error `message` or fallback `statusText`. */
  MAX_MESSAGE_LENGTH: 200,
  /** Maximum number of top-level keys included in a response-shape summary. */
  MAX_RESPONSE_SHAPE_KEYS: 20,
  /** Maximum length of each key name in a response-shape summary. */
  MAX_RESPONSE_SHAPE_KEY_LENGTH: 64,
} as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeAndCap(value: string, maxLength: number): string {
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (normalized.length === 0) {
    return '';
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  return value.trim().length > 0 ? value : undefined;
}

function extractErrorType(record: Record<string, unknown>): string | undefined {
  const topLevel = readNonEmptyString(record.type);
  if (topLevel !== undefined) {
    return topLevel;
  }
  if (isPlainRecord(record.error)) {
    const nested = readNonEmptyString(record.error.type);
    if (nested !== undefined) {
      return nested;
    }
  }
  if (Array.isArray(record.detail) && record.detail.length > 0) {
    const first: unknown = record.detail[0];
    if (isPlainRecord(first)) {
      return readNonEmptyString(first.type);
    }
  }
  return undefined;
}

function extractErrorMessage(record: Record<string, unknown>): string | undefined {
  const topLevel = readNonEmptyString(record.message);
  if (topLevel !== undefined) {
    return topLevel;
  }
  if (isPlainRecord(record.error)) {
    const nested = readNonEmptyString(record.error.message);
    if (nested !== undefined) {
      return nested;
    }
  }
  const detailString = readNonEmptyString(record.detail);
  if (detailString !== undefined) {
    return detailString;
  }
  if (Array.isArray(record.detail) && record.detail.length > 0) {
    const first: unknown = record.detail[0];
    if (isPlainRecord(first)) {
      return readNonEmptyString(first.msg);
    }
  }
  return undefined;
}

function tryParseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    return undefined;
  }
}

function formatParsedErrorSummary(record: Record<string, unknown>): string | undefined {
  const rawType = extractErrorType(record);
  const rawMessage = extractErrorMessage(record);
  const type =
    rawType !== undefined ? normalizeAndCap(rawType, MISTRAL_ERROR_LIMITS.MAX_TYPE_LENGTH) : '';
  const message =
    rawMessage !== undefined
      ? normalizeAndCap(rawMessage, MISTRAL_ERROR_LIMITS.MAX_MESSAGE_LENGTH)
      : '';

  if (type.length > 0 && message.length > 0) {
    return `${type}: ${message}`;
  }
  if (type.length > 0) {
    return type;
  }
  if (message.length > 0) {
    return message;
  }
  return undefined;
}

/**
 * Extract a bounded, structured summary from a Mistral HTTP error response body.
 *
 * Reads only allowlisted JSON error fields (`type`, `message`, `error.type`,
 * `error.message`, string `detail`, or FastAPI `detail[0].type`/`detail[0].msg`),
 * ignoring all other JSON keys (such as `input` and `ctx`) and raw non-JSON text.
 * Falls back to normalized `statusText` when no structured summary is present.
 */
export function summarizeMistralErrorBody(
  rawBody: string,
  statusText?: string
): string | undefined {
  const parsed = tryParseJson(rawBody);
  if (isPlainRecord(parsed)) {
    const summary = formatParsedErrorSummary(parsed);
    if (summary !== undefined) {
      return summary;
    }
  }

  if (statusText !== undefined) {
    const normalizedStatus = normalizeAndCap(statusText, MISTRAL_ERROR_LIMITS.MAX_MESSAGE_LENGTH);
    if (normalizedStatus.length > 0) {
      return normalizedStatus;
    }
  }

  return undefined;
}

/**
 * Summarize the structural shape of an unexpected 2xx JSON response without
 * reading or emitting any property values.
 */
export function describeResponseShape(body: unknown): { keys: string[]; summary: string } {
  if (body === null) {
    return { keys: [], summary: 'non-object: null' };
  }
  if (Array.isArray(body)) {
    return { keys: [], summary: 'non-object: array' };
  }
  if (typeof body !== 'object') {
    return { keys: [], summary: `non-object: ${typeof body}` };
  }

  const allKeys = Object.keys(body);
  const keys = allKeys.slice(0, MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEYS).map(key => {
    const capped = normalizeAndCap(key, MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEY_LENGTH);
    return capped.length > 0 ? capped : '(empty)';
  });
  const suffix = allKeys.length > MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEYS ? ', ...' : '';
  const summary = keys.length > 0 ? `keys: ${keys.join(', ')}${suffix}` : 'keys: (none)';

  return { keys, summary };
}

/**
 * Attach raw error detail as a non-enumerable, read-only property so the
 * shared Pino `err` serializer (`extractEnumerableProps`) omits it from logs
 * while callers that name `.detail` directly can still inspect it.
 */
export function defineNonEnumerableDetail(target: object, detail: string): void {
  Object.defineProperty(target, 'detail', {
    value: detail,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}
