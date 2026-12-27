/**
 * Pure z.ai business-code classifier shared across services.
 *
 * z.ai multiplexes distinct conditions onto HTTP 429 plus a JSON `code`
 * field (verified against z.ai's own client tooling):
 *
 *   busy            1302/1305/1313        — transient concurrency/rate pressure
 *   exhausted       1308/1310/1316–1321   — the 5h or weekly window is spent;
 *                                           retrying before its reset is futile
 *   account         1113/1309             — arrears/disabled; NEVER retry into it
 *   content-refused 1301                  — per-request content-safety refusal
 *
 * Each link's candidate business codes are its structured fields (`code`,
 * `error.code`), or, only when neither is a four-digit code, `"code":` tokens
 * in its message text; only exactly four-digit candidates count. The
 * account-problem class is read only from a structured field (`code` or
 * `error.code`), never from message or string text: callers attach durable
 * reactions (such as a no-TTL kill switch) to it, so it must not trip on text
 * that could embed an unrelated body. The most severe class wins within a link
 * and across the walked chain:
 * account-problem > window-exhausted > busy > content-refused.
 */

export type ZaiBusinessClass = 'busy' | 'window-exhausted' | 'account-problem' | 'content-refused';

/** Shape of a failure's business `code`, for structured failure logs. */
export type ZaiCodeKind = 'four-digit' | 'other-string' | 'other-number' | 'other' | 'none';

const BUSY_CLASS = 'busy' as const;
const WINDOW_EXHAUSTED_CLASS = 'window-exhausted' as const;
const CONTENT_REFUSED_CLASS = 'content-refused' as const;
const ACCOUNT_PROBLEM_CLASS = 'account-problem' as const;

const BUSY_CODES = new Set([1302, 1305, 1313]);
const WINDOW_EXHAUSTED_CODES = new Set([1308, 1310, 1316, 1317, 1318, 1319, 1320, 1321]);
const ACCOUNT_PROBLEM_CODES = new Set([1113, 1309]);
const CONTENT_REFUSED_CODES = new Set([1301]);

/** Bound on how many links of the wrapper chain the classifier will read. */
const MAX_UNWRAP_HOPS = 5;

/**
 * The next link beneath an error: a RetryError-shaped `lastError` (production
 * errors arrive wrapped), otherwise an Error's standard `cause`. Uses a
 * structural check so common-types stays free of worker-service imports.
 */
function unwrapOnce(error: unknown): unknown {
  if (error instanceof Error) {
    if ('lastError' in error && (error as { lastError?: unknown }).lastError !== undefined) {
      return (error as { lastError?: unknown }).lastError;
    }
    return error.cause;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Accept a business code only when it is exactly four digits. Numbers are
 * stringified (safe: `value` is narrowed to number); objects never reach
 * String(), so an object-valued field can't produce a misleading match.
 */
function fourDigitCode(value: unknown): number | null {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'number') {
    text = String(value);
  } else {
    return null;
  }
  return /^\d{4}$/.test(text) ? Number(text) : null;
}

/** A four-digit business code and whether it was read from a structured field. */
interface LinkCodeCandidate {
  code: number;
  /**
   * True for `code` or `error.code` (a structured field); false for a token read
   * out of message or string text. Only a field may yield account-problem.
   */
  fromField: boolean;
}

/**
 * Candidate codes per link. Structured fields (`code`, `error.code`, both
 * `fromField: true`) are read first; message `"code":` tokens (`fromField:
 * false`; an Error's message, or a string link) only when the link has no
 * structured four-digit code. Only exactly four-digit candidates are kept.
 * Precedence and the field-only account-problem rule: see classifyLink. These
 * reads apply to any object link, so the classifier assumes it is only called
 * on z.ai failures (a non-z.ai 4-digit numeric `code` would be read).
 */
function codesOfLink(link: unknown): LinkCodeCandidate[] {
  if (typeof link === 'string') {
    return codesFromMessage(link);
  }
  if (!isRecord(link)) {
    return [];
  }
  const candidates: LinkCodeCandidate[] = [];
  const direct = fourDigitCode(link.code);
  if (direct !== null) {
    candidates.push({ code: direct, fromField: true });
  }
  const body = link.error;
  const nested = fourDigitCode(isRecord(body) ? body.code : undefined);
  if (nested !== null) {
    candidates.push({ code: nested, fromField: true });
  }
  if (candidates.length > 0) {
    return candidates;
  }
  return link instanceof Error ? codesFromMessage(link.message) : [];
}

/**
 * Message-shape fallback. Anchored to the `"code":` field so unrelated
 * numbers can't false-match; the digit boundary means a longer code yields
 * no candidate (no reaction) rather than its 4-digit prefix.
 */
function codesFromMessage(message: string): LinkCodeCandidate[] {
  return Array.from(message.matchAll(/"code"\s*:\s*"?(\d{4})(?!\d)"?/g), match => ({
    code: Number(match[1]),
    fromField: false,
  }));
}

/**
 * Severity rank across classes. Durable plan-state signals (account problems,
 * window exhaustion) must outrank transient ones: a busy code on an outer
 * wrapper must not hide the exhausted or arrears code of the SDK error beneath
 * it, or callers keep retrying into a closed window.
 */
const CLASS_RANK: Record<ZaiBusinessClass, number> = {
  [CONTENT_REFUSED_CLASS]: 0,
  [BUSY_CLASS]: 1,
  [WINDOW_EXHAUSTED_CLASS]: 2,
  [ACCOUNT_PROBLEM_CLASS]: 3,
};

/**
 * The more severe (CLASS_RANK) of two classes; a null side yields the other.
 * The one precedence rule, used within a link (classifyLink) and across links
 * (classifyZaiBusinessError).
 */
function higherRankedClass(
  a: ZaiBusinessClass | null,
  b: ZaiBusinessClass | null
): ZaiBusinessClass | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return CLASS_RANK[b] > CLASS_RANK[a] ? b : a;
}

function classifyCode(code: number): ZaiBusinessClass | null {
  if (BUSY_CODES.has(code)) {
    return BUSY_CLASS;
  }
  if (WINDOW_EXHAUSTED_CODES.has(code)) {
    return WINDOW_EXHAUSTED_CLASS;
  }
  if (ACCOUNT_PROBLEM_CODES.has(code)) {
    return ACCOUNT_PROBLEM_CLASS;
  }
  if (CONTENT_REFUSED_CODES.has(code)) {
    return CONTENT_REFUSED_CLASS;
  }
  return null;
}

/**
 * The most severe class among one link's candidates (see codesOfLink), by
 * CLASS_RANK. Every candidate is classified: a candidate that maps to no class
 * is skipped, and an earlier lower-ranked candidate does not hide a later
 * higher-ranked one. An account-problem candidate counts only when it came from
 * a structured field; one found in message or string text is skipped exactly
 * like an unmapped code. Null if no candidate classifies.
 */
function classifyLink(link: unknown): ZaiBusinessClass | null {
  let best: ZaiBusinessClass | null = null;
  for (const candidate of codesOfLink(link)) {
    const businessClass = classifyCode(candidate.code);
    if (businessClass === ACCOUNT_PROBLEM_CLASS && !candidate.fromField) {
      continue;
    }
    best = higherRankedClass(best, businessClass);
  }
  return best;
}

/**
 * Classify a z.ai failure by its business code. Walks the wrapper chain
 * outermost first (RetryError-shaped `lastError`, else Error.cause), at most
 * MAX_UNWRAP_HOPS links; that hop cap also bounds a cyclic `cause` chain. Each
 * link yields its field codes, else its message tokens (see codesOfLink), and
 * the most severe class among them is that link's class (see classifyLink).
 * Every link is read, and the highest-ranked class found wins:
 * account-problem > window-exhausted > busy > content-refused (CLASS_RANK).
 * Returns early only on account-problem, since nothing outranks it. Null if
 * no candidate on any link classifies.
 */
export function classifyZaiBusinessError(error: unknown): ZaiBusinessClass | null {
  let best: ZaiBusinessClass | null = null;
  let current: unknown = error;
  for (let hop = 0; hop < MAX_UNWRAP_HOPS && current !== undefined && current !== null; hop++) {
    const businessClass = classifyLink(current);
    if (businessClass === ACCOUNT_PROBLEM_CLASS) {
      return businessClass;
    }
    best = higherRankedClass(best, businessClass);
    current = unwrapOnce(current);
  }
  return best;
}

function codeShape(value: unknown): Exclude<ZaiCodeKind, 'none'> {
  if (fourDigitCode(value) !== null) {
    return 'four-digit';
  }
  if (typeof value === 'string') {
    return 'other-string';
  }
  if (typeof value === 'number') {
    return 'other-number';
  }
  // Booleans, objects and the like: a shape with no string or number value to report.
  return 'other';
}

/** A link's business code: its `code`, else its `error.code`; undefined if neither is set (null counts as unset). */
function firstLinkCode(link: Record<string, unknown>): unknown {
  if (link.code !== undefined && link.code !== null) {
    return link.code;
  }
  return isRecord(link.error) ? (link.error.code ?? undefined) : undefined;
}

/**
 * What the walked chain exposes for the failure logs (unclassified and account-problem): the first
 * numeric HTTP `status` on any link, and the shape of the first defined `code`
 * (see firstLinkCode) on any link. Same walk as classifyZaiBusinessError.
 * Returns the numeric HTTP status and the shape of the business code, never the code's value.
 */
export function describeZaiFailureChain(error: unknown): {
  status: number | undefined;
  codeKind: ZaiCodeKind;
} {
  let status: number | undefined;
  let codeKind: ZaiCodeKind | undefined;
  let current: unknown = error;
  for (let hop = 0; hop < MAX_UNWRAP_HOPS && isRecord(current); hop++) {
    if (status === undefined && typeof current.status === 'number') {
      status = current.status;
    }
    const linkCode = codeKind === undefined ? firstLinkCode(current) : undefined;
    if (linkCode !== undefined) {
      codeKind = codeShape(linkCode);
    }
    current = unwrapOnce(current);
  }
  return { status, codeKind: codeKind ?? 'none' };
}
