/**
 * LTM Backfill Script
 *
 * Recreates long-term memories from conversation_history for a given time range.
 * Useful when memories are lost due to infrastructure issues.
 *
 * Algorithm:
 * 1. Query conversation_history for the time range
 * 2. Group consecutive user/assistant pairs per (channelId, personalityId, personaId)
 * 3. Format as "{user}: <content>\n{assistant}: <content>" (matching LongTermMemoryService)
 * 4. Deduplicate via deterministic UUID
 * 5. Leave out pairs with a deletion record in sync_tombstones (the memory was
 *    hard-deleted); those are never embedded or written
 * 6. Refuse (unless --restore-missing) when a remaining pair is older than the
 *    deletion-record window and has no row: its deletion may have outlived the
 *    record, so a rerun could write back a deleted memory
 * 7. Generate embeddings via LocalEmbeddingService
 * 8. Insert with ON CONFLICT DO NOTHING (idempotent)
 */

import chalk from 'chalk';
import {
  type Environment,
  validateEnvironment,
  showEnvironmentBanner,
  requireProductionConfirmation,
} from '../utils/env-runner.js';
import { getPrismaForEnv } from './prisma-env.js';
import { parseDateRange, printDryRunPreview } from './backfill-cli-helpers.js';
import {
  describeError,
  findDeletedMemoryIds,
  findExistingIds,
  insertMemoryRow,
  withLocalEmbeddings,
} from './memory-row-insert.js';
import { UsageError } from '../utils/errors.js';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import { deterministicMemoryUuid } from '@tzurot/common-types/constants/memory';
import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { leavesTraceSql } from '@tzurot/common-types/services/storedTurnModeSql';

export interface BackfillOptions {
  env: Environment;
  from: string;
  to: string;
  dryRun?: boolean;
  personalityId?: string;
  force?: boolean;
  /** Also write pairs older than the deletion-record window that have no row (see the header). */
  restoreMissing?: boolean;
}

export interface ConversationRow {
  id: string;
  channel_id: string;
  guild_id: string | null;
  personality_id: string;
  persona_id: string;
  role: string;
  content: string;
  thinking_content?: string | null;
  discord_message_id: string[];
  created_at: Date;
}

/** `memories.source_system` tag for rows written by this command. */
const BACKFILL_SOURCE_SYSTEM = 'tzurot-v3';

/** Default page size for conversation history queries (bounded per 03-database.md) */
const DEFAULT_PAGE_SIZE = 10_000;

export interface MemoryPair {
  personaId: string;
  personalityId: string;
  channelId: string;
  guildId: string | null;
  userContent: string;
  assistantContent: string;
  thinkingContent?: string | null;
  userMessageIds: string[];
  assistantMessageIds: string[];
  createdAt: Date;
}

interface PageCursor {
  createdAt: Date;
  id: string;
}

interface PageQuery {
  prisma: PrismaClient;
  from: Date;
  to: Date;
  limit: number;
  cursor: PageCursor | null;
  personalityId?: string;
}

/** Fetch a single page of conversation history using composite cursor pagination */
function queryPage(opts: PageQuery): Promise<ConversationRow[]> {
  const { prisma, from, to, limit, cursor, personalityId } = opts;
  const conditions: Prisma.Sql[] = [
    Prisma.sql`created_at >= ${from}`,
    Prisma.sql`created_at < ${to}`,
    Prisma.sql`deleted_at IS NULL`,
    leavesTraceSql('message_metadata'),
  ];
  if (personalityId !== undefined) {
    conditions.push(Prisma.sql`personality_id = ${personalityId}::uuid`);
  }
  if (cursor !== null) {
    conditions.push(Prisma.sql`(created_at, id) > (${cursor.createdAt}, ${cursor.id}::uuid)`);
  }
  const where = Prisma.join(conditions, ' AND ');

  return prisma.$queryRaw<ConversationRow[]>`
    SELECT id, channel_id, guild_id, personality_id, persona_id,
           role, content, thinking_content, discord_message_id, created_at
    FROM conversation_history
    WHERE ${where}
    ORDER BY created_at ASC, id ASC
    LIMIT ${limit}
  `;
}

/** Compare strings for sort (nulls first) */
function cmp(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/**
 * Query all conversation history for the time range using paginated fetches.
 * All rows are accumulated in memory — use narrow --from/--to ranges for busy guilds
 * to avoid excessive memory usage (e.g., weeks of active data can produce 100k+ rows).
 */
export async function queryConversationHistory(
  prisma: PrismaClient,
  from: Date,
  to: Date,
  personalityId?: string,
  pageSize: number = DEFAULT_PAGE_SIZE
): Promise<ConversationRow[]> {
  const allRows: ConversationRow[] = [];
  let cursor: PageCursor | null = null;

  while (true) {
    const page = await queryPage({ prisma, from, to, limit: pageSize, cursor, personalityId });
    allRows.push(...page);

    if (page.length < pageSize) {
      break;
    }
    const last = page[page.length - 1];
    cursor = { createdAt: last.created_at, id: last.id };

    const prevLength = allRows.length - page.length;
    if (Math.floor(allRows.length / 50_000) > Math.floor(prevLength / 50_000)) {
      console.warn(
        chalk.yellow(`   ⚠ ${allRows.length} rows fetched — consider narrowing --from/--to range`)
      );
    }
  }

  // Pages are fetched in (created_at, id) order for stable cursor pagination,
  // but pairMessages needs rows grouped by conversation context.
  allRows.sort(
    (a, b) =>
      cmp(a.channel_id, b.channel_id) ||
      cmp(a.personality_id, b.personality_id) ||
      cmp(a.persona_id, b.persona_id) ||
      a.created_at.getTime() - b.created_at.getTime()
  );

  return allRows;
}

/**
 * Group consecutive user/assistant pairs.
 * Assumes one row per message (conversation_history does not chunk messages).
 * Orphan messages (e.g., two assistants in a row, or a user at end-of-stream)
 * are silently skipped — this is expected for partial conversations.
 */
export function pairMessages(rows: ConversationRow[]): MemoryPair[] {
  const pairs: MemoryPair[] = [];

  for (let i = 0; i < rows.length - 1; i++) {
    const userRow = rows[i];
    const assistantRow = rows[i + 1];

    if (userRow.role !== 'user' || assistantRow.role !== 'assistant') {
      continue;
    }
    // guild_id not checked: same channel always implies same guild.
    if (
      userRow.channel_id !== assistantRow.channel_id ||
      userRow.personality_id !== assistantRow.personality_id ||
      userRow.persona_id !== assistantRow.persona_id
    ) {
      continue;
    }

    const rawThinking = assistantRow.thinking_content;
    const thinkingContent =
      typeof rawThinking === 'string' && rawThinking.trim().length > 0 ? rawThinking : null;

    pairs.push({
      personaId: userRow.persona_id,
      personalityId: userRow.personality_id,
      channelId: userRow.channel_id,
      guildId: userRow.guild_id,
      userContent: userRow.content,
      assistantContent: assistantRow.content,
      thinkingContent,
      userMessageIds: userRow.discord_message_id,
      assistantMessageIds: assistantRow.discord_message_id,
      createdAt: assistantRow.created_at,
    });

    i++; // Consumed assistant at i+1; loop i++ will advance to i+2
  }

  return pairs;
}

/**
 * Deduplicate pairs via deterministic UUID, format as memory content.
 * First-seen pair wins on UUID collision (subsequent identical content is skipped).
 * Format must match LongTermMemoryService.ts:58 — "{user}: ...\n{assistant}: ..."
 * If the live path changes, backfill embeddings will diverge from live memories.
 */
export function deduplicatePairs(
  pairs: MemoryPair[]
): Map<string, { pair: MemoryPair; content: string }> {
  const uniquePairs = new Map<string, { pair: MemoryPair; content: string }>();
  for (const pair of pairs) {
    const content = `{user}: ${pair.userContent}\n{assistant}: ${pair.assistantContent}`;
    const id = deterministicMemoryUuid(pair.personaId, pair.personalityId, content);
    if (!uniquePairs.has(id)) {
      uniquePairs.set(id, { pair, content });
    }
  }
  return uniquePairs;
}

/** Insert a memory with embedding via raw SQL (idempotent) */
export async function insertMemory(
  prisma: PrismaClient,
  id: string,
  pair: MemoryPair,
  content: string,
  embedding: Float32Array
): Promise<boolean> {
  return insertMemoryRow(prisma, {
    id,
    personaId: pair.personaId,
    personalityId: pair.personalityId,
    content,
    embedding,
    channelId: pair.channelId,
    guildId: pair.guildId,
    messageIds: [...pair.userMessageIds, ...pair.assistantMessageIds],
    createdAt: pair.createdAt,
    sourceSystem: BACKFILL_SOURCE_SYSTEM,
    thinkingContent: pair.thinkingContent ?? null,
  });
}

/**
 * Embed and insert all unique pairs, returning stats.
 * Embeddings are generated sequentially — LocalEmbeddingService runs a
 * single ONNX model in-process and doesn't benefit from parallel calls.
 */
async function embedAndInsert(
  prisma: PrismaClient,
  uniquePairs: Map<string, { pair: MemoryPair; content: string }>
): Promise<{ inserted: number; skipped: number; failed: number }> {
  return withLocalEmbeddings(async embeddingService => {
    let inserted = 0;
    let skipped = 0;
    let failed = 0;
    let processed = 0;

    for (const [id, { pair, content }] of uniquePairs) {
      processed++;
      if (processed % 100 === 0) {
        console.log(
          chalk.dim(
            `   Progress: ${processed}/${uniquePairs.size} (${inserted} new, ${skipped} existing)`
          )
        );
      }

      try {
        const embedding = await embeddingService.getEmbedding(content);
        if (embedding === undefined) {
          console.error(chalk.red(`   Failed to generate embedding for ${id}`));
          failed++;
          continue;
        }
        const wasInserted = await insertMemory(prisma, id, pair, content, embedding);
        if (wasInserted) {
          inserted++;
        } else {
          skipped++;
        }
      } catch (error) {
        console.error(chalk.red(`   Error inserting ${id}: ${describeError(error)}`));
        failed++;
      }
    }

    return { inserted, skipped, failed };
  });
}

type UniquePairs = Map<string, { pair: MemoryPair; content: string }>;

/** Length of the deletion-record window (sync_tombstones retention), in ms. */
const RECORD_WINDOW_MS = CLEANUP_DEFAULTS.DAYS_TO_KEEP_SYNC_TOMBSTONES * 24 * 60 * 60 * 1000;

/** Drop the pairs with a deletion record. Returns the rest and how many were dropped. */
async function removeDeletedPairs(
  prisma: PrismaClient,
  uniquePairs: UniquePairs
): Promise<{ pending: UniquePairs; deleted: number }> {
  const deletedIds = await findDeletedMemoryIds(prisma, [...uniquePairs.keys()]);
  const pending: UniquePairs = new Map([...uniquePairs].filter(([id]) => !deletedIds.has(id)));
  return { pending, deleted: uniquePairs.size - pending.size };
}

/**
 * Pending pairs older than the record window with no row. A memory cannot be
 * deleted before it was made, so a younger pair always still has its record;
 * an older pair with no row may have lost its record to pruning. Identical
 * text is dated by its oldest occurrence (`deduplicatePairs` keeps the first
 * in created_at order), so a recent repeat of an old pair can be refused;
 * that errs on the safe side.
 */
async function findUncoveredPairIds(prisma: PrismaClient, pending: UniquePairs): Promise<string[]> {
  const cutoff = Date.now() - RECORD_WINDOW_MS;
  const olderIds = [...pending]
    .filter(([, { pair }]) => pair.createdAt.getTime() < cutoff)
    .map(([id]) => id);
  if (olderIds.length === 0) {
    return [];
  }
  const existing = await findExistingIds(prisma, olderIds);
  return olderIds.filter(id => !existing.has(id));
}

function uncoveredMessage(count: number): string {
  return (
    `${count} pairs are older than the ${CLEANUP_DEFAULTS.DAYS_TO_KEEP_SYNC_TOMBSTONES}-day ` +
    `deletion-record window and have no memory row, so no record can show whether they were deleted. ` +
    `Narrow --from to after the window, or pass --restore-missing to write them.`
  );
}

export async function backfillLongTermMemories(options: BackfillOptions): Promise<void> {
  const {
    env,
    from,
    to,
    dryRun = false,
    personalityId,
    force = false,
    restoreMissing = false,
  } = options;

  validateEnvironment(env);
  showEnvironmentBanner(env);

  const { fromDate, toDate } = parseDateRange(from, to);

  console.log(chalk.cyan('\n🧠 LTM Backfill'));
  console.log(chalk.dim(`   Range: ${from} → ${to}`));
  if (personalityId !== undefined) {
    console.log(chalk.dim(`   Filter: personality ${personalityId}`));
  }
  if (dryRun) {
    console.log(chalk.blue('   Mode: DRY RUN'));
  }

  const { prisma, disconnect } = await getPrismaForEnv(env);

  try {
    console.log(chalk.dim('\n   Querying conversation history...'));
    const rows = await queryConversationHistory(prisma, fromDate, toDate, personalityId);
    console.log(chalk.dim(`   Found ${rows.length} messages`));

    if (rows.length === 0) {
      console.log(chalk.yellow('\n   No messages found in range.'));
      return;
    }

    const pairs = pairMessages(rows);
    console.log(chalk.dim(`   Paired into ${pairs.length} user↔assistant exchanges`));

    if (pairs.length === 0) {
      console.log(chalk.yellow('\n   No valid user/assistant pairs found.'));
      return;
    }

    const uniquePairs = deduplicatePairs(pairs);
    const dupCount = pairs.length - uniquePairs.size;
    console.log(
      chalk.dim(`   ${uniquePairs.size} unique memories (${dupCount} duplicates skipped)`)
    );

    const { pending, deleted } = await removeDeletedPairs(prisma, uniquePairs);
    console.log(chalk.dim(`   Deleted earlier, left out: ${deleted}`));
    const uncovered = await findUncoveredPairIds(prisma, pending);
    if (uncovered.length > 0 && !restoreMissing && !dryRun) {
      throw new UsageError(uncoveredMessage(uncovered.length));
    }
    if (uncovered.length > 0 && dryRun && !restoreMissing) {
      console.log(chalk.yellow(`   ⚠ ${uncoveredMessage(uncovered.length)}`));
    }

    if (dryRun) {
      printDryRunPreview(pending);
      return;
    }
    if (pending.size === 0) {
      console.log(chalk.yellow('\n   Nothing left to insert.'));
      return;
    }

    if (env === 'prod' && !force) {
      await requireProductionConfirmation('backfill memories');
    }
    console.log(chalk.cyan(`\n   Inserting ${pending.size} memories...`));
    const { inserted, skipped, failed } = await embedAndInsert(prisma, pending);

    console.log(chalk.green(`\n✅ Backfill complete`));
    console.log(chalk.dim(`   Inserted: ${inserted}`));
    console.log(chalk.dim(`   Already existed: ${skipped}`));
    if (failed > 0) {
      console.log(chalk.yellow(`   Failed: ${failed}`));
    }
    console.log(chalk.dim(`   Total processed: ${pending.size}`));
  } finally {
    await disconnect();
  }
}
