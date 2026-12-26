/**
 * Scheduled settlement for deferred PluralKit-missing user rows.
 *
 * When opportunistic sync or live deletes defer a missing user row, it records
 * `message_metadata.proxyRepostDeferral`. This sweep re-judges those rows
 * without needing a Discord snapshot: moving reposted rows to their webhook
 * copy, forgetting definitively-deleted rows immediately, and forgetting rows
 * that remain unanswered after `PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS`.
 *
 * Pinned in `deferredReposts.test.ts` and `deferredReposts.component.test.ts`.
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type ProxyRepostDeferral } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { snowflakeToMs } from '@tzurot/common-types/utils/snowflakeTime';
import { forgetDeletedMessages } from './forgetDeletedMessages.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import {
  clearProxyRepostDeferrals,
  findDeferredRepostRows,
  type DeferredRepostRow,
} from './messageMetadataMerge.js';
import { isMovedUserRow } from './movedUserRow.js';
import { parseProxyRepostDeferral, pruneDeferredCandidates } from './proxyRepostDeferralStore.js';
import { moveRowsToCopy, type RateLimitState, type SettledCopies } from './proxyReposts.js';

const logger = createLogger('deferred-reposts');

export interface SettleDeferredDeps {
  prisma: PrismaClient;
  lookup: ProxyMessageLookup;
  settled: SettledCopies;
  rateLimit?: RateLimitState;
  editHooks?: ConversationSyncEditHooks;
  now?: number;
}

export interface SettleDeferredRepostsResult {
  scanned: number;
  kept: number;
  forgotten: number;
  stillDeferred: number;
  cleared: number;
}

interface RepostMatch {
  copyId: string;
  originalId: string;
}

const BUDGET_EXHAUSTED = 'budget-exhausted' as const;

type CopyAskOutcome =
  | { kind: 'settled'; originalId: string | null; exact: boolean }
  | { kind: 'undecided' }
  | { kind: typeof BUDGET_EXHAUSTED };

type OriginalAskOutcome =
  | { kind: 'found'; copyId: string; originalId: string }
  | { kind: 'undecided' }
  | { kind: typeof BUDGET_EXHAUSTED };

/** Per-sweep lookup budget, memoization, and shared 429 cooldown tracker. */
class SweepLookups {
  calls = 0;
  private rateLimited = false;
  private readonly copyAnswers = new Map<string, CopyAskOutcome>();
  private readonly originalAnswers = new Map<string, OriginalAskOutcome>();

  constructor(
    private readonly deps: Pick<SettleDeferredDeps, 'lookup' | 'settled' | 'rateLimit'>,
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

function newestValidDiscordId(ids: readonly string[]): string | null {
  let newest: bigint | null = null;
  for (const id of ids) {
    if (isValidDiscordId(id)) {
      const value = BigInt(id);
      if (newest === null || value > newest) {
        newest = value;
      }
    }
  }
  return newest === null ? null : newest.toString();
}

function readDeferralOrFallback(row: DeferredRepostRow): ProxyRepostDeferral {
  return (
    parseProxyRepostDeferral(row.messageMetadata) ?? {
      deferredAt: row.createdAt.toISOString(),
      candidateCopyIds: [],
      copyMayFollow: true,
    }
  );
}

function wasMovedAfterDeferral(row: DeferredRepostRow, deferral: ProxyRepostDeferral): boolean {
  if (deferral.deferredMessageId !== undefined) {
    return row.discordMessageId[0] !== deferral.deferredMessageId;
  }
  return isMovedUserRow({ role: MessageRole.User, discordMessageId: row.discordMessageId });
}

async function judgeCandidates(
  row: DeferredRepostRow,
  candidateCopyIds: readonly string[],
  lookups: SweepLookups
): Promise<{
  matched: RepostMatch | null;
  undecided: boolean;
  budgetExhausted: boolean;
  ruledOutIds: string[];
}> {
  let undecided = false;
  let budgetExhausted = false;
  const ruledOutIds: string[] = [];

  for (const copyId of candidateCopyIds) {
    const outcome = await lookups.askCopy(copyId);
    if (outcome.kind === BUDGET_EXHAUSTED) {
      budgetExhausted = true;
      break;
    }
    if (outcome.kind === 'undecided') {
      undecided = true;
      continue;
    }
    const { originalId, exact } = outcome;
    if (
      originalId === null ||
      !row.discordMessageId.includes(originalId) ||
      row.discordMessageId.includes(copyId)
    ) {
      ruledOutIds.push(copyId);
      continue;
    }
    if (exact) {
      return {
        matched: { copyId, originalId },
        undecided,
        budgetExhausted: false,
        ruledOutIds,
      };
    }
    undecided = true;
  }

  return { matched: null, undecided, budgetExhausted, ruledOutIds };
}

async function judgeByOriginal(
  row: DeferredRepostRow,
  lookups: SweepLookups,
  settled: SettledCopies
): Promise<{ matched: RepostMatch | null; undecided: boolean; budgetExhausted: boolean }> {
  const originalId = newestValidDiscordId(row.discordMessageId);
  if (originalId === null) {
    return { matched: null, undecided: true, budgetExhausted: false };
  }
  const outcome = await lookups.askOriginal(originalId);
  if (outcome.kind === BUDGET_EXHAUSTED) {
    return { matched: null, undecided: true, budgetExhausted: true };
  }
  if (
    outcome.kind === 'found' &&
    row.discordMessageId.includes(outcome.originalId) &&
    isValidDiscordId(outcome.copyId) &&
    outcome.copyId !== outcome.originalId &&
    !row.discordMessageId.includes(outcome.copyId)
  ) {
    settled.set(outcome.copyId, { originalId: outcome.originalId });
    return {
      matched: { copyId: outcome.copyId, originalId: outcome.originalId },
      undecided: false,
      budgetExhausted: false,
    };
  }
  return { matched: null, undecided: true, budgetExhausted: false };
}

type RowSettlement = 'cleared' | 'kept' | 'gone' | typeof BUDGET_EXHAUSTED | 'still-deferred';

async function settleRow(
  row: DeferredRepostRow,
  lookups: SweepLookups,
  deps: SettleDeferredDeps,
  now: number
): Promise<RowSettlement> {
  const deferral = readDeferralOrFallback(row);
  if (wasMovedAfterDeferral(row, deferral)) {
    return 'cleared';
  }

  const pastAgeLimit =
    now - Date.parse(deferral.deferredAt) >= PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS;
  const candidateOutcome = await judgeCandidates(row, deferral.candidateCopyIds, lookups);
  let matched = candidateOutcome.matched;
  let undecided = candidateOutcome.undecided;
  let budgetExhausted = candidateOutcome.budgetExhausted;

  if (
    matched === null &&
    !budgetExhausted &&
    (deferral.copyMayFollow || deferral.candidateCopyIds.length === 0)
  ) {
    const originalOutcome = await judgeByOriginal(row, lookups, deps.settled);
    matched = originalOutcome.matched;
    undecided = undecided || originalOutcome.undecided;
    budgetExhausted = originalOutcome.budgetExhausted;
  }

  if (matched !== null) {
    try {
      await moveRowsToCopy(deps.prisma, {
        channelId: row.channelId,
        originalId: matched.originalId,
        copyId: matched.copyId,
      });
      return 'kept';
    } catch (err) {
      logger.error(
        { err, channelId: row.channelId, messageId: row.id },
        'Failed to move deferred reposted message'
      );
      return 'still-deferred';
    }
  }
  if (budgetExhausted) {
    return BUDGET_EXHAUSTED;
  }
  if (!undecided && !deferral.copyMayFollow) {
    return 'gone';
  }
  if (pastAgeLimit) {
    return 'gone';
  }
  if (candidateOutcome.ruledOutIds.length > 0) {
    try {
      await pruneDeferredCandidates(deps.prisma, {
        rowId: row.id,
        ruledOutIds: candidateOutcome.ruledOutIds,
        expectedFirstMessageId: deferral.deferredMessageId,
      });
    } catch (err) {
      logger.warn(
        { err, messageId: row.id },
        'Failed to prune ruled-out deferred candidate copy ids'
      );
    }
  }
  return 'still-deferred';
}

/**
 * Re-judge up to `PROXY_REPOST.DEFERRED_SWEEP_BATCH_SIZE` deferred user rows
 * oldest-first, keeping reposted rows, clearing rows already moved since
 * deferral, and forgetting rows ruled deleted or past the settlement age limit.
 */
export async function settleDeferredUserRows(
  deps: SettleDeferredDeps
): Promise<SettleDeferredRepostsResult> {
  const now = deps.now ?? Date.now();
  const rows = await findDeferredRepostRows(deps.prisma, PROXY_REPOST.DEFERRED_SWEEP_BATCH_SIZE);
  const scanned = rows.length;
  if (scanned === 0) {
    return { scanned: 0, kept: 0, forgotten: 0, stillDeferred: 0, cleared: 0 };
  }

  const lookups = new SweepLookups(deps, now);
  const alreadyMovedIds: string[] = [];
  const goneIds: string[] = [];
  let kept = 0;
  let stillDeferred = 0;
  let cleared = 0;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const outcome = await settleRow(row, lookups, deps, now);
    if (outcome === 'cleared') {
      alreadyMovedIds.push(row.id);
      cleared++;
    } else if (outcome === 'kept') {
      kept++;
    } else if (outcome === 'gone') {
      goneIds.push(row.id);
    } else if (outcome === BUDGET_EXHAUSTED) {
      stillDeferred += rows.length - index;
      break;
    } else {
      stillDeferred++;
    }
  }

  if (alreadyMovedIds.length > 0) {
    await clearProxyRepostDeferrals(deps.prisma, alreadyMovedIds);
  }

  let forgotten = 0;
  for (let i = 0; i < goneIds.length; i += SYNC_LIMITS.MAX_MESSAGE_BATCH) {
    const batch = goneIds.slice(i, i + SYNC_LIMITS.MAX_MESSAGE_BATCH);
    forgotten += await forgetDeletedMessages(deps.prisma, batch, [], deps.editHooks);
  }

  const result: SettleDeferredRepostsResult = {
    scanned,
    kept,
    forgotten,
    stillDeferred,
    cleared,
  };
  logger.info({ ...result, lookups: lookups.calls }, 'Settled deferred proxy-repost rows');
  return result;
}
