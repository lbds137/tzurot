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
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type ProxyRepostDeferral } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { BUDGET_EXHAUSTED, SweepLookups } from './deferredRepostLookups.js';
import { forgetDeletedMessages } from './forgetDeletedMessages.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import {
  clearProxyRepostDeferrals,
  findDeferredRepostRows,
  type DeferredRepostRow,
} from './messageMetadataMerge.js';
import { parseProxyRepostDeferral, updateDeferredAfterSweep } from './proxyRepostDeferralStore.js';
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
  return (
    deferral.deferredMessageId !== undefined &&
    row.discordMessageId[0] !== deferral.deferredMessageId
  );
}

type CandidateJudgment =
  | { match: RepostMatch }
  | { match: null; undecided: boolean; budgetExhausted: boolean; ruledOutIds: string[] };

async function judgeCandidates(
  row: DeferredRepostRow,
  candidateCopyIds: readonly string[],
  lookups: SweepLookups
): Promise<CandidateJudgment> {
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
      return { match: { copyId, originalId } };
    }
    undecided = true;
  }

  return { match: null, undecided, budgetExhausted, ruledOutIds };
}

type OriginalJudgment = RepostMatch | typeof BUDGET_EXHAUSTED | null;

async function judgeByOriginal(
  row: DeferredRepostRow,
  lookups: SweepLookups,
  settled: SettledCopies
): Promise<OriginalJudgment> {
  const originalId = newestValidDiscordId(row.discordMessageId);
  if (originalId === null) {
    return null;
  }
  const outcome = await lookups.askOriginal(originalId);
  if (outcome.kind === BUDGET_EXHAUSTED) {
    return BUDGET_EXHAUSTED;
  }
  if (
    outcome.kind === 'found' &&
    row.discordMessageId.includes(outcome.originalId) &&
    isValidDiscordId(outcome.copyId) &&
    !row.discordMessageId.includes(outcome.copyId)
  ) {
    settled.set(outcome.copyId, { originalId: outcome.originalId });
    return { copyId: outcome.copyId, originalId: outcome.originalId };
  }
  return null;
}

async function tryUpdateDeferredAfterSweep(
  prisma: PrismaClient,
  rowId: string,
  ruledOutIds: readonly string[],
  checkedAt: string | undefined,
  expectedFirstMessageId: string | undefined
): Promise<void> {
  if (ruledOutIds.length === 0 && checkedAt === undefined) {
    return;
  }
  try {
    await updateDeferredAfterSweep(prisma, {
      rowId,
      ruledOutIds,
      checkedAt,
      expectedFirstMessageId,
    });
  } catch (err) {
    logger.warn({ err, messageId: rowId }, 'Failed to update deferred proxy-repost metadata');
  }
}

type RowSettlement =
  | { kind: 'cleared' }
  | { kind: 'already-moved'; originalId: string }
  | { kind: 'kept'; originalId: string }
  | { kind: 'gone'; expectedFirstMessageId: string | undefined }
  | typeof BUDGET_EXHAUSTED
  | null;

async function moveMatchedRow(
  row: DeferredRepostRow,
  match: RepostMatch,
  prisma: PrismaClient
): Promise<RowSettlement> {
  try {
    const moved = await moveRowsToCopy(prisma, {
      channelId: row.channelId,
      originalId: match.originalId,
      copyId: match.copyId,
    });
    return moved > 0
      ? { kind: 'kept', originalId: match.originalId }
      : { kind: 'already-moved', originalId: match.originalId };
  } catch (err) {
    logger.error(
      { err, channelId: row.channelId, messageId: row.id },
      'Failed to move deferred reposted message'
    );
    return null;
  }
}

/**
 * Judge one deferred row in sweep order.
 *
 * Intentionally treats PluralKit 429 cooldown differently from our local
 * per-sweep lookup cap (`BUDGET_EXHAUSTED`):
 * - Under a 429 cooldown `SweepLookups` returns `'undecided'`, so a row at
 *   `>= PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS` still settles to `'gone'`
 *   (PluralKit being rate-limited at 24h is still no answer from PluralKit).
 * - Under `BUDGET_EXHAUSTED`, rows behind earlier rows (`!isFirstRow`) wait
 *   for the next sweep rather than being forgotten without a lookup. Only the
 *   head row (`isFirstRow`) at `>= 24h` that made zero pruning progress settles
 *   to `'gone'` so a row with more candidates than the per-sweep budget cannot
 *   block the queue indefinitely; when lookups ran or pruning progress was made,
 *   ruled-out candidates and `lastCheckedAt` are persisted before returning.
 */
async function settleRow(
  row: DeferredRepostRow,
  isFirstRow: boolean,
  lookups: SweepLookups,
  deps: SettleDeferredDeps,
  now: number
): Promise<RowSettlement> {
  const deferral = readDeferralOrFallback(row);
  if (wasMovedAfterDeferral(row, deferral)) {
    return { kind: 'cleared' };
  }

  const callsBefore = lookups.calls;
  const pastAgeLimit =
    now - Date.parse(deferral.deferredAt) >= PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS;
  const candidateOutcome = await judgeCandidates(row, deferral.candidateCopyIds, lookups);
  if (candidateOutcome.match !== null) {
    return moveMatchedRow(row, candidateOutcome.match, deps.prisma);
  }

  let { undecided, budgetExhausted } = candidateOutcome;
  if (!budgetExhausted && deferral.copyMayFollow) {
    const originalOutcome = await judgeByOriginal(row, lookups, deps.settled);
    if (originalOutcome !== null && originalOutcome !== BUDGET_EXHAUSTED) {
      return moveMatchedRow(row, originalOutcome, deps.prisma);
    }
    undecided = true;
    budgetExhausted = originalOutcome === BUDGET_EXHAUSTED;
  }

  const expectedFirstMessageId = deferral.deferredMessageId ?? row.discordMessageId[0];
  const checkedAt = lookups.calls > callsBefore ? new Date(now).toISOString() : undefined;
  if (budgetExhausted) {
    if (isFirstRow && pastAgeLimit && candidateOutcome.ruledOutIds.length === 0) {
      return { kind: 'gone', expectedFirstMessageId };
    }
    await tryUpdateDeferredAfterSweep(
      deps.prisma,
      row.id,
      candidateOutcome.ruledOutIds,
      checkedAt,
      expectedFirstMessageId
    );
    return BUDGET_EXHAUSTED;
  }
  if ((!undecided && !deferral.copyMayFollow) || pastAgeLimit) {
    return { kind: 'gone', expectedFirstMessageId };
  }
  await tryUpdateDeferredAfterSweep(
    deps.prisma,
    row.id,
    candidateOutcome.ruledOutIds,
    checkedAt,
    expectedFirstMessageId
  );
  return null;
}

function recordMovedIds(
  movedChannelMessageIds: Set<string>,
  row: DeferredRepostRow,
  originalId: string
): void {
  for (const id of [...row.discordMessageId, originalId]) {
    if (isValidDiscordId(id)) {
      movedChannelMessageIds.add(`${row.channelId}:${id}`);
    }
  }
}

/**
 * Re-judge up to `PROXY_REPOST.DEFERRED_SWEEP_BATCH_SIZE` deferred user rows
 * least-recently-checked then oldest-first, keeping reposted rows, clearing rows
 * already moved since deferral, and forgetting rows ruled deleted or past the
 * settlement age limit.
 *
 * Backlog latency note: each hourly sweep is capped at
 * `PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS` (10) PluralKit calls and checks
 * never-checked rows (`lastCheckedAt` absent) ahead of previously-checked rows.
 * Under normal traffic every row cycles through and settles at 24h; under a
 * sustained inflow of `>= 10` new deferrals per hour or a prolonged non-429
 * PluralKit outage, already-checked rows past 24h wait extra sweeps until
 * newer unchecked rows cycle through.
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
  const movedChannelMessageIds = new Set<string>();
  const alreadyMovedIds: string[] = [];
  const goneIds: string[] = [];
  const expectedDeferralFirstId = new Map<string, string | undefined>();
  let kept = 0;
  let stillDeferred = 0;
  let cleared = 0;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row.discordMessageId.some(id => movedChannelMessageIds.has(`${row.channelId}:${id}`))) {
      cleared++;
      continue;
    }
    const outcome = await settleRow(row, index === 0, lookups, deps, now);
    if (outcome === null) {
      stillDeferred++;
    } else if (outcome === BUDGET_EXHAUSTED) {
      stillDeferred += rows.length - index;
      break;
    } else if (outcome.kind === 'cleared') {
      alreadyMovedIds.push(row.id);
      cleared++;
    } else if (outcome.kind === 'already-moved') {
      recordMovedIds(movedChannelMessageIds, row, outcome.originalId);
      cleared++;
    } else if (outcome.kind === 'kept') {
      recordMovedIds(movedChannelMessageIds, row, outcome.originalId);
      kept++;
    } else {
      goneIds.push(row.id);
      expectedDeferralFirstId.set(row.id, outcome.expectedFirstMessageId);
    }
  }

  if (alreadyMovedIds.length > 0) {
    await clearProxyRepostDeferrals(deps.prisma, alreadyMovedIds);
  }

  let forgotten = 0;
  for (let i = 0; i < goneIds.length; i += SYNC_LIMITS.MAX_MESSAGE_BATCH) {
    const batch = goneIds.slice(i, i + SYNC_LIMITS.MAX_MESSAGE_BATCH);
    forgotten += await forgetDeletedMessages(deps.prisma, batch, [], deps.editHooks, {
      expectedDeferralFirstId,
    });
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
