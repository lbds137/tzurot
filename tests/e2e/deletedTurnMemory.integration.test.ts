/**
 * A memory for a turn whose trigger message was deleted — real Postgres.
 *
 * The store checks the trigger's history row with `FOR SHARE` after its pending
 * row exists. This covers a delete that commits while that check waits, and a
 * delete that arrives after the memory was stored. It runs here rather than in
 * the component tier because PGLite is single-connection, so no statement there
 * can wait on another's row lock. Only the embedding service is faked.
 */

import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClientHandle } from '@tzurot/common-types/services/prisma';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { assertLaneIntegrationDb } from '../../packages/test-utils/src/testLane.js';
import { ConversationSyncService } from '../../packages/conversation-history/src/ConversationSyncService.js';
import { PgvectorMemoryAdapter } from '../../services/ai-worker/src/services/PgvectorMemoryAdapter.js';
import { LongTermMemoryService } from '../../services/ai-worker/src/services/LongTermMemoryService.js';

const DATABASE_URL = process.env.DATABASE_URL ?? '';

const userId = randomUUID();
const personaId = randomUUID();
const personalityId = randomUUID();
/** Snowflakes: a discord id must fit varchar(20). */
const snowflake = (prefix: string): string =>
  `${prefix}${randomUUID().replace(/\D/g, '').padEnd(18, '0').slice(0, 18)}`;
const discordId = snowflake('9');
const channelId = snowflake('7');
const triggerMessageId = snowflake('8');

const embeddingService: ConstructorParameters<typeof PgvectorMemoryAdapter>[1] = {
  initialize: async () => true,
  getEmbedding: async () => new Float32Array(384).fill(0.05),
  getDimensions: () => 384,
  isServiceReady: () => true,
  shutdown: async () => undefined,
};

const personality: LoadedPersonality = {
  id: personalityId,
  name: 'Deleted Turn Fixture',
  displayName: 'Deleted Turn Fixture',
  slug: `deleted-turn-${personalityId}`,
  ownerId: userId,
  systemPrompt: 'fixture system prompt',
  model: 'anthropic/claude-sonnet-4',
  provider: 'openrouter',
  temperature: 0.7,
  maxTokens: 4000,
  contextWindowTokens: 8000,
  characterInfo: 'fixture character info',
  personalityTraits: 'fixture traits',
  voiceEnabled: false,
};

let writer: Client | undefined;
let handle: PrismaClientHandle | undefined;

function db(): Client {
  if (writer === undefined) {
    throw new Error('writer connection was never established');
  }
  return writer;
}

function prismaHandle(): PrismaClientHandle {
  if (handle === undefined) {
    throw new Error('prisma client was never created');
  }
  return handle;
}

/** A live user row for the trigger message: the row the deleted-turn check reads. */
async function seedLiveHistoryRow(): Promise<string> {
  const id = randomUUID();
  await db().query(
    `INSERT INTO conversation_history
       (id, channel_id, personality_id, persona_id, role, content, discord_message_id, updated_at)
     VALUES ($1, $2, $3, $4, 'user', 'the trigger message', $5::text[], NOW())`,
    [id, channelId, personalityId, personaId, [triggerMessageId]]
  );
  return id;
}

async function pendingCount(): Promise<number> {
  const result = await db().query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM pending_memories WHERE persona_id = $1',
    [personaId]
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function memoryVisibilities(): Promise<string[]> {
  const result = await db().query<{ visibility: string }>(
    'SELECT visibility FROM memories WHERE persona_id = $1',
    [personaId]
  );
  return result.rows.map(row => row.visibility);
}

/** The real store path for a turn triggered by `triggerMessageId`. */
function storeTurn(): Promise<unknown> {
  const adapter = new PgvectorMemoryAdapter(prismaHandle().prisma, embeddingService);
  const service = new LongTermMemoryService(prismaHandle().prisma, adapter);
  return service.storeInteraction({
    personality,
    userMessage: 'Remember this.',
    aiResponse: 'Noted.',
    context: { userId: discordId, channelId, serverId: channelId, triggerMessageId },
    personaId,
  });
}

describe('a memory for a turn whose trigger was deleted (real Postgres)', () => {
  beforeAll(async () => {
    if (DATABASE_URL === '') {
      throw new Error(
        'DATABASE_URL is unset. This tier needs a real, migrated Postgres — never the dev ' +
          'database. See vitest.integration.config.ts for the provisioning commands.'
      );
    }
    assertLaneIntegrationDb(DATABASE_URL);

    writer = new Client({ connectionString: DATABASE_URL });
    await writer.connect();
    handle = createPrismaClient({ max: 2 });

    // users.default_persona_id and personas.owner_id reference each other.
    await db().query('BEGIN');
    await db().query('SET CONSTRAINTS ALL DEFERRED');
    await db().query(
      `INSERT INTO users (id, discord_id, username, default_persona_id, updated_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [userId, discordId, 'deleted-turn-fixture', personaId]
    );
    await db().query(
      `INSERT INTO personas (id, name, content, owner_id, updated_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [personaId, `deleted-turn-${personaId}`, 'fixture persona', userId]
    );
    await db().query('COMMIT');
    await db().query(
      `INSERT INTO personalities
         (id, name, slug, character_info, personality_traits, owner_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [
        personalityId,
        'Deleted Turn Fixture',
        `deleted-turn-${personalityId}`,
        'fixture character info',
        'fixture traits',
        userId,
      ]
    );
  });

  beforeEach(async () => {
    await db().query('DELETE FROM memories WHERE persona_id = $1', [personaId]);
    await db().query('DELETE FROM pending_memories WHERE persona_id = $1', [personaId]);
    await db().query('DELETE FROM conversation_history WHERE persona_id = $1', [personaId]);
  });

  afterAll(async () => {
    if (handle !== undefined) {
      await handle.dispose();
    }
    if (writer !== undefined) {
      try {
        // A no-op outside a transaction; clears an aborted one after a failure.
        await db().query('ROLLBACK');
        await db().query('DELETE FROM memories WHERE persona_id = $1', [personaId]);
        await db().query('DELETE FROM pending_memories WHERE persona_id = $1', [personaId]);
        await db().query('DELETE FROM conversation_history WHERE persona_id = $1', [personaId]);
        await db().query('DELETE FROM personalities WHERE id = $1', [personalityId]);
        await db().query('BEGIN');
        await db().query('SET CONSTRAINTS ALL DEFERRED');
        await db().query('DELETE FROM users WHERE id = $1', [userId]);
        await db().query('DELETE FROM personas WHERE id = $1', [personaId]);
        await db().query('COMMIT');
      } finally {
        await writer.end();
      }
    }
  });

  it('stores nothing when an uncommitted delete commits while the check waits', async () => {
    const historyRowId = await seedLiveHistoryRow();
    let store: Promise<unknown> | undefined;
    let storeFinished = false;

    await db().query('BEGIN');
    try {
      // The forget step's order: the history row is locked first, then pending rows.
      await db().query('SELECT id FROM conversation_history WHERE id = $1 FOR UPDATE', [
        historyRowId,
      ]);
      await db().query('DELETE FROM pending_memories WHERE id = $1', [randomUUID()]);
      store = storeTurn().finally(() => {
        storeFinished = true;
      });

      // The deadline stays under the main pool's lock_timeout, which would
      // otherwise fail the waiting check.
      await expect
        .poll(
          async () => {
            if (storeFinished) {
              return 'finished';
            }
            // pg_stat_activity is frozen per transaction, and this one is open.
            await db().query('SELECT pg_stat_clear_snapshot()');
            const waiting = await db().query(
              `SELECT 1 FROM pg_stat_activity
               WHERE datname = current_database()
                 AND wait_event_type = 'Lock'
                 AND query LIKE '%FROM conversation_history%'
                 AND query LIKE '%FOR SHARE%'`
            );
            return waiting.rowCount === 0 ? 'running' : 'waiting';
          },
          { timeout: 2000, interval: 25 }
        )
        .toBe('waiting');
      await db().query('UPDATE conversation_history SET deleted_at = NOW() WHERE id = $1', [
        historyRowId,
      ]);
    } finally {
      await db().query('COMMIT');
    }
    await store;

    expect(await memoryVisibilities()).toEqual([]);
    expect(await pendingCount()).toBe(0);
  });

  it('forgets the memory when the message is deleted after it was stored', async () => {
    const historyRowId = await seedLiveHistoryRow();
    await storeTurn();
    expect(await memoryVisibilities()).toEqual(['normal']);

    const sync = new ConversationSyncService(prismaHandle().prisma, () =>
      Promise.resolve({ kind: 'not-found' as const })
    );
    const deleted = await sync.softDeleteMessages([historyRowId]);

    expect(deleted).toBe(1);
    expect(await memoryVisibilities()).toEqual(['deleted']);
  });
});
