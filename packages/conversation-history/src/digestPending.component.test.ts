/**
 * Component test: clearing the recaps that used given history rows (PGLite).
 *
 * The scoping rests on a `text[]` overlap filter beside the personality id,
 * which a mock can only show was passed.
 */

import type { PGlite } from '@electric-sql/pglite';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearDigestsUsingRows } from './digestPending.js';

const OWNER_ID = '7c2b0f66-3333-4000-8000-00000000000a';
const PERSONA_ONE = '7c2b0f66-3333-4000-8000-00000000000b';
const OTHER_OWNER_ID = '7c2b0f66-3333-4000-8000-00000000000c';
const PERSONA_TWO = '7c2b0f66-3333-4000-8000-00000000000d';
const PERSONALITY_ONE = '7c2b0f66-3333-4000-8000-00000000000e';
const PERSONALITY_TWO = '7c2b0f66-3333-4000-8000-00000000000f';

let pglite: PGlite;
let prisma: PrismaClient;

async function seedDigest(
  id: string,
  personaId: string,
  personalityId: string,
  sourceRowIds: string[]
): Promise<string> {
  const row = await prisma.personaPersonalityDigest.create({
    data: {
      id,
      personaId,
      personalityId,
      sourceRowIds,
      digestText: 'recap',
      digestStatus: 'done',
    },
  });
  return row.id;
}

async function readDigest(
  id: string
): Promise<{ digestText: string | null; digestStatus: string | null; stamped: boolean }> {
  const row = await prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id } });
  return {
    digestText: row.digestText,
    digestStatus: row.digestStatus,
    stamped: row.requestedAt !== null,
  };
}

const UNTOUCHED = { digestText: 'recap', digestStatus: 'done', stamped: false };

beforeAll(async () => {
  pglite = createTestPGlite();
  await pglite.exec(loadPGliteSchema());
  prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  await seedUserWithPersona(prisma, {
    userId: OWNER_ID,
    personaId: PERSONA_ONE,
    discordId: '400000000000000001',
  });
  await seedUserWithPersona(prisma, {
    userId: OTHER_OWNER_ID,
    personaId: PERSONA_TWO,
    discordId: '400000000000000002',
  });
  for (const [id, slug] of [
    [PERSONALITY_ONE, 'one'],
    [PERSONALITY_TWO, 'two'],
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
  await prisma.$executeRaw`DELETE FROM persona_personality_digests`;
});

describe('clearDigestsUsingRows (PGLite)', () => {
  it('clears only the digests of that personality that used one of the rows', async () => {
    const using = await seedDigest(
      '7c2b0f66-3333-4000-8000-000000000101',
      PERSONA_ONE,
      PERSONALITY_ONE,
      ['row-a', 'row-b']
    );
    const notUsing = await seedDigest(
      '7c2b0f66-3333-4000-8000-000000000102',
      PERSONA_TWO,
      PERSONALITY_ONE,
      ['row-c']
    );
    const otherPersonality = await seedDigest(
      '7c2b0f66-3333-4000-8000-000000000103',
      PERSONA_ONE,
      PERSONALITY_TWO,
      ['row-b']
    );

    await clearDigestsUsingRows(prisma, { personalityId: PERSONALITY_ONE, rowIds: ['row-b'] });

    expect(await readDigest(using)).toEqual({
      digestText: null,
      digestStatus: 'pending',
      stamped: true,
    });
    expect(await readDigest(notUsing)).toEqual(UNTOUCHED);
    expect(await readDigest(otherPersonality)).toEqual(UNTOUCHED);
  });
});
