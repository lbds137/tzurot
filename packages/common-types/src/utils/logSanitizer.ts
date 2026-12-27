/**
 * Log Sanitization Utility
 *
 * Redacts sensitive information (API keys, tokens) from log messages
 * to prevent accidental exposure in logs.
 *
 * Patterns covered:
 * - OpenAI: sk-... (48+ chars), sk-proj-... (project keys)
 * - Google: AIza... (39 chars)
 * - Anthropic: sk-ant-... (anthropic keys)
 * - OpenRouter: sk-or-... (openrouter keys)
 * - Generic Bearer tokens
 * - Database URLs with passwords
 */

/**
 * Allowlist of `apikey*` field names whose VALUES are metadata, not the key
 * itself. Without this allowlist, the field-name pattern check redacts these
 * because they contain `apikey` as a substring — even though the value is
 * just a discriminator like `'user'` / `'system'` / `'openrouter'` that
 * carries no sensitive material. Add new entries here as the codebase grows.
 *
 * Field names are stored lowercase to match `lowerKey` comparisons.
 */
const API_KEY_METADATA_FIELDS = new Set<string>([
  // VisionLoggingContext.apiKeySource — discriminates user vs. system path
  'apikeysource',
]);

/**
 * HTTP header names whose values are secrets or PII and must never reach a
 * log line. Matched on the EXACT lowercase header name — never as a substring
 * — and for STRING values or arrays of strings (a repeated header arrives as
 * an array via Node's header APIs), mirroring the token-field rule below: a
 * substring match on `auth` would blank `authStep`-style debugging fields, and
 * over-redaction has blinded debugging here before.
 *
 * `x-user-id` is deliberately absent: ids are safe to log, and redacting them
 * would remove the only handle for correlating a request.
 */
const SENSITIVE_HEADER_NAMES = new Set<string>([
  // Internal service-to-service shared secret
  'x-service-auth',
  // Session material
  'cookie',
  'set-cookie',
  // Credential-bearing headers not caught by the `authorization` substring arm
  'x-api-key',
  'proxy-authorization',
  // Discord user-context headers — usernames and display names are PII that
  // `00-critical.md` bans from logs
  'x-user-username',
  'x-user-displayname',
  // Client IP headers — `00-critical.md` bans IPs from logs
  'x-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  // The account-export filename embeds the Discord username, which
  // `00-critical.md` bans from logs
  'content-disposition',
]);

/**
 * Field names — NOT header names — that pino-std-serializers emits on the
 * serialized `req` object itself and that must never reach a log line.
 * Matched with the same exact-lowercase-name, string-or-string-array rule as
 * `SENSITIVE_HEADER_NAMES`. `remotePort` is deliberately absent: a port
 * number is not PII.
 */
const SENSITIVE_FIELD_NAMES = new Set<string>(['remoteaddress']);

/**
 * Sensitive patterns to redact from logs.
 * Each pattern captures the key format and replaces with [REDACTED].
 *
 * IMPORTANT: Order matters! More specific patterns must come BEFORE general ones.
 * For example, sk-ant-... must be matched before sk-... to preserve the prefix.
 */
const SENSITIVE_PATTERNS: { pattern: RegExp; replacement: string }[] = [
  // More specific sk-* patterns first (before generic sk-...)
  // OpenRouter API keys: sk-or-...
  { pattern: /sk-or-[a-zA-Z0-9_-]{20,}/g, replacement: 'sk-or-[REDACTED]' },

  // Anthropic API keys: sk-ant-...
  { pattern: /sk-ant-[a-zA-Z0-9_-]{20,}/g, replacement: 'sk-ant-[REDACTED]' },

  // OpenAI API keys: sk-... (standard) or sk-proj-... (project keys)
  // This is the catch-all for sk- patterns, so it comes after specific ones
  { pattern: /sk-[a-zA-Z0-9_-]{20,}/g, replacement: 'sk-[REDACTED]' },

  // Google API keys: AIza...
  { pattern: /AIza[a-zA-Z0-9_-]{35,}/g, replacement: 'AIza[REDACTED]' },

  // Bearer tokens in headers (preserve "Bearer" prefix)
  { pattern: /(Bearer\s+)[a-zA-Z0-9_.-]+/gi, replacement: '$1[REDACTED]' },

  // Database URLs with passwords (postgresql://user:password@host)
  {
    pattern: /(postgresql|postgres|mysql|redis):\/\/[^:]+:[^@]+@/gi,
    replacement: '$1://[REDACTED]@',
  },

  // Generic API key patterns in JSON/objects
  {
    pattern: /"(api[_-]?key|apikey|secret|token|password)":\s*"[^"]+"/gi,
    replacement: '"$1": "[REDACTED]"',
  },
];

/**
 * Sanitizes a string by replacing sensitive patterns with redaction markers.
 *
 * @param message - The string to sanitize
 * @returns The sanitized string with sensitive data redacted
 */
export function sanitizeLogMessage(message: string): string {
  if (typeof message !== 'string') {
    return message;
  }

  let sanitized = message;
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    // Reset lastIndex for global patterns (they maintain state)
    pattern.lastIndex = 0;
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized;
}

/**
 * Exact-name redaction check shared by SENSITIVE_HEADER_NAMES and
 * SENSITIVE_FIELD_NAMES. Redacts string values and arrays of strings — Node's
 * header APIs return an array for a repeated header, so a string-only check
 * would let a repeated `set-cookie` through one element at a time.
 */
function isRedactedExactName(lowerKey: string, value: unknown): boolean {
  if (!SENSITIVE_HEADER_NAMES.has(lowerKey) && !SENSITIVE_FIELD_NAMES.has(lowerKey)) {
    return false;
  }
  return (
    typeof value === 'string' ||
    (Array.isArray(value) && value.every(item => typeof item === 'string'))
  );
}

/**
 * Determines whether a key/value pair on a plain object should be fully
 * redacted rather than recursed into. Extracted from `sanitizeObject` to keep
 * that function's complexity under the lint threshold.
 */
function isSensitiveField(lowerKey: string, value: unknown): boolean {
  // Separator-tolerant (`apikey`, `api_key`, `api-key`), matching the JSON-string pattern above.
  const matchesApiKeyPattern = /api[_-]?key/.test(lowerKey);
  // Allowlist for `apikey*` metadata fields whose VALUE is a discriminator
  // (e.g., `'user'` / `'system'`) — not the key itself. Without this, fields
  // like `apiKeySource` get over-redacted because they contain `apikey` as
  // a substring but reveal nothing sensitive. Add explicit names here when
  // adding new metadata fields with `apikey`-prefixed names.
  const isApiKeyMetadata = matchesApiKeyPattern && API_KEY_METADATA_FIELDS.has(lowerKey);
  // 'token'-named fields: redact only STRING values. Auth/access/bearer
  // tokens are string SECRETS; token COUNTS (tokensUsed, contextWindowTokens,
  // historyTokensUsed, maxTokens, …) are numeric METRICS that carry no
  // sensitive material — blanking them was over-redaction that blinded us to
  // context-budget/perf debugging. A numeric value can't be a secret token,
  // so this stays fail-safe while un-redacting the counts.
  const isSensitiveTokenField = lowerKey.includes('token') && typeof value === 'string';
  return (
    (matchesApiKeyPattern && !isApiKeyMetadata) ||
    lowerKey.includes('secret') ||
    isSensitiveTokenField ||
    isRedactedExactName(lowerKey, value) ||
    lowerKey.includes('password') ||
    lowerKey.includes('authorization')
  );
}

/**
 * Recursively sanitizes an object, redacting sensitive values in strings.
 *
 * @param obj - The object to sanitize
 * @param depth - Current recursion depth (prevents infinite loops)
 * @returns The sanitized object
 */
export function sanitizeObject(obj: unknown, depth = 0): unknown {
  // Prevent infinite recursion
  if (depth > 10) {
    return '[MAX_DEPTH_EXCEEDED]';
  }

  // Handle null/undefined
  if (obj === null || obj === undefined) {
    return obj;
  }

  // Handle strings
  if (typeof obj === 'string') {
    return sanitizeLogMessage(obj);
  }

  // Handle arrays
  if (Array.isArray(obj)) {
    return obj.map(item => sanitizeObject(item, depth + 1));
  }

  // Preserve Error instances — Object.entries() skips non-enumerable properties
  // (message, stack), so sanitizing an Error would destroy it, producing {}.
  // Pino's err serializer handles Error instances natively.
  if (obj instanceof Error) {
    return obj;
  }

  // Handle objects
  if (typeof obj === 'object') {
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      // Check if the key itself suggests sensitive data
      const lowerKey = key.toLowerCase();
      if (isSensitiveField(lowerKey, value)) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = sanitizeObject(value, depth + 1);
      }
    }
    return sanitized;
  }

  // Return primitives as-is
  return obj;
}

/**
 * Base used only to make a path-relative request target parseable. `new URL()`
 * throws on a non-absolute string, and nothing about this host is ever read or
 * compared — the parse is a well-formedness guard, not host validation.
 */
const RELATIVE_URL_PARSE_BASE = 'http://log-sanitizer.invalid';

function decodeQueryKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    // A malformed percent-escape is not a key we can classify; fall back to the
    // raw form so the sensitive-name check still gets a string to test.
    return rawKey;
  }
}

/**
 * Redacts an entire query string wholesale, keeping the path exactly as given
 * and the fragment intact. Used when a target cannot be classified
 * per-parameter (it failed WHATWG parsing) — the redactor must fail CLOSED,
 * not return the original value. If there is no `?` at all, there is nothing
 * to hide and the input is returned unchanged.
 */
function redactWholeQuery(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) {
    return url;
  }
  const hashStart = url.indexOf('#', queryStart);
  const tail = hashStart === -1 ? '' : url.slice(hashStart);
  return `${url.slice(0, queryStart + 1)}[REDACTED]${tail}`;
}

/**
 * Redacts the VALUE of any query parameter whose name matches the same
 * sensitive-name predicate the object sanitizer uses. The path, the fragment,
 * and every non-sensitive parameter are preserved byte-for-byte: the raw query
 * substring is edited in place rather than re-serialized, so no encoding is
 * normalized. `req.url` is attacker-influenced, so a target that fails WHATWG
 * parsing is NOT returned as-is — it cannot be classified per-parameter, so
 * the whole query is redacted wholesale rather than risking an unredacted
 * sensitive value reaching the log.
 *
 * Pinned by `logSanitizer.test.ts` › `redactSensitiveQueryValues`.
 */
export function redactSensitiveQueryValues(url: string): string {
  try {
    // Well-formedness guard only; the parsed result is deliberately unused —
    // the edit below runs over the raw string so nothing is re-encoded.
    new URL(url, RELATIVE_URL_PARSE_BASE);
  } catch {
    return redactWholeQuery(url);
  }

  const queryStart = url.indexOf('?');
  if (queryStart === -1) {
    return url;
  }
  const hashStart = url.indexOf('#', queryStart);
  const rawQuery =
    hashStart === -1 ? url.slice(queryStart + 1) : url.slice(queryStart + 1, hashStart);
  const tail = hashStart === -1 ? '' : url.slice(hashStart);

  let changed = false;
  const redacted = rawQuery
    .split('&')
    .map(pair => {
      const eq = pair.indexOf('=');
      if (eq === -1) {
        return pair;
      }
      const rawKey = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      // isSensitiveField was designed for object-key redaction, where values
      // carry real JS types; here every value is a raw string slice of the
      // query. It works today because every branch keys off the field name
      // plus a `typeof` string check — a future value-shape-specific branch
      // in that predicate would need re-checking against this call site.
      if (!isSensitiveField(decodeQueryKey(rawKey).toLowerCase(), value)) {
        return pair;
      }
      changed = true;
      return `${rawKey}=[REDACTED]`;
    })
    .join('&');

  return changed ? `${url.slice(0, queryStart + 1)}${redacted}${tail}` : url;
}

/**
 * Matches the one-time segment after `/exports/` (the download token). Case-
 * insensitive because Express routes are. The segment is masked whatever its
 * shape, so a wrong-length or mistyped token is masked too.
 */
const EXPORT_PATH_SEGMENT = /(\/exports\/)[^/?#]+/gi;

/**
 * Masks the export download token in a raw URL's path. It is a capability
 * carried in the path, not in a query value, so the query redactor never sees it.
 */
function redactExportPathSegment(url: string): string {
  return url.replace(EXPORT_PATH_SEGMENT, '$1[REDACTED]');
}

/**
 * Sanitizes a serialized request object: the key-based object redaction, plus
 * the URL redaction that the key-based pass structurally cannot see because
 * `url` is a single opaque string. The URL redaction masks the export download
 * token in the path, then redacts sensitive query values, so it applies whether
 * or not the URL has a query string or parses.
 */
export function sanitizeRequestObject(req: unknown): unknown {
  const sanitized = sanitizeObject(req);
  if (typeof sanitized !== 'object' || sanitized === null || Array.isArray(sanitized)) {
    return sanitized;
  }
  const record = sanitized as Record<string, unknown>;
  if (typeof record.url !== 'string') {
    return sanitized;
  }
  return {
    ...record,
    url: redactSensitiveQueryValues(redactExportPathSegment(record.url)),
  };
}

/**
 * Creates Pino serializers that sanitize sensitive data.
 * Use with createLogger() to add automatic sanitization.
 */
export function createSanitizedSerializers(): Record<string, (obj: unknown) => unknown> {
  return {
    req: (req: unknown) => sanitizeRequestObject(req),
    res: (res: unknown) => sanitizeObject(res),
  };
}

/**
 * Pino hook to sanitize log bindings (the first object argument in log calls).
 * This ensures all logged objects have sensitive data redacted.
 *
 * Usage:
 * ```typescript
 * const logger = pino({
 *   hooks: {
 *     logMethod: sanitizeLogHook
 *   }
 * });
 * ```
 */
export function sanitizeLogHook(
  this: unknown,
  args: Parameters<typeof Function.prototype.apply>,
  method: (...args: unknown[]) => void
): void {
  // args[0] is the first argument to the log method
  // It could be an object (bindings) or a string (message)
  if (args.length > 0) {
    if (typeof args[0] === 'object' && args[0] !== null) {
      args[0] = sanitizeObject(args[0]);
    } else if (typeof args[0] === 'string') {
      args[0] = sanitizeLogMessage(args[0]);
    }

    // Also sanitize any additional string arguments (the message)
    for (let i = 1; i < args.length; i++) {
      if (typeof args[i] === 'string') {
        args[i] = sanitizeLogMessage(args[i] as string);
      }
    }
  }

  method.apply(this, args);
}
