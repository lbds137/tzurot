/**
 * Pgvector Channel Scoping
 * Waterfall query strategy for channel-scoped memory retrieval
 */

import { AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import { filterValidDiscordIds } from '@tzurot/common-types/constants/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { MemoryQueryOptions, PgvectorMemoryDocument } from './PgvectorTypes.js';

const logger = createLogger('PgvectorChannelScoping');

/** Callback type for the underlying memory query function */
export type QueryMemoriesFn = (
  query: string,
  options: MemoryQueryOptions
) => Promise<PgvectorMemoryDocument[]>;

/**
 * Collapse documents that share a memory id, keeping the first occurrence.
 *
 * Documents whose metadata carries no id cannot be keyed and are passed
 * through untouched. Pinned by the `duplicate suppression` tests.
 */
function dedupeById(documents: PgvectorMemoryDocument[]): PgvectorMemoryDocument[] {
  const seenIds = new Set<string>();
  const deduped: PgvectorMemoryDocument[] = [];

  for (const doc of documents) {
    const id = doc.metadata?.id as string | null | undefined;
    if (id === undefined || id === null) {
      deduped.push(doc);
      continue;
    }
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    deduped.push(doc);
  }

  return deduped;
}

/**
 * Base channel-pass budget for a total retrieval limit: `floor(totalLimit * ratio)`,
 * floored at 1 so a small limit with a fractional ratio still yields one
 * channel-scoped slot. Single source of the formula for both the waterfall's
 * own ratio path and callers computing a `channelBudgetOverride` from the BASE
 * limit while over-fetching (MemoryRetriever) — the caller passes an
 * already-clamped ratio when it has one.
 */
export function channelBudgetBaseLimit(totalLimit: number, ratio?: number): number {
  return Math.max(1, Math.floor(totalLimit * (ratio ?? AI_DEFAULTS.CHANNEL_MEMORY_BUDGET_RATIO)));
}

/**
 * Query memories with channel scoping using the "waterfall" method
 *
 * When channelIds are provided, this method:
 * 1. First queries memories from the specified channels (up to channelBudgetRatio of limit)
 * 2. Then backfills with global semantic search (excluding already-found IDs)
 * 3. Returns the union deduplicated by memory id, channel-scoped memories first
 *
 * This ensures users get relevant channel-specific context when they reference
 * channels (e.g., "remember what we talked about in #gaming") while still
 * including semantically relevant memories from other contexts.
 *
 * @param queryFn - The underlying query function to delegate to
 * @param query - The search query text
 * @param options - Query options including channelIds for scoping
 * @returns Combined memories from channel-scoped and global searches,
 *          deduplicated by memory id with the channel-scoped instance kept
 */
export async function waterfallMemoryQuery(
  queryFn: QueryMemoriesFn,
  query: string,
  options: MemoryQueryOptions
): Promise<PgvectorMemoryDocument[]> {
  const totalLimit = options.limit ?? 10;
  // Clamp channelBudgetRatio to valid 0-1 range to prevent invalid budget calculations
  const rawRatio = options.channelBudgetRatio ?? AI_DEFAULTS.CHANNEL_MEMORY_BUDGET_RATIO;
  const channelBudgetRatio = Math.max(0, Math.min(1, rawRatio));

  // If no channels specified, just do a normal query
  if (!options.channelIds || options.channelIds.length === 0) {
    return queryFn(query, options);
  }

  // Validate channel IDs to prevent SQL injection (Discord snowflakes are 17-19 digit strings)
  const validChannelIds = filterValidDiscordIds(options.channelIds);
  if (validChannelIds.length === 0) {
    logger.warn(
      { originalChannelIds: options.channelIds },
      'No valid Discord channel IDs provided, falling back to global query'
    );
    return queryFn(query, { ...options, channelIds: undefined });
  }

  if (validChannelIds.length < options.channelIds.length) {
    logger.warn(
      {
        original: options.channelIds.length,
        valid: validChannelIds.length,
        filteredCount: options.channelIds.length - validChannelIds.length,
      },
      'Some channel IDs filtered out as invalid'
    );
  }

  // Ensure at least 1 channel-scoped memory when channels are specified
  // (prevents edge case where totalLimit=1, ratio=0.5 → channelBudget=0).
  // When channelBudgetOverride is provided (caller over-fetched for backfill),
  // fix the channel pass at that cap so extra slots go to global backfill.
  const channelBudget =
    options.channelBudgetOverride !== undefined
      ? Math.max(1, Math.min(totalLimit, options.channelBudgetOverride))
      : channelBudgetBaseLimit(totalLimit, channelBudgetRatio);

  logger.debug(
    {
      channelIds: validChannelIds,
      totalLimit,
      channelBudget,
      channelBudgetRatio,
    },
    'Starting waterfall query with channel scoping'
  );

  // Step 1: Query channel-scoped memories first
  let channelResults: PgvectorMemoryDocument[] = [];
  try {
    channelResults = await queryFn(query, {
      ...options,
      channelIds: validChannelIds,
      limit: channelBudget,
    });

    logger.debug(
      { channelResultCount: channelResults.length, channelBudget },
      'Channel-scoped query complete'
    );
  } catch (error) {
    logger.error(
      { err: error, channelIds: validChannelIds },
      'Channel-scoped query failed, continuing with global only'
    );
    // Continue to global query - better to return some results than none
  }

  // Step 2: Calculate remaining budget and get IDs to exclude
  const remainingBudget = totalLimit - channelResults.length;
  const excludeIds = channelResults
    .map(r => r.metadata?.id as string | null | undefined)
    .filter((id): id is string => id !== undefined && id !== null);

  // Step 3: Global semantic query with exclusion (no channel filter)
  let globalResults: PgvectorMemoryDocument[] = [];
  if (remainingBudget > 0) {
    try {
      globalResults = await queryFn(query, {
        ...options,
        channelIds: undefined, // Remove channel filter for global search
        limit: remainingBudget,
        excludeIds: excludeIds.length > 0 ? excludeIds : undefined,
      });

      logger.debug(
        { globalResultCount: globalResults.length, remainingBudget },
        'Global backfill query complete'
      );
    } catch (error) {
      logger.error({ err: error }, 'Global backfill query failed');
      // Return channel results only if global fails
    }
  }

  // Step 4: Combine results (channel-scoped first for prominence), collapsing
  // any memory returned by both passes. Each pass expands sibling chunks with
  // its own seen-id set, and excludeIds reaches only the vector WHERE clause,
  // so the same memory can arrive twice when both passes carry the same chunk
  // group.
  const combinedResults = [...channelResults, ...globalResults];
  const deduped = dedupeById(combinedResults);

  logger.info(
    {
      duplicatesDropped: combinedResults.length - deduped.length,
      totalResults: deduped.length,
      channelScoped: channelResults.length,
      globalBackfill: globalResults.length,
      channelIds: validChannelIds,
    },
    'Waterfall query complete'
  );

  return deduped;
}
