/**
 * Persistence helpers for `conversation_history.message_metadata.proxyRepostDeferral`.
 *
 * Kept separate from `proxyReposts.ts` and `deferredReposts.ts` so both
 * modules can persist/prune deferral metadata without creating a circular
 * dependency.
 */

import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  proxyRepostDeferralSchema,
  type ProxyRepostDeferral,
} from '@tzurot/common-types/types/schemas/message';
import { lockHistoryRows } from './lockHistoryRows.js';
import { mergeMessageMetadata } from './messageMetadataMerge.js';

export interface DeferralRecordEntry {
  rowId: string;
  deferral: ProxyRepostDeferral;
}

/** Whether `metadata` is a plain JSON object carrying a `proxyRepostDeferral` key (valid or corrupt). */
export function hasProxyRepostDeferralKey(metadata: unknown): boolean {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    Object.prototype.hasOwnProperty.call(metadata, 'proxyRepostDeferral')
  );
}

/** Parse `messageMetadata.proxyRepostDeferral`, returning null when absent or invalid. */
export function parseProxyRepostDeferral(metadata: unknown): ProxyRepostDeferral | null {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return null;
  }
  const parsed = proxyRepostDeferralSchema.safeParse(
    (metadata as Record<string, unknown>).proxyRepostDeferral
  );
  return parsed.success ? parsed.data : null;
}

/**
 * Merge an incoming deferral observation into an existing one:
 * - preserves the earliest `deferredAt` so repeated passes do not reset the settlement clock;
 * - preserves `existing.deferredMessageId` and `existing.lastCheckedAt` when already recorded;
 * - unions deduplicated `candidateCopyIds` capped at `PROXY_REPOST.DEFERRED_MAX_CANDIDATES`;
 * - keeps `copyMayFollow` false once any full-window pass establishes it.
 */
export function mergeProxyRepostDeferral(
  existing: ProxyRepostDeferral | null,
  incoming: ProxyRepostDeferral
): ProxyRepostDeferral {
  const seen = new Set<string>();
  const candidateCopyIds: string[] = [];
  const sources =
    existing === null
      ? [incoming.candidateCopyIds]
      : [existing.candidateCopyIds, incoming.candidateCopyIds];
  for (const list of sources) {
    for (const id of list) {
      if (candidateCopyIds.length >= PROXY_REPOST.DEFERRED_MAX_CANDIDATES) {
        break;
      }
      if (!seen.has(id)) {
        seen.add(id);
        candidateCopyIds.push(id);
      }
    }
  }

  const deferredMessageId = existing?.deferredMessageId ?? incoming.deferredMessageId;
  const lastCheckedAt = existing?.lastCheckedAt ?? incoming.lastCheckedAt;
  return {
    deferredAt: existing?.deferredAt ?? incoming.deferredAt,
    ...(deferredMessageId !== undefined && { deferredMessageId }),
    ...(lastCheckedAt !== undefined && { lastCheckedAt }),
    candidateCopyIds,
    copyMayFollow:
      existing === null ? incoming.copyMayFollow : existing.copyMayFollow && incoming.copyMayFollow,
  };
}

function deferralsEqual(a: ProxyRepostDeferral, b: ProxyRepostDeferral): boolean {
  if (
    a.deferredMessageId !== b.deferredMessageId ||
    a.lastCheckedAt !== b.lastCheckedAt ||
    a.copyMayFollow !== b.copyMayFollow ||
    a.candidateCopyIds.length !== b.candidateCopyIds.length
  ) {
    return false;
  }
  return a.candidateCopyIds.every((id, index) => id === b.candidateCopyIds[index]);
}

/**
 * Record or merge `proxyRepostDeferral` metadata on deferred user rows under
 * row locks in a single transaction. Skips rows soft-deleted or moved since
 * judgment, and skips writes when the merged deferral is unchanged.
 */
export async function recordProxyRepostDeferrals(
  prisma: PrismaClient,
  entries: readonly DeferralRecordEntry[]
): Promise<void> {
  if (entries.length === 0) {
    return;
  }

  const byRowId = new Map<string, ProxyRepostDeferral>();
  for (const { rowId, deferral } of entries) {
    const prev = byRowId.get(rowId) ?? null;
    byRowId.set(rowId, mergeProxyRepostDeferral(prev, deferral));
  }
  const sortedIds = [...byRowId.keys()].sort((a, b) => a.localeCompare(b));

  await prisma.$transaction(async tx => {
    await lockHistoryRows(tx, sortedIds);
    const rows = await tx.conversationHistory.findMany({
      where: { id: { in: sortedIds } },
      select: {
        id: true,
        deletedAt: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: sortedIds.length,
    });

    for (const row of rows) {
      if (row.deletedAt !== null) {
        continue;
      }
      const incoming = byRowId.get(row.id);
      if (incoming === undefined) {
        continue;
      }
      if (
        incoming.deferredMessageId !== undefined &&
        row.discordMessageId[0] !== incoming.deferredMessageId
      ) {
        continue;
      }
      const existing = parseProxyRepostDeferral(row.messageMetadata);
      const merged = mergeProxyRepostDeferral(existing, incoming);
      if (existing !== null && deferralsEqual(existing, merged)) {
        continue;
      }
      const status = await mergeMessageMetadata(
        tx,
        row.id,
        { proxyRepostDeferral: merged },
        { operation: 'proxy-repost-deferral' }
      );
      if (status === 'failed') {
        throw new Error(`Failed to merge proxyRepostDeferral for history row ${row.id}`);
      }
    }
  }, mainPoolTransactionOptions());
}

/**
 * Persist post-sweep progress on a still-deferred row under a row lock:
 * removes ruled-out candidate copy ids and/or stamps `lastCheckedAt` so
 * concurrent moves or newly observed candidates are not overwritten.
 * Leaves `updated_at` untouched (`bumpUpdatedAt: false`) because sweep
 * housekeeping must not win dev↔prod LWW sync over a real move or delete.
 */
export async function updateDeferredAfterSweep(
  prisma: PrismaClient,
  input: {
    rowId: string;
    ruledOutIds: readonly string[];
    checkedAt?: string;
    expectedFirstMessageId?: string;
  }
): Promise<void> {
  if (input.ruledOutIds.length === 0 && input.checkedAt === undefined) {
    return;
  }
  const ruledOutSet = new Set(input.ruledOutIds);

  await prisma.$transaction(async tx => {
    await lockHistoryRows(tx, [input.rowId]);
    const rows = await tx.conversationHistory.findMany({
      where: { id: input.rowId },
      select: {
        id: true,
        deletedAt: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 1,
    });
    const row = rows[0];
    if (row?.deletedAt !== null) {
      return;
    }
    if (
      input.expectedFirstMessageId !== undefined &&
      row.discordMessageId[0] !== input.expectedFirstMessageId
    ) {
      return;
    }
    const existing = parseProxyRepostDeferral(row.messageMetadata);
    if (existing === null) {
      return;
    }
    const remaining = existing.candidateCopyIds.filter(id => !ruledOutSet.has(id));
    const nextLastCheckedAt = input.checkedAt ?? existing.lastCheckedAt;
    if (
      remaining.length === existing.candidateCopyIds.length &&
      nextLastCheckedAt === existing.lastCheckedAt
    ) {
      return;
    }
    const updated: ProxyRepostDeferral = {
      deferredAt: existing.deferredAt,
      ...(existing.deferredMessageId !== undefined && {
        deferredMessageId: existing.deferredMessageId,
      }),
      ...(nextLastCheckedAt !== undefined && { lastCheckedAt: nextLastCheckedAt }),
      candidateCopyIds: remaining,
      copyMayFollow: existing.copyMayFollow,
    };
    const status = await mergeMessageMetadata(
      tx,
      row.id,
      { proxyRepostDeferral: updated },
      { operation: 'proxy-repost-deferral-sweep-update', bumpUpdatedAt: false }
    );
    if (status === 'failed') {
      throw new Error(`Failed to update proxyRepostDeferral for history row ${row.id}`);
    }
  }, mainPoolTransactionOptions());
}

/**
 * Re-read planned rows under `lockHistoryRows` and keep only those that are
 * still live, still carry `proxyRepostDeferral`, and still hold the expected
 * first Discord message id (when one was recorded).
 */
export async function filterLockedDeferredRows<
  T extends { id: string; discordMessageId: string[] },
>(
  tx: Pick<Prisma.TransactionClient, 'conversationHistory'>,
  rows: readonly T[],
  expectedDeferralFirstId: ReadonlyMap<string, string | undefined>
): Promise<T[]> {
  const plannedIds = rows.map(row => row.id);
  const locked = await tx.conversationHistory.findMany({
    where: { id: { in: plannedIds } },
    select: {
      id: true,
      deletedAt: true,
      discordMessageId: true,
      messageMetadata: true,
    },
    take: plannedIds.length,
  });
  const lockedById = new Map(locked.map(row => [row.id, row]));
  const liveRows: T[] = [];
  for (const row of rows) {
    const current = lockedById.get(row.id);
    if (current?.deletedAt !== null || !hasProxyRepostDeferralKey(current.messageMetadata)) {
      continue;
    }
    const expected = expectedDeferralFirstId.get(row.id);
    if (expected !== undefined && current.discordMessageId[0] !== expected) {
      continue;
    }
    liveRows.push({ ...row, discordMessageId: current.discordMessageId });
  }
  return liveRows;
}
