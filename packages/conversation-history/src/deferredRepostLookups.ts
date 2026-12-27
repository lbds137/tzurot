/**
 * Per-sweep PluralKit lookup budget, memoization, and 429 cooldown tracker
 * for `settleDeferredUserRows`.
 *
 * Pinned in `deferredRepostLookups.test.ts` and `deferredReposts.test.ts`.
 */

import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { snowflakeToMs } from '@tzurot/common-types/utils/snowflakeTime';
import { type RateLimitState, type SettledCopies } from './proxyReposts.js';

const logger = createLogger('deferred-reposts');

export const BUDGET_EXHAUSTED = 'budget-exhausted' as const;

export type CopyAskOutcome =
  | { kind: 'settled'; originalId: string | null; exact: boolean }
  | { kind: 'undecided' }
  | { kind: typeof BUDGET_EXHAUSTED };

export type OriginalAskOutcome =
  | { kind: 'found'; copyId: string; originalId: string }
  | { kind: 'undecided' }
  | { kind: typeof BUDGET_EXHAUSTED };

export interface SweepLookupDeps {
  lookup: ProxyMessageLookup;
  settled: SettledCopies;
  rateLimit?: RateLimitState;
}

/**
 * Per-sweep lookup budget, memoization, and shared 429 cooldown tracker.
 *
 * Intentionally distinguishes PluralKit 429 cooldown from the local lookup cap:
 * - A 429 cooldown yields `{ kind: 'undecided' }` so rows at
 *   `>= PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS` still settle to `'gone'` under
 *   the 24h unanswered rule (PluralKit being rate-limited at 24h is still no
 *   answer from PluralKit).
 * - Reaching `PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS` yields
 *   `{ kind: BUDGET_EXHAUSTED }`, which is our own local per-sweep cap so rows
 *   queued behind earlier rows wait for the next sweep rather than being
 *   forgotten without a lookup (except when the single head row is itself
 *   `>= 24h` and made zero pruning progress).
 */
export class SweepLookups {
  calls = 0;
  private rateLimited = false;
  private readonly copyAnswers = new Map<string, CopyAskOutcome>();
  private readonly originalAnswers = new Map<string, OriginalAskOutcome>();

  constructor(
    private readonly deps: SweepLookupDeps,
    private readonly now: number
  ) {}

  private isRateLimited(): boolean {
    return (
      this.rateLimited ||
      (this.deps.rateLimit !== undefined && this.now < this.deps.rateLimit.until)
    );
  }

  private markRateLimited(): void {
    this.rateLimited = true;
    if (this.deps.rateLimit !== undefined) {
      this.deps.rateLimit.until = this.now + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS;
    }
  }

  async askCopy(copyId: string): Promise<CopyAskOutcome> {
    const remembered = this.deps.settled.get(copyId);
    if (remembered !== null) {
      return { kind: 'settled', originalId: remembered.originalId, exact: true };
    }
    const memoized = this.copyAnswers.get(copyId);
    if (memoized !== undefined) {
      return memoized;
    }
    if (this.isRateLimited()) {
      return { kind: 'undecided' };
    }
    if (this.calls >= PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS) {
      return { kind: BUDGET_EXHAUSTED };
    }
    this.calls++;
    const outcome = await this.fetchCopy(copyId);
    this.copyAnswers.set(copyId, outcome);
    return outcome;
  }

  private async fetchCopy(copyId: string): Promise<CopyAskOutcome> {
    try {
      const result = await this.deps.lookup(copyId);
      if (result.kind === 'found') {
        const exact = result.copyId === copyId;
        if (exact) {
          this.deps.settled.set(copyId, { originalId: result.originalId });
        }
        return { kind: 'settled', originalId: result.originalId, exact };
      }
      if (result.kind === 'unavailable') {
        if (result.rateLimited) {
          this.markRateLimited();
        }
        return { kind: 'undecided' };
      }
      const age = this.now - snowflakeToMs(BigInt(copyId));
      if (age >= PROXY_REPOST.LOOKUP_GRACE_MS) {
        this.deps.settled.set(copyId, { originalId: null });
        return { kind: 'settled', originalId: null, exact: true };
      }
      return { kind: 'undecided' };
    } catch (err) {
      logger.warn({ err, copyId }, 'Deferred sweep candidate lookup failed');
      return { kind: 'undecided' };
    }
  }

  async askOriginal(originalId: string): Promise<OriginalAskOutcome> {
    const memoized = this.originalAnswers.get(originalId);
    if (memoized !== undefined) {
      return memoized;
    }
    if (this.isRateLimited()) {
      return { kind: 'undecided' };
    }
    if (this.calls >= PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS) {
      return { kind: BUDGET_EXHAUSTED };
    }
    this.calls++;
    const outcome = await this.fetchOriginal(originalId);
    this.originalAnswers.set(originalId, outcome);
    return outcome;
  }

  private async fetchOriginal(originalId: string): Promise<OriginalAskOutcome> {
    try {
      const result = await this.deps.lookup(originalId);
      if (result.kind === 'found') {
        return { kind: 'found', copyId: result.copyId, originalId: result.originalId };
      }
      if (result.kind === 'unavailable' && result.rateLimited) {
        this.markRateLimited();
      }
      return { kind: 'undecided' };
    } catch (err) {
      logger.warn({ err, originalId }, 'Deferred sweep original-id lookup failed');
      return { kind: 'undecided' };
    }
  }
}
