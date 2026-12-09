/**
 * z.ai business-code classifier + free-tier reactions.
 *
 * z.ai multiplexes distinct conditions onto HTTP 429 plus a JSON `code`
 * field (verified against z.ai's own client tooling):
 *
 *   busy      1302/1305/1313        — transient concurrency/rate pressure
 *   exhausted 1308/1310/1316–1321   — the 5h or weekly window is spent;
 *                                     retrying before its reset is futile
 *   account   1113/1309             — arrears/disabled; NEVER retry into it
 *   content-refused 1301 — per-request content-safety refusal; no free-tier reaction
 *
 * The generic `parseApiError` HTTP-status classification stays authoritative
 * for retry/fallback semantics (extraction's delay path deliberately treats
 * all of these as BUSY). This module adds the free-tier REACTIONS on top:
 * window exhaustion closes admission until the window resets, and account
 * problems trip the kill switch so guest traffic stops hammering a broken
 * plan. Both are read by `ZaiFreeTierAdmission`. content-refused (1301) is
 * classified so its no-reaction is explicit (one debug line), not an
 * unknown-code accident.
 *
 * Each link's candidate business codes are its structured fields (`code`,
 * `error.code`), or, only when neither is a four-digit code, `"code":` tokens
 * in its message text; only exactly four-digit candidates count. The
 * account-problem class is read only from a structured field (`code` or
 * `error.code`), never from message or string text: its kill switch has no
 * TTL, so it must not trip on text that could embed an unrelated body. The most
 * severe class wins within a link and across the walked chain:
 * account-problem > window-exhausted > busy > content-refused.
 * Whether z.ai's body reaches the SDK in that shape, or only folded into the
 * message, is unverified; see the classifier's JSDoc.
 */

import type { Redis } from 'ioredis';
import {
  ZAI_FREE_TIER_KILL_SWITCH_KEY,
  ZAI_FREE_TIER_EXHAUSTED_KEY,
} from '@tzurot/common-types/constants/redis-keys';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { RetryError } from '../utils/retry.js';
import type { ZaiPlanMeter } from './ZaiPlanMeter.js';

const logger = createLogger('ZaiBusinessCodes');

export type ZaiBusinessClass = 'busy' | 'window-exhausted' | 'account-problem' | 'content-refused';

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

/** Fallback cooldown when neither the error nor the meter names a reset time. */
const DEFAULT_EXHAUSTED_COOLDOWN_SECONDS = 30 * 60;
/** Bound a reset-derived TTL so a bogus far-future timestamp can't wedge the tier. */
const MAX_EXHAUSTED_COOLDOWN_SECONDS = 8 * 60 * 60;

/**
 * The next link beneath an error: a RetryError's `lastError` (production
 * errors arrive wrapped), otherwise an Error's standard `cause`.
 */
function unwrapOnce(error: unknown): unknown {
  if (error instanceof RetryError) {
    return error.lastError;
  }
  if (error instanceof Error) {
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
 * on z.ai free-tier failures (a non-z.ai 4-digit numeric `code` would be read).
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
 * it, or the free tier keeps retrying into a closed window.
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

/**
 * The most severe class among one link's candidates (see codesOfLink), by
 * CLASS_RANK. Every candidate is classified: a candidate that maps to no class
 * is skipped, and an earlier lower-ranked candidate does not hide a later
 * higher-ranked one. An account-problem candidate counts only when it came from
 * a structured field; one found in message or string text is skipped exactly
 * like an unmapped code, because the kill switch has no TTL. Null if no
 * candidate classifies.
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
 * outermost first (RetryError.lastError, else Error.cause), at most
 * MAX_UNWRAP_HOPS links; that hop cap also bounds a cyclic `cause` chain. Each
 * link yields its field codes, else its message tokens (see codesOfLink), and
 * the most severe class among them is that link's class (see classifyLink).
 * Every link is read, and the highest-ranked class found wins:
 * account-problem > window-exhausted > busy > content-refused (CLASS_RANK). The
 * same higherRankedClass rule applies within a link and across links. The walk
 * returns early only on account-problem, since nothing outranks it. A link with
 * no classifiable candidate does not end the walk. Null if no candidate on any
 * link classifies.
 *
 * Ranking is by severity, not by position, so an outer wrapper's transient code
 * cannot hide an inner durable plan-state code. account-problem is recognised
 * only from a structured field (`code` or `error.code`) on a link; a 1113/1309
 * token in message or string text yields no class, because the kill switch it
 * trips has no TTL and must not fire on text that could embed an unrelated body.
 *
 * The exact wire framing of z.ai's error body is unverified (see
 * apiErrorParser.ts): the field reads follow the openai SDK's APIError shape
 * (`code`, `error.code`), and the message fallback covers bodies folded into
 * the message text.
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

/** Shape of a failure's business `code`, for the failure logs (unclassified and account-problem). */
type ZaiCodeKind = 'four-digit' | 'other-string' | 'other-number' | 'other' | 'none';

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
function describeFailureChain(error: unknown): {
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

/**
 * React to a z.ai failure on the FREE-TIER path (never called for BYOK z.ai
 * traffic — a user's own plan state is theirs). Window exhaustion closes
 * admission until the plan window resets (meter-derived when available);
 * an account problem trips the kill switch (no TTL — manual DEL after the
 * owner fixes the plan). Fail-soft: a Redis error only logs — the request's
 * own degrade path is not disturbed.
 */
export async function reactToZaiFreeTierFailure(
  redis: Redis,
  meter: ZaiPlanMeter,
  error: unknown
): Promise<void> {
  const businessClass = classifyZaiBusinessError(error);
  if (businessClass === null) {
    // Structured fields only: no error object or message text (no raw content in logs).
    const { status, codeKind } = describeFailureChain(error);
    logger.info({ status, codeKind }, 'z.ai free-tier failure carried no business code');
    return;
  }
  if (businessClass === CONTENT_REFUSED_CLASS) {
    // Deliberate no-op: a per-request safety refusal says nothing about the plan.
    logger.debug({ class: CONTENT_REFUSED_CLASS }, 'z.ai content refusal — no free-tier reaction');
    return;
  }
  try {
    if (businessClass === ACCOUNT_PROBLEM_CLASS) {
      await redis.set(ZAI_FREE_TIER_KILL_SWITCH_KEY, new Date().toISOString());
      // Status + code shape only, like the no-business-code line: the error object and code value are never logged.
      logger.error(
        { class: businessClass, ...describeFailureChain(error) },
        'z.ai account problem (arrears/disabled) — free-tier KILL SWITCH set; fix the plan then DEL zaifreeq:killswitch'
      );
      return;
    }
    if (businessClass === BUSY_CLASS) {
      logger.debug({ class: BUSY_CLASS }, 'z.ai busy — no free-tier reaction');
      return;
    }
    if (businessClass !== WINDOW_EXHAUSTED_CLASS) {
      return;
    }

    const reading = await meter.getReading();
    const msUntilReset =
      reading?.resetAt !== null && reading?.resetAt !== undefined
        ? reading.resetAt.getTime() - Date.now()
        : null;
    const ttlSeconds =
      msUntilReset !== null && msUntilReset > 0
        ? Math.min(Math.ceil(msUntilReset / 1000), MAX_EXHAUSTED_COOLDOWN_SECONDS)
        : DEFAULT_EXHAUSTED_COOLDOWN_SECONDS;
    await redis.set(ZAI_FREE_TIER_EXHAUSTED_KEY, new Date().toISOString(), 'EX', ttlSeconds);
    logger.warn(
      { ttlSeconds, resetAt: reading?.resetAt?.toISOString() },
      'z.ai plan window exhausted — free tier closed until the window resets'
    );
  } catch (redisError) {
    logger.warn({ err: redisError }, 'Failed to record z.ai free-tier failure reaction');
  }
}
