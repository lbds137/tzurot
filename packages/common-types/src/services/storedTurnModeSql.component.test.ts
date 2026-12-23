/**
 * Component test: the stored-turn-mode predicates against the resolver, on
 * PGlite. Each fixture is one row; the raw fragment (both column spellings) and
 * the where input must keep exactly the rows the fixture marks as included.
 */

import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../generated/prisma/client.js';
import { resolveStoredTurnMode } from '../utils/storedTurnMode.js';
import { LEAVES_TRACE_WHERE, leavesTraceSql } from './storedTurnModeSql.js';
import { SQL_NULL, STORED_TURN_MODE_FIXTURES } from './test/storedTurnModeFixtures.js';

const OWNER_ID = '6c1b0f66-0000-4000-8000-0000000000a0';
const PERSONA_ID = '6c1b0f66-0000-4000-8000-0000000000a1';
const PERSONALITY_ID = '6c1b0f66-0000-4000-8000-0000000000a2';

let pglite: PGlite;
let prisma: PrismaClient;

let storedByName: Map<string, unknown>;
let keptByBareSql: Set<string>;
let keptByAliasSql: Set<string>;
let keptByWhere: Set<string>;

beforeAll(async () => {
  pglite = createTestPGlite();
  await pglite.exec(loadPGliteSchema());
  prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  await seedUserWithPersona(prisma, {
    userId: OWNER_ID,
    personaId: PERSONA_ID,
    discordId: '200000000000000011',
  });
  await prisma.$executeRaw`
    INSERT INTO personalities
      (id, name, slug, character_info, personality_traits, owner_id, updated_at)
    VALUES (${PERSONALITY_ID}::uuid, 'Nova', 'nova', 'info', 'traits', ${OWNER_ID}::uuid, NOW())
  `;

  for (const fixture of STORED_TURN_MODE_FIXTURES) {
    const json = fixture.metadata === SQL_NULL ? null : JSON.stringify(fixture.metadata);
    await prisma.$executeRaw`
      INSERT INTO conversation_history
        (id, channel_id, personality_id, persona_id, role, content, message_metadata, created_at, updated_at)
      VALUES (gen_random_uuid(), 'ch-1', ${PERSONALITY_ID}::uuid, ${PERSONA_ID}::uuid,
              'user', ${fixture.name}, ${json}::jsonb, NOW(), NOW())
    `;
  }

  const stored = await prisma.conversationHistory.findMany({
    select: { content: true, messageMetadata: true },
    take: STORED_TURN_MODE_FIXTURES.length,
  });
  storedByName = new Map(stored.map(r => [r.content, r.messageMetadata]));

  const bare = await prisma.$queryRaw<{ content: string }[]>`
    SELECT content FROM conversation_history WHERE ${leavesTraceSql('message_metadata')}
  `;
  keptByBareSql = new Set(bare.map(r => r.content));

  const alias = await prisma.$queryRaw<{ content: string }[]>`
    SELECT ch.content FROM conversation_history ch WHERE ${leavesTraceSql('ch.message_metadata')}
  `;
  keptByAliasSql = new Set(alias.map(r => r.content));

  const where = await prisma.conversationHistory.findMany({
    where: { ...LEAVES_TRACE_WHERE },
    select: { content: true },
    take: STORED_TURN_MODE_FIXTURES.length,
  });
  keptByWhere = new Set(where.map(r => r.content));
});

afterAll(async () => {
  await prisma.$disconnect();
  await pglite.close();
});

describe('stored turn mode parity', () => {
  it('seeds one row per fixture', () => {
    expect(storedByName.size).toBe(STORED_TURN_MODE_FIXTURES.length);
  });

  it('keeps the exclusion when a caller spreads it beside an OR of its own', async () => {
    const rows = await prisma.conversationHistory.findMany({
      where: { ...LEAVES_TRACE_WHERE, OR: [{ role: 'user' }, { role: 'assistant' }] },
      select: { content: true },
      take: STORED_TURN_MODE_FIXTURES.length,
    });

    expect(rows.map(r => r.content).sort()).toEqual([...keptByWhere].sort());
    expect(keptByWhere.size).toBeLessThan(STORED_TURN_MODE_FIXTURES.length);
  });

  it.each(STORED_TURN_MODE_FIXTURES)('$name', ({ name, included }) => {
    const resolved = resolveStoredTurnMode(storedByName.get(name));

    expect({
      resolver: resolved === null || resolved.leavesTrace,
      bareSql: keptByBareSql.has(name),
      aliasSql: keptByAliasSql.has(name),
      where: keptByWhere.has(name),
    }).toEqual({ resolver: included, bareSql: included, aliasSql: included, where: included });
  });
});
