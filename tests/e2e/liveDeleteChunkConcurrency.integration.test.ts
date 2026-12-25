/**
 * T4 real-Postgres concurrency test for live partial-chunk deletes.
 *
 * Verifies that two concurrent `applyLiveDeletes` calls deleting distinct
 * chunks of a 3-chunk assistant reply serialize on `lockHistoryRows`
 * (`SELECT ... FOR UPDATE`), so neither chunk id is lost from
 * `message_metadata.deletedMessageIds`, and a third delete forgets the row.
 * Runs in CI against real Postgres because PGLite is single-connection.
 */

import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClientHandle } from '@tzurot/common-types/services/prisma';
import { assertLaneIntegrationDb } from '../../packages/test-utils/src/testLane.js';
import { ConversationSyncService } from '../../packages/conversation-history/src/ConversationSyncService.js';

const DATABASE_URL = process.env.DATABASE_URL ?? '';

const userId = randomUUID();
const personaId = randomUUID();
const personalityId = randomUUID();
const snowflake = (prefix: string): string =>
  `${prefix}${randomUUID().replace(/\D/g, '').padEnd(18, '0').slice(0, 18)}`;
const discordId = snowflake('9');
const channelId = snowflake('7');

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

async function seedThreeChunkAssistantRow(ids: [string, string, string]): Promise<string> {
  const id = randomUUID();
  await db().query(
    `INSERT INTO conversation_history
       (id, channel_id, personality_id, persona_id, role, content, discord_message_id, updated_at)
     VALUES ($1, $2, $3, $4, 'assistant', 'chunk1\nchunk2\nchunk3', $5::text[], NOW())`,
    [id, channelId, personalityId, personaId, ids]
  );
  return id;
}

describe('live partial-chunk delete concurrency (real Postgres)', () => {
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
    handle = createPrismaClient({ max: 4 });

    await db().query('BEGIN');
    await db().query('SET CONSTRAINTS ALL DEFERRED');
    await db().query(
      `INSERT INTO users (id, discord_id, username, default_persona_id, updated_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [userId, discordId, 'live-delete-chunk-fixture', personaId]
    );
    await db().query(
      `INSERT INTO personas (id, name, content, owner_id, updated_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [personaId, `live-delete-chunk-${personaId}`, 'fixture persona', userId]
    );
    await db().query('COMMIT');
    await db().query(
      `INSERT INTO personalities
         (id, name, slug, character_info, personality_traits, owner_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [
        personalityId,
        'Live Delete Chunk Fixture',
        `live-delete-chunk-${personalityId}`,
        'fixture character info',
        'fixture traits',
        userId,
      ]
    );
  });

  beforeEach(async () => {
    await db().query('DELETE FROM conversation_history WHERE persona_id = $1', [personaId]);
  });

  afterAll(async () => {
    if (handle !== undefined) {
      await handle.dispose();
    }
    if (writer !== undefined) {
      try {
        await db().query('ROLLBACK');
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

  it('T4: preserves both chunk ids across concurrent partial deletes and forgets on the third chunk', async () => {
    const id1 = snowflake('1');
    const id2 = snowflake('2');
    const id3 = snowflake('3');
    const rowId = await seedThreeChunkAssistantRow([id1, id2, id3]);

    const sync = new ConversationSyncService(prismaHandle().prisma, () =>
      Promise.resolve({ kind: 'not-found' as const })
    );

    let call1: Promise<unknown> | undefined;
    let call2: Promise<unknown> | undefined;
    let settled = false;

    await db().query('BEGIN');
    try {
      // Hold FOR UPDATE on the row so both concurrent applyLiveDeletes calls
      // read the initial empty metadata outside the tx and then queue behind
      // this lock inside lockHistoryRows.
      await db().query('SELECT id FROM conversation_history WHERE id = $1 FOR UPDATE', [rowId]);

      call1 = sync.applyLiveDeletes({ channelId, deletedMessageIds: [id1] }).finally(() => {
        settled = true;
      });
      call2 = sync.applyLiveDeletes({ channelId, deletedMessageIds: [id2] });

      await expect
        .poll(
          async () => {
            if (settled) {
              return -1;
            }
            await db().query('SELECT pg_stat_clear_snapshot()');
            const waiting = await db().query<{ count: string }>(
              `SELECT COUNT(*)::text AS count FROM pg_stat_activity
               WHERE datname = current_database()
                 AND wait_event_type = 'Lock'
                 AND query LIKE '%FROM conversation_history%'
                 AND query LIKE '%FOR UPDATE%'`
            );
            return Number(waiting.rows[0]?.count ?? 0);
          },
          { timeout: 2000, interval: 25 }
        )
        .toBe(2);
    } finally {
      await db().query('COMMIT');
    }

    const [res1, res2] = await Promise.all([call1, call2]);
    expect(res1).toEqual({ forgotten: 0, needsEvidence: [], deferred: [id1], unmatched: [] });
    expect(res2).toEqual({ forgotten: 0, needsEvidence: [], deferred: [id2], unmatched: [] });

    const afterTwo = await db().query<{
      deleted_at: Date | null;
      message_metadata: { deletedMessageIds?: string[] } | null;
    }>('SELECT deleted_at, message_metadata FROM conversation_history WHERE id = $1', [rowId]);
    expect(afterTwo.rows[0]?.deleted_at).toBeNull();
    expect(afterTwo.rows[0]?.message_metadata?.deletedMessageIds).toEqual([id1, id2]);

    const res3 = await sync.applyLiveDeletes({ channelId, deletedMessageIds: [id3] });
    expect(res3).toEqual({ forgotten: 1, needsEvidence: [], deferred: [], unmatched: [] });

    const afterThree = await db().query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM conversation_history WHERE id = $1',
      [rowId]
    );
    expect(afterThree.rows[0]?.deleted_at).toBeInstanceOf(Date);
  });
});
