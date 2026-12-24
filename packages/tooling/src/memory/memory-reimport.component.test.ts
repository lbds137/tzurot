/**
 * Component test: re-running `memory:import-conversation` and `memory:backfill`
 * over real PGLite never brings back a memory that was hard-deleted.
 *
 * Deletions are a real `DELETE FROM memories` so the AFTER DELETE trigger writes
 * the sync_tombstones record. The past-the-window cases then delete that record
 * to mimic the 30-day pruning. The import and backfill functions run for real;
 * only the database (PGLite), the embedding model and the environment runner
 * are replaced.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { deterministicMemoryUuid } from '@tzurot/common-types/constants/memory';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { importConversation } from './import-conversation.js';
import { buildExpectedRows, pairTurns } from './import-conversation-core.js';
import { backfillLongTermMemories } from './backfill-ltm.js';
import { findDeletedMemoryIds, insertMemoryRow } from './memory-row-insert.js';
import { UsageError } from '../utils/errors.js';

const state = vi.hoisted(() => ({
  prisma: undefined as unknown,
  /** Content of every pair sent to the embedding model, in call order. */
  embedded: [] as string[],
}));

vi.mock('./prisma-env.js', () => ({
  getPrismaForEnv: async () => ({ prisma: state.prisma, disconnect: async () => undefined }),
}));

vi.mock('../utils/env-runner.js', () => ({
  validateEnvironment: vi.fn(),
  showEnvironmentBanner: vi.fn(),
  requireProductionConfirmation: vi.fn(),
}));

vi.mock('../utils/gateway-client.js', () => ({
  getBotOwnerDiscordIdForEnv: () => '111111111111111111',
}));

vi.mock('@tzurot/embeddings', () => ({
  LocalEmbeddingService: class {
    initialize = async () => true;
    getEmbedding = async (content: string) => {
      state.embedded.push(content);
      return new Float32Array(384).fill(0.01);
    };
    shutdown = async () => undefined;
  },
}));

const OWNER_USER_ID = '00000000-0000-4000-8000-000000000101';
const PERSONA_ID = '00000000-0000-4000-8000-000000000102';
const PERSONALITY_ID = '00000000-0000-4000-8000-000000000105';
const SLUG = 'reimport-test';
const CHANNEL_ID = '123456789012345678';

const DAY_MS = 24 * 60 * 60 * 1000;
const YOUNG = new Date(Date.now() - 3 * DAY_MS);
const YOUNGER = new Date(Date.now() - 2 * DAY_MS);
const OLD = new Date(Date.now() - 200 * DAY_MS);

const PAIR_A = { user: 'question alpha', assistant: 'answer alpha', at: YOUNG };
const PAIR_B = { user: 'question beta', assistant: 'answer beta', at: YOUNGER };

/** The import file's turns for a list of pairs (both turns share the prompt time). */
function turnsOf(pairs: { user: string; assistant: string; at: Date }[]) {
  return pairs.flatMap(pair => [
    { role: 'user', text: pair.user, timestamp: pair.at.toISOString() },
    { role: 'assistant', text: pair.assistant, timestamp: pair.at.toISOString() },
  ]);
}

/** Ids the import writes for these pairs, in pair order. */
function importIds(pairs: { user: string; assistant: string; at: Date }[]): string[] {
  const turns = turnsOf(pairs) as Parameters<typeof pairTurns>[0];
  return buildExpectedRows(pairTurns(turns), PERSONA_ID, PERSONALITY_ID).map(row => row.id);
}

/** Ids the backfill writes for a conversation pair (matches backfill-ltm's dedupe key). */
function backfillId(user: string, assistant: string): string {
  return deterministicMemoryUuid(
    PERSONA_ID,
    PERSONALITY_ID,
    `{user}: ${user}\n{assistant}: ${assistant}`
  );
}

function dayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

describe('memory re-import never brings back a deleted memory (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let dir: string;
  let fileCount = 0;

  /** Raw-SQL delete: the trigger writes the sync_tombstones record. */
  async function deleteMemory(id: string): Promise<void> {
    await prisma.$executeRawUnsafe('DELETE FROM memories WHERE id = $1::uuid', id);
  }

  /** Mimic the 30-day pruning of a deletion record. */
  async function pruneTombstone(id: string): Promise<void> {
    await prisma.$executeRawUnsafe(
      "DELETE FROM sync_tombstones WHERE table_name = 'memories' AND row_pk = $1",
      id
    );
  }

  async function memoryIds(): Promise<string[]> {
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      'SELECT id FROM memories ORDER BY id'
    );
    return rows.map(row => row.id);
  }

  async function writeFixture(pairs: { user: string; assistant: string; at: Date }[]) {
    fileCount++;
    const file = join(dir, `conversation-${fileCount}.json`);
    await writeFile(file, JSON.stringify(turnsOf(pairs)));
    return file;
  }

  function importOptions(file: string, extra: Record<string, unknown> = {}) {
    return { env: 'local' as const, file, personality: SLUG, ...extra };
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'memory-reimport-'));
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    state.prisma = prisma;

    await seedUserWithPersona(prisma, {
      userId: OWNER_USER_ID,
      personaId: PERSONA_ID,
      discordId: '111111111111111111',
      username: 'owner',
      personaName: 'Owner',
    });
    await prisma.personality.create({
      data: {
        id: PERSONALITY_ID,
        name: 'ReimportPersonality',
        slug: SLUG,
        ownerId: OWNER_USER_ID,
        characterInfo: 'A test personality',
        personalityTraits: 'Steady',
      },
    });
  }, 30000);

  beforeEach(async () => {
    // Deleting rows fires the tombstone trigger; clear those records too so each case starts empty.
    await prisma.$executeRawUnsafe('DELETE FROM memories');
    await prisma.$executeRawUnsafe('DELETE FROM conversation_history');
    await prisma.$executeRawUnsafe('DELETE FROM sync_tombstones');
    state.embedded.length = 0;
    process.exitCode = undefined;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }, 30000);

  describe('memory:import-conversation', () => {
    it('after a delete, a re-import with --apply leaves the memory out and embeds nothing for it', async () => {
      const file = await writeFixture([PAIR_A, PAIR_B]);
      const [idA, idB] = importIds([PAIR_A, PAIR_B]);
      await importConversation(importOptions(file, { apply: true }));
      expect(await memoryIds()).toEqual([idA, idB].sort());

      await deleteMemory(idA);
      state.embedded.length = 0;
      await importConversation(importOptions(file, { apply: true }));

      expect(await memoryIds()).toEqual([idB]);
      expect(state.embedded).toEqual([]);
    });

    it('a pair whose deletion record was pruned is refused without --restore-missing, and nothing is written', async () => {
      const file = await writeFixture([PAIR_A, PAIR_B]);
      const [idA, idB] = importIds([PAIR_A, PAIR_B]);
      await importConversation(importOptions(file, { apply: true }));
      await deleteMemory(idA);
      await pruneTombstone(idA);
      state.embedded.length = 0;

      await expect(importConversation(importOptions(file, { apply: true }))).rejects.toThrow(
        UsageError
      );

      expect(await memoryIds()).toEqual([idB]);
      expect(state.embedded).toEqual([]);
    });

    it('with --restore-missing, a pruned-record pair is written again', async () => {
      const file = await writeFixture([PAIR_A, PAIR_B]);
      const [idA, idB] = importIds([PAIR_A, PAIR_B]);
      await importConversation(importOptions(file, { apply: true }));
      await deleteMemory(idA);
      await pruneTombstone(idA);
      state.embedded.length = 0;

      await importConversation(importOptions(file, { apply: true, restoreMissing: true }));

      expect(await memoryIds()).toEqual([idA, idB].sort());
      // Only the pruned pair is embedded: the other one still has its row.
      expect(state.embedded).toHaveLength(1);
      expect(state.embedded[0]).toContain(PAIR_A.user);
    });

    it('--restore-missing still leaves out a pair that has a live deletion record', async () => {
      const file = await writeFixture([PAIR_A, PAIR_B]);
      const [idA, idB] = importIds([PAIR_A, PAIR_B]);
      await importConversation(importOptions(file, { apply: true }));
      // A keeps its record; B loses its row and its record (pruned).
      await deleteMemory(idA);
      await deleteMemory(idB);
      await pruneTombstone(idB);
      state.embedded.length = 0;

      await importConversation(importOptions(file, { apply: true, restoreMissing: true }));

      expect(await memoryIds()).toEqual([idB]);
      expect(state.embedded.some(content => content.includes(PAIR_A.user))).toBe(false);
    });

    it('--verify after a delete exits clean and counts the deleted pair as not expected', async () => {
      const file = await writeFixture([PAIR_A, PAIR_B]);
      const [idA] = importIds([PAIR_A, PAIR_B]);
      await importConversation(importOptions(file, { apply: true }));
      await deleteMemory(idA);

      await importConversation(importOptions(file, { verify: true }));

      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('memory:backfill', () => {
    async function seedHistory(pair: { user: string; assistant: string; at: Date }) {
      const base = {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageId: ['900000000000000001'],
        createdAt: pair.at,
      };
      await prisma.conversationHistory.create({
        data: { ...base, id: crypto.randomUUID(), role: 'user', content: pair.user },
      });
      // The reply is a second later: pairing reads rows in created_at order, so equal stamps would tie.
      await prisma.conversationHistory.create({
        data: {
          ...base,
          id: crypto.randomUUID(),
          role: 'assistant',
          content: pair.assistant,
          discordMessageId: ['900000000000000002'],
          createdAt: new Date(pair.at.getTime() + 1000),
        },
      });
    }

    const range = () => ({
      env: 'local' as const,
      from: dayString(new Date(Date.now() - 300 * DAY_MS)),
      to: dayString(new Date(Date.now() + DAY_MS)),
    });

    it('after a delete, a re-run leaves the memory out and embeds nothing for it', async () => {
      await seedHistory(PAIR_A);
      await seedHistory(PAIR_B);
      const idA = backfillId(PAIR_A.user, PAIR_A.assistant);
      const idB = backfillId(PAIR_B.user, PAIR_B.assistant);
      await backfillLongTermMemories(range());
      expect(await memoryIds()).toEqual([idA, idB].sort());

      await deleteMemory(idA);
      state.embedded.length = 0;
      await backfillLongTermMemories(range());

      expect(await memoryIds()).toEqual([idB]);
      // backfill re-embeds rows it keeps (the insert is the idempotent step), so only the deleted pair is asserted.
      expect(state.embedded.some(content => content.includes(PAIR_A.user))).toBe(false);
    });

    it('refuses a pair older than the window with no row, and writes nothing', async () => {
      await seedHistory({ user: 'old question', assistant: 'old answer', at: OLD });

      await expect(backfillLongTermMemories(range())).rejects.toThrow(UsageError);

      expect(await memoryIds()).toEqual([]);
    });

    it('writes a pair younger than the window with no record, without refusing', async () => {
      await seedHistory(PAIR_B);

      await backfillLongTermMemories(range());

      expect(await memoryIds()).toEqual([backfillId(PAIR_B.user, PAIR_B.assistant)]);
    });

    it('with --restore-missing, an old pair with no row and no record is written', async () => {
      await seedHistory({ user: 'old question', assistant: 'old answer', at: OLD });

      await backfillLongTermMemories({ ...range(), restoreMissing: true });

      expect(await memoryIds()).toEqual([backfillId('old question', 'old answer')]);
    });

    it('with --restore-missing, an old pair whose record is live stays out while another old pair with no record is written', async () => {
      const OLD_A = { user: 'old question a', assistant: 'old answer a', at: OLD };
      // A later stamp: equal created_at would let pairing tie-break on random ids and mispair the turns.
      const OLD_B = {
        user: 'old question b',
        assistant: 'old answer b',
        at: new Date(OLD.getTime() + 60_000),
      };
      await seedHistory(OLD_A);
      await backfillLongTermMemories({ ...range(), restoreMissing: true });
      await deleteMemory(backfillId(OLD_A.user, OLD_A.assistant));
      await seedHistory(OLD_B);

      await backfillLongTermMemories({ ...range(), restoreMissing: true });

      expect(await memoryIds()).toEqual([backfillId(OLD_B.user, OLD_B.assistant)]);
    });
  });

  describe('findDeletedMemoryIds', () => {
    function rowFor(id: string) {
      return {
        id,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: hi\n{assistant}: hello',
        embedding: new Float32Array(384).fill(0.01),
        channelId: null,
        guildId: null,
        messageIds: [],
        createdAt: new Date('2026-02-10T12:00:00.000Z'),
        sourceSystem: 'external-import',
      };
    }

    const DELETED_ROW = '00000000-0000-4000-8000-0000000000d1';
    const LIVE_WITH_RECORD = '00000000-0000-4000-8000-0000000000d2';
    const LIVE_NO_RECORD = '00000000-0000-4000-8000-0000000000d3';
    const NEVER_WRITTEN = '00000000-0000-4000-8000-0000000000d4';

    /** Record and no row for DELETED_ROW; record and live row for LIVE_WITH_RECORD; no record for the rest. */
    async function seedLookupFixture() {
      await insertMemoryRow(prisma, rowFor(DELETED_ROW));
      await deleteMemory(DELETED_ROW);
      await insertMemoryRow(prisma, rowFor(LIVE_WITH_RECORD));
      await prisma.$executeRawUnsafe(
        "INSERT INTO sync_tombstones (table_name, row_pk, deleted_at) VALUES ('memories', $1, now())",
        LIVE_WITH_RECORD
      );
      await insertMemoryRow(prisma, rowFor(LIVE_NO_RECORD));
    }

    it('returns only ids with a deletion record and no row', async () => {
      await seedLookupFixture();

      const deleted = await findDeletedMemoryIds(prisma, [
        DELETED_ROW,
        LIVE_WITH_RECORD,
        LIVE_NO_RECORD,
        NEVER_WRITTEN,
      ]);

      expect([...deleted]).toEqual([DELETED_ROW]);
    });

    it('uses the memories primary key for the lookup (EXPLAIN with sequential scans disabled)', async () => {
      await seedLookupFixture();
      // Capture the exact SQL and parameters the lookup sends, then EXPLAIN that same statement.
      const captured: { sql: string; params: unknown[] }[] = [];
      const recording = {
        $queryRawUnsafe: (sql: string, ...params: unknown[]) => {
          captured.push({ sql, params });
          return prisma.$queryRawUnsafe(sql, ...params);
        },
      };
      await findDeletedMemoryIds(recording as never, [DELETED_ROW, LIVE_NO_RECORD]);
      expect(captured).toHaveLength(1);

      await pglite.exec('BEGIN');
      try {
        await pglite.exec('SET LOCAL enable_seqscan = off');
        const { sql, params } = captured[0];
        const plan = await pglite.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, params);
        const planText = plan.rows.map(row => row['QUERY PLAN']).join('\n');
        // A bare index scan on memories_pkey (no condition) also names the index, so the
        // assertion also requires the id equality as the index condition.
        expect(planText).toMatch(/Index (Only )?Scan using memories_pkey on memories/);
        expect(planText).toContain('Index Cond: (id = c.id)');
      } finally {
        await pglite.exec('ROLLBACK');
      }
    });
  });

  describe('insertMemoryRow', () => {
    const ROW_ID = '00000000-0000-4000-8000-0000000000aa';

    function row(overrides: Partial<Parameters<typeof insertMemoryRow>[1]> = {}) {
      return {
        id: ROW_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: hi\n{assistant}: hello',
        embedding: new Float32Array(384).fill(0.01),
        channelId: null,
        guildId: null,
        messageIds: [],
        createdAt: new Date('2026-02-10T12:00:00.123Z'),
        sourceSystem: 'external-import',
        ...overrides,
      };
    }

    it('returns false and writes nothing for an id that has a deletion record', async () => {
      expect(await insertMemoryRow(prisma, row())).toBe(true);
      await deleteMemory(ROW_ID);

      expect(await insertMemoryRow(prisma, row())).toBe(false);

      expect(await memoryIds()).toEqual([]);
    });

    it('round-trips created_at to the millisecond, message ids, null scope and thinking_content', async () => {
      const input = row({
        channelId: 'ch-42',
        messageIds: ['m1', 'm2'],
        thinkingContent: 'a short trace',
      });

      expect(await insertMemoryRow(prisma, input)).toBe(true);

      const [stored] = await prisma.$queryRawUnsafe<
        {
          created_at: Date;
          message_ids: string[];
          channel_id: string | null;
          guild_id: string | null;
          thinking_content: string | null;
          content: string;
        }[]
      >(
        'SELECT created_at, message_ids, channel_id, guild_id, thinking_content, content FROM memories WHERE id = $1::uuid',
        ROW_ID
      );
      expect(new Date(stored.created_at).getTime()).toBe(input.createdAt.getTime());
      expect(stored.message_ids).toEqual(['m1', 'm2']);
      expect(stored.channel_id).toBe('ch-42');
      expect(stored.guild_id).toBeNull();
      expect(stored.thinking_content).toBe('a short trace');
      expect(stored.content).toBe(input.content);
    });
  });
});
