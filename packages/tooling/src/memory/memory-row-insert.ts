/**
 * Shared memory-row insert + local-embedding lifecycle for the memory tooling
 * commands that write `memories` rows directly (LTM backfill, conversation import).
 *
 * Both commands write the same 20-column row; only the per-row values differ
 * (channel/guild/message ids, the `source_system` tag, and optional
 * `thinking_content`). Keeping the INSERT in one place stops the two column
 * lists from drifting apart.
 */

import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LocalEmbeddingService } from '@tzurot/embeddings';

/** Every value interpolated into the memory INSERT. */
export interface MemoryRowInsert {
  id: string;
  personaId: string;
  personalityId: string;
  content: string;
  embedding: Float32Array;
  channelId: string | null;
  guildId: string | null;
  messageIds: string[];
  createdAt: Date;
  sourceSystem: string;
  thinkingContent?: string | null;
}

/**
 * Error class/code only: raw-SQL errors can echo bound parameter values
 * (memory text), so only the name and code are surfaced, never the message.
 */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${error.name} ${code}` : error.name;
  }
  return 'Unknown';
}

/** The raw-query slice of a Prisma client or transaction client (both lookups run in either). */
export type RawQueryClient = Pick<PrismaClient, '$queryRawUnsafe'>;

/** The slice of the embedding service the insert loops use. */
export type EmbeddingProvider = Pick<LocalEmbeddingService, 'getEmbedding'>;

/** Ids per lookup query, shared by both lookups: keeps each query's bound array small. */
const LOOKUP_CHUNK = 1000;

/**
 * Run `query` over `ids` in chunks of `LOOKUP_CHUNK` and concatenate the
 * matched ids. An empty `ids` runs no query.
 */
async function lookupInChunks(
  ids: string[],
  query: (chunk: string[]) => Promise<string[]>
): Promise<string[]> {
  const matched: string[] = [];
  for (let start = 0; start < ids.length; start += LOOKUP_CHUNK) {
    matched.push(...(await query(ids.slice(start, start + LOOKUP_CHUNK))));
  }
  return matched;
}

/**
 * Ids (of `ids`) already present in `memories`. Queried in chunks, so any
 * number of ids is safe.
 */
export async function findExistingIds(prisma: RawQueryClient, ids: string[]): Promise<Set<string>> {
  const matched = await lookupInChunks(ids, async chunk => {
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      'SELECT id FROM memories WHERE id = ANY($1::uuid[]) LIMIT $2::int',
      chunk,
      chunk.length
    );
    return rows.map(row => row.id);
  });
  return new Set(matched);
}

/**
 * Ids (of `ids`) that have a deletion record in `sync_tombstones` and no row
 * in `memories`: memories hard-deleted since the record was written. Records
 * are pruned after 30 days, so an id missing from the result may be a memory
 * deleted longer ago, or one never written at all.
 */
export async function findDeletedMemoryIds(
  prisma: RawQueryClient,
  ids: string[]
): Promise<Set<string>> {
  // Compared as uuid, not as text: `memories.id` is the primary key, so the
  // `=` on it can use the index. The tombstone row_pk is the lowercase uuid
  // text the trigger writes, which `::text` of a uuid reproduces.
  const matched = await lookupInChunks(ids, async chunk => {
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT c.id::text AS id
       FROM unnest($1::uuid[]) AS c(id)
       JOIN sync_tombstones t ON t.table_name = 'memories' AND t.row_pk = c.id::text
       WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = c.id)
       LIMIT $2::int`,
      chunk,
      chunk.length
    );
    return rows.map(row => row.id);
  });
  return new Set(matched);
}

/**
 * Insert one memory with its embedding via raw SQL (idempotent). Returns true when a row was written.
 *
 * The row is skipped when a deletion record exists for its id (the memory was
 * hard-deleted), so a rerun never brings back a deleted memory. The
 * `sync_tombstones` check is part of the INSERT, so it cannot race a delete
 * that lands between a lookup and the write.
 */
export async function insertMemoryRow(
  prisma: PrismaClient,
  row: MemoryRowInsert
): Promise<boolean> {
  const embeddingStr = `[${Array.from(row.embedding).join(',')}]`;
  const now = new Date();
  const thinkingContent =
    typeof row.thinkingContent === 'string' && row.thinkingContent.trim().length > 0
      ? row.thinkingContent
      : null;

  const result = await prisma.$executeRaw`
    INSERT INTO memories (
      id, persona_id, personality_id, content, embedding,
      is_summarized, session_id, canon_scope, summary_type,
      channel_id, guild_id, message_ids, senders,
      created_at, updated_at, source_system, type, is_locked, visibility,
      thinking_content
    )
    SELECT
      ${row.id}::uuid, ${row.personaId}::uuid, ${row.personalityId}::uuid,
      ${row.content}::text, ${embeddingStr}::vector,
      false, NULL, 'personal', NULL,
      ${row.channelId}::text, ${row.guildId}::text, ${row.messageIds}::text[], ARRAY[]::text[],
      ${row.createdAt}::timestamp, ${now}::timestamp, ${row.sourceSystem}::text, 'memory', false, 'normal',
      ${thinkingContent}::text
    WHERE NOT EXISTS (
      SELECT 1 FROM sync_tombstones
      WHERE table_name = 'memories' AND row_pk = ${row.id}::text
    )
    ON CONFLICT (id) DO NOTHING
  `;

  return result > 0;
}

/**
 * Run `fn` with an initialized in-process embedding service, and always shut it
 * down afterwards — also when initialization fails or `fn` throws.
 */
export async function withLocalEmbeddings<T>(
  fn: (embeddings: EmbeddingProvider) => Promise<T>
): Promise<T> {
  const { LocalEmbeddingService: Service } = await import('@tzurot/embeddings');
  const embeddingService = new Service();
  try {
    if (!(await embeddingService.initialize())) {
      throw new Error('Failed to initialize embedding service');
    }
    return await fn(embeddingService);
  } finally {
    await embeddingService.shutdown();
  }
}
