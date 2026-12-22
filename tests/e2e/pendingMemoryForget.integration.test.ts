/**
 * Deleting a memory that is still waiting for a storage retry — real Postgres.
 *
 * The retry inserts a memory only while its pending row exists, and takes
 * `FOR KEY SHARE` on that row. This covers both orderings against a concurrent
 * delete. It runs here rather than in the component tier because PGLite is
 * single-connection, so no statement there can wait on another's row lock.
 * Only the embedding service is faked.
 */

import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClientHandle } from '@tzurot/common-types/services/prisma';
import { assertLaneIntegrationDb } from '../../packages/test-utils/src/testLane.js';
import { PgvectorMemoryAdapter } from '../../services/ai-worker/src/services/PgvectorMemoryAdapter.js';
import { executeBatchDelete } from '../../services/api-gateway/src/routes/user/memoryBatchHelpers.js';

const DATABASE_URL = process.env.DATABASE_URL ?? '';

const userId = randomUUID();
const personaId = randomUUID();
const personalityId = randomUUID();
/** A discord id must fit varchar(20). */
const discordId = `9${randomUUID().replace(/\D/g, '').padEnd(18, '0').slice(0, 18)}`;
const text = '{user}: Remember this.\n{assistant}: Noted.';

const embeddingService: ConstructorParameters<typeof PgvectorMemoryAdapter>[1] = {
  initialize: async () => true,
  getEmbedding: async () => new Float32Array(384).fill(0.05),
  getDimensions: () => 384,
  isServiceReady: () => true,
  shutdown: async () => undefined,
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

async function seedPendingRow(): Promise<string> {
  const id = randomUUID();
  await db().query(
    `INSERT INTO pending_memories (id, persona_id, personality_id, text, metadata)
     VALUES ($1, $2, $3, $4, '{}'::jsonb)`,
    [id, personaId, personalityId, text]
  );
  return id;
}

async function memoryVisibilities(): Promise<string[]> {
  const result = await db().query<{ visibility: string }>(
    'SELECT visibility FROM memories WHERE persona_id = $1',
    [personaId]
  );
  return result.rows.map(row => row.visibility);
}

function addGuardedMemory(pendingMemoryId: string): Promise<string[]> {
  const adapter = new PgvectorMemoryAdapter(prismaHandle().prisma, embeddingService);
  return adapter.addMemory(
    { text, metadata: { personaId, personalityId, canonScope: 'personal', createdAt: Date.now() } },
    { pendingMemoryId }
  );
}

describe('deleting a pending memory against its retry (real Postgres)', () => {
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
      [userId, discordId, 'pending-forget-fixture', personaId]
    );
    await db().query(
      `INSERT INTO personas (id, name, content, owner_id, updated_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [personaId, `pending-forget-${personaId}`, 'fixture persona', userId]
    );
    await db().query('COMMIT');
    await db().query(
      `INSERT INTO personalities
         (id, name, slug, character_info, personality_traits, owner_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [
        personalityId,
        'Pending Forget Fixture',
        `pending-forget-${personalityId}`,
        'fixture character info',
        'fixture traits',
        userId,
      ]
    );
  });

  beforeEach(async () => {
    await db().query('DELETE FROM memories WHERE persona_id = $1', [personaId]);
    await db().query('DELETE FROM pending_memories WHERE persona_id = $1', [personaId]);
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

  it('stores nothing when an uncommitted delete commits while the insert waits', async () => {
    const pendingMemoryId = await seedPendingRow();
    let insert: Promise<string[]> | undefined;
    let insertFinished = false;

    await db().query('BEGIN');
    try {
      await db().query('DELETE FROM pending_memories WHERE id = $1', [pendingMemoryId]);
      insert = addGuardedMemory(pendingMemoryId).finally(() => {
        insertFinished = true;
      });

      // The deadline stays under the main pool's lock_timeout, which would
      // otherwise fail the waiting insert.
      await expect
        .poll(
          async () => {
            if (insertFinished) {
              return 'finished';
            }
            // pg_stat_activity is frozen per transaction, and this one is open.
            await db().query('SELECT pg_stat_clear_snapshot()');
            const waiting = await db().query(
              `SELECT 1 FROM pg_stat_activity
               WHERE datname = current_database()
                 AND wait_event_type = 'Lock'
                 AND query LIKE '%INSERT INTO memories%'`
            );
            return waiting.rowCount === 0 ? 'running' : 'waiting';
          },
          { timeout: 2000, interval: 25 }
        )
        .toBe('waiting');
    } finally {
      await db().query('COMMIT');
    }
    await insert;

    expect(await memoryVisibilities()).toEqual([]);
  });

  it('soft-deletes the memory when the insert committed before the delete', async () => {
    const pendingMemoryId = await seedPendingRow();
    await addGuardedMemory(pendingMemoryId);
    expect(await memoryVisibilities()).toEqual(['normal']);

    const res = {
      status: () => res,
      json: () => res,
    } as unknown as Parameters<typeof executeBatchDelete>[0]['res'];
    await executeBatchDelete({
      prisma: prismaHandle().prisma,
      res,
      discordUserId: discordId,
      personalityId,
      personalityName: 'Pending Forget Fixture',
      personaIds: [personaId],
      timeframe: undefined,
    });

    expect(await memoryVisibilities()).toEqual(['deleted']);
    const pending = await db().query('SELECT 1 FROM pending_memories WHERE id = $1', [
      pendingMemoryId,
    ]);
    expect(pending.rowCount).toBe(0);
  });
});
