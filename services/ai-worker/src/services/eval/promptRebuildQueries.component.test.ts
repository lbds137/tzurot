/**
 * Component test: the prompt rebuild queries against a real schema on PGlite.
 *
 * The queries are raw SQL, so which rows they keep, cut and order is behaviour
 * a mocked `$queryRaw` cannot show. Everything goes through the public
 * `createPrismaRebuildQueryDeps` entry.
 */

import type { PGlite } from '@electric-sql/pglite';
import { Prisma, PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaRebuildQueryDeps, type RebuildQueryDeps } from './promptRebuildQueries.js';

const OWNER_ID = '5a7c0f66-0000-4000-8000-0000000000a0';
const PERSONA_ID = '5a7c0f66-0000-4000-8000-0000000000a1';
const SECOND_PERSONA_ID = '5a7c0f66-0000-4000-8000-0000000000a2';
const OTHER_USER_ID = '5a7c0f66-0000-4000-8000-0000000000b0';
const OTHER_PERSONA_ID = '5a7c0f66-0000-4000-8000-0000000000b1';
const PERSONALITY_ID = '5a7c0f66-0000-4000-8000-0000000000c0';
const OWNER_DISCORD_ID = '400000000000000001';
const OTHER_DISCORD_ID = '400000000000000002';
const CHANNEL_ID = 'chan-rebuild';

const INCOGNITO = { incognito: true, incognitoKind: 'session' } satisfies Prisma.InputJsonObject;
const NO_TRACE_MODE = {
  turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
} satisfies Prisma.InputJsonObject;

let pglite: PGlite;
let prisma: PrismaClient;
let deps: RebuildQueryDeps;

interface RowFixture {
  id: string;
  createdAt: Date;
  role?: 'user' | 'assistant';
  personaId?: string;
  messageMetadata?: Prisma.InputJsonObject | typeof Prisma.DbNull;
  deletedAt?: Date;
}

function rowId(suffix: number): string {
  return `5a7c0f66-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
}

function minutesAgo(minutes: number): Date {
  return new Date(Date.now() - minutes * 60_000);
}

async function insertRows(...rows: RowFixture[]): Promise<void> {
  for (const row of rows) {
    await prisma.conversationHistory.create({
      data: {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        role: 'user',
        content: row.id,
        ...row,
      } satisfies Prisma.ConversationHistoryUncheckedCreateInput,
    });
  }
}

async function candidateIds(): Promise<string[]> {
  const rows = await deps.fetchHistoryCandidates({
    ownerPersonaIds: new Set([PERSONA_ID]),
    days: 7,
    limit: 20,
  });
  return rows.map(row => row.id);
}

beforeAll(async () => {
  pglite = createTestPGlite();
  await pglite.exec(loadPGliteSchema());
  prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  await seedUserWithPersona(prisma, {
    userId: OWNER_ID,
    personaId: PERSONA_ID,
    discordId: OWNER_DISCORD_ID,
  });
  await seedUserWithPersona(prisma, {
    userId: OTHER_USER_ID,
    personaId: OTHER_PERSONA_ID,
    discordId: OTHER_DISCORD_ID,
  });
  await prisma.persona.create({
    data: { id: SECOND_PERSONA_ID, name: 'Second', content: '', ownerId: OWNER_ID },
  });
  await prisma.$executeRaw`
    INSERT INTO personalities
      (id, name, slug, character_info, personality_traits, owner_id, updated_at)
    VALUES (${PERSONALITY_ID}::uuid, 'Nova', 'nova', 'info', 'traits', ${OWNER_ID}::uuid, NOW())
  `;
  deps = await createPrismaRebuildQueryDeps(prisma, true);
});

beforeEach(async () => {
  await prisma.conversationHistory.deleteMany({});
});

afterAll(async () => {
  await prisma.$disconnect();
  await pglite.close();
});

describe('fetchHistoryCandidates', () => {
  it('keeps unmarked turns and leaves out turns that must leave no trace', async () => {
    await insertRows(
      { id: rowId(1), createdAt: minutesAgo(50) },
      { id: rowId(2), createdAt: minutesAgo(45), messageMetadata: Prisma.DbNull },
      { id: rowId(3), createdAt: minutesAgo(40), messageMetadata: INCOGNITO },
      { id: rowId(4), createdAt: minutesAgo(30), messageMetadata: NO_TRACE_MODE },
      { id: rowId(5), createdAt: minutesAgo(20), role: 'assistant' }
    );

    expect(await candidateIds()).toEqual([rowId(2), rowId(1)]);
  });

  it('leaves out other owners, unanswered turns and deleted turns', async () => {
    await insertRows(
      { id: rowId(1), createdAt: minutesAgo(50) },
      { id: rowId(2), createdAt: minutesAgo(45), personaId: OTHER_PERSONA_ID },
      { id: rowId(3), createdAt: minutesAgo(40), deletedAt: minutesAgo(35) },
      { id: rowId(4), createdAt: minutesAgo(30), role: 'assistant' },
      // Newer than the only reply, so nothing answers it.
      { id: rowId(5), createdAt: minutesAgo(10) }
    );

    expect(await candidateIds()).toEqual([rowId(1)]);
  });
});

describe('fetchPriorWindow', () => {
  const EARLIER = new Date('2026-01-01T10:00:00.000Z');
  const SHARED = new Date('2026-01-01T10:05:00.000Z');

  async function seedTies(): Promise<void> {
    // Inserted out of order, so the result order comes from the query.
    await insertRows(
      { id: rowId(13), createdAt: SHARED },
      { id: rowId(14), createdAt: SHARED },
      { id: rowId(10), createdAt: EARLIER },
      { id: rowId(12), createdAt: SHARED },
      { id: rowId(11), createdAt: SHARED }
    );
  }

  async function windowIds(limit: number): Promise<string[]> {
    const rows = await deps.fetchPriorWindow({
      channelId: CHANNEL_ID,
      beforeCreatedAt: SHARED,
      beforeId: rowId(13),
      limit,
    });
    return rows.map(row => row.id);
  }

  it('cuts and orders by (created_at, id), oldest first, excluding the cursor row', async () => {
    await seedTies();

    expect(await windowIds(10)).toEqual([rowId(10), rowId(11), rowId(12)]);
  });

  it('keeps the newest rows when the limit is smaller than the window', async () => {
    await seedTies();

    expect(await windowIds(2)).toEqual([rowId(11), rowId(12)]);
  });
});

describe('fetchTriggerForSampleTurn', () => {
  it('returns the newest turn even when it must leave no trace', async () => {
    await insertRows(
      { id: rowId(1), createdAt: new Date('2026-01-01T10:00:00.000Z') },
      {
        id: rowId(2),
        createdAt: new Date('2026-01-01T10:01:00.000Z'),
        messageMetadata: INCOGNITO,
      }
    );

    const trigger = await deps.fetchTriggerForSampleTurn({
      channelId: CHANNEL_ID,
      createdAt: new Date('2026-01-01T10:02:00.000Z'),
      ownerPersonaIds: new Set([PERSONA_ID]),
    });

    expect(trigger?.id).toBe(rowId(2));
    expect(trigger?.message_metadata).toEqual(INCOGNITO);
  });
});

describe('resolveOwner', () => {
  it("returns all of the owner's personas and nobody else's", async () => {
    const owner = await deps.resolveOwner(OWNER_DISCORD_ID);

    expect(owner.internalUserId).toBe(OWNER_ID);
    expect(owner.ownerPersonaIds).toEqual(new Set([PERSONA_ID, SECOND_PERSONA_ID]));
  });

  it('throws for an unknown Discord id', async () => {
    await expect(deps.resolveOwner('499999999999999999')).rejects.toThrow('No user row found');
  });
});
