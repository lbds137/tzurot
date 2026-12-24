/**
 * Component test: the deleted-turn guard against real history rows (PGLite).
 *
 * The match rests on a `text[]` overlap on `discord_message_id` plus the persona
 * and personality equality, which only real rows can show.
 */

import type { PGlite } from '@electric-sql/pglite';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isTurnDeleted } from './deletedTurnGuard.js';

const OWNER_ID = '8d3c1a77-4444-4000-8000-00000000000a';
const OTHER_OWNER_ID = '8d3c1a77-4444-4000-8000-00000000000f';
const PERSONA_ONE = '8d3c1a77-4444-4000-8000-00000000000b';
const PERSONA_TWO = '8d3c1a77-4444-4000-8000-00000000000c';
const PERSONALITY_ONE = '8d3c1a77-4444-4000-8000-00000000000d';
const PERSONALITY_TWO = '8d3c1a77-4444-4000-8000-00000000000e';
const CHANNEL_ID = '900000000000000901';

let pglite: PGlite;
let prisma: PrismaClient;
let rowCounter = 0;

async function seedRow(
  personaId: string,
  personalityId: string,
  discordMessageId: string[],
  deleted: boolean
): Promise<void> {
  rowCounter++;
  await prisma.conversationHistory.create({
    data: {
      id: `8d3c1a77-4444-4000-9000-${String(rowCounter).padStart(12, '0')}`,
      channelId: CHANNEL_ID,
      personalityId,
      personaId,
      role: 'user',
      content: 'a trigger message',
      discordMessageId,
      deletedAt: deleted ? new Date('2026-01-02T00:00:00Z') : null,
    },
  });
}

function turn(personaId: string, personalityId: string, messageIds: string[]) {
  return { personaId, personalityId, messageIds };
}

beforeAll(async () => {
  pglite = createTestPGlite();
  await pglite.exec(loadPGliteSchema());
  prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  await seedUserWithPersona(prisma, {
    userId: OWNER_ID,
    personaId: PERSONA_ONE,
    discordId: '400000000000000101',
  });
  await seedUserWithPersona(prisma, {
    userId: OTHER_OWNER_ID,
    personaId: PERSONA_TWO,
    discordId: '400000000000000102',
  });
  for (const [id, slug] of [
    [PERSONALITY_ONE, 'guard-one'],
    [PERSONALITY_TWO, 'guard-two'],
  ]) {
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${id}::uuid, ${slug}, ${slug}, 'info', 'traits', ${OWNER_ID}::uuid, NOW())
    `;
  }
});

afterAll(async () => {
  await prisma.$disconnect();
  await pglite.close();
});

beforeEach(async () => {
  await prisma.$executeRaw`DELETE FROM conversation_history`;
});

describe('isTurnDeleted (PGLite)', () => {
  it('is true for a turn whose only row is soft-deleted', async () => {
    await seedRow(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000001'], true);

    expect(
      await isTurnDeleted(prisma, turn(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000001']))
    ).toBe(true);
  });

  it('is false for a turn whose row is live', async () => {
    await seedRow(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000002'], false);

    expect(
      await isTurnDeleted(prisma, turn(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000002']))
    ).toBe(false);
  });

  it('is false when a dead and a live row share the id', async () => {
    await seedRow(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000003'], true);
    await seedRow(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000003'], false);

    expect(
      await isTurnDeleted(prisma, turn(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000003']))
    ).toBe(false);
  });

  it('ignores a dead row of the same id under another persona or another personality', async () => {
    await seedRow(PERSONA_TWO, PERSONALITY_ONE, ['111000000000000004'], true);
    await seedRow(PERSONA_ONE, PERSONALITY_TWO, ['111000000000000004'], true);

    expect(
      await isTurnDeleted(prisma, turn(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000004']))
    ).toBe(false);
  });

  it('finds a row holding two ids by either id', async () => {
    await seedRow(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000005', '111000000000000006'], true);

    expect(
      await isTurnDeleted(prisma, turn(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000006']))
    ).toBe(true);
    expect(
      await isTurnDeleted(prisma, turn(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000005']))
    ).toBe(true);
  });

  it('is false when no row matches', async () => {
    expect(
      await isTurnDeleted(prisma, turn(PERSONA_ONE, PERSONALITY_ONE, ['111000000000000007']))
    ).toBe(false);
  });
});
