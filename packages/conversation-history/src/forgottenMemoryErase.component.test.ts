/**
 * Component Test: the erase of forgotten memories (PGlite, real SQL).
 *
 * The age and visibility conditions, the fact cascade inside the batch, and the
 * re-check of a row revived between the pick and the delete are SQL semantics,
 * so they run against PGlite. Its schema carries the real sync tombstone triggers,
 * so the tombstone each erased row leaves for db-sync is asserted too. So is the
 * rollback of a batch whose delete fails after the fact step has run.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaClient, type Prisma } from '@tzurot/common-types/services/prisma';
import { eraseForgottenMemories } from './forgottenMemoryErase.js';

/** A transaction client whose hard delete throws; every other call passes through. */
function withFailingDelete(tx: Prisma.TransactionClient): Prisma.TransactionClient {
  return new Proxy(tx, {
    get(target, prop) {
      if (prop === 'memory') {
        return { deleteMany: () => Promise.reject(new Error('delete failed')) };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('eraseForgottenMemories (component)', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;

  const testUserId = '00000000-0000-0000-0000-000000000001';
  const testPersonaId = '00000000-0000-0000-0000-000000000002';
  const testPersonalityId = '00000000-0000-0000-0000-000000000003';

  const OLD31 = '10000000-0000-0000-0000-0000000000a1'; // hidden 31 days
  const HIDDEN29 = '10000000-0000-0000-0000-0000000000a2'; // hidden 29 days
  const VISIBLE_OLD = '10000000-0000-0000-0000-0000000000a3'; // normal, 60 days old
  const LOCKED31 = '10000000-0000-0000-0000-0000000000a4'; // hidden 31 days, pinned
  const REVIVED31 = '10000000-0000-0000-0000-0000000000a5'; // hidden 31 days, revived mid-run
  const TOUCHED31 = '10000000-0000-0000-0000-0000000000a6'; // hidden 31 days, updated mid-run

  const FACT = '20000000-0000-0000-0000-000000000001';
  const FACT_LOCKED = '20000000-0000-0000-0000-000000000002';
  const FACT_CORRECTED = '20000000-0000-0000-0000-000000000003';
  const FACT_FORGOTTEN = '20000000-0000-0000-0000-000000000004';

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    const adapter = new PrismaPGlite(pglite);
    prisma = new PrismaClient({ adapter }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: testUserId,
      personaId: testPersonaId,
      discordId: '111111111111111111',
      username: 'testuser',
      personaName: 'Test Persona',
      personaPreferredName: 'Tester',
      personaContent: 'A test persona',
    });

    const systemPromptId = '00000000-0000-0000-0000-000000000004';
    await prisma.$executeRawUnsafe(`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES ('${systemPromptId}', 'Test Prompt', 'You are a test bot.', NOW())
    `);
    await prisma.$executeRawUnsafe(`
      INSERT INTO personalities (id, name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES ('${testPersonalityId}', 'TestBot', 'testbot', '${systemPromptId}', 'Test bot', 'Helpful', '${testUserId}', NOW())
    `);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('DELETE FROM memory_facts');
    await prisma.$executeRawUnsafe('DELETE FROM memories');
    await prisma.$executeRawUnsafe('DELETE FROM sync_tombstones'); // the line above fires the trigger
    await seedMemory(OLD31, 'deleted', 31);
    await seedMemory(HIDDEN29, 'deleted', 29);
    await seedMemory(VISIBLE_OLD, 'normal', 60);
  });

  /** `ageDays` sets `updated_at`, the moment a hidden row was hidden (or later). */
  async function seedMemory(
    id: string,
    visibility: string,
    ageDays: number,
    isLocked = false
  ): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO memories
        (id, personality_id, persona_id, content, message_ids, senders, visibility, is_locked, updated_at)
      VALUES
        (${id}::uuid, ${testPersonalityId}::uuid, ${testPersonaId}::uuid, 'memory content',
         '{}'::text[], '{}'::text[], ${visibility}, ${isLocked},
         NOW() - (${ageDays}::int * INTERVAL '1 day'))
    `;
  }

  async function seedFact(
    id: string,
    sourceMemoryIds: string[],
    opts: { isLocked?: boolean; tier?: string; forgotten?: boolean } = {}
  ): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO memory_facts
        (id, personality_id, persona_id, statement, salience, valid_from,
         superseded_at, forgotten, visibility, is_locked, tier, source_memory_ids,
         created_at, updated_at)
      VALUES
        (${id}::uuid, ${testPersonalityId}::uuid, ${testPersonaId}::uuid, 'a fact', 0.5,
         '2026-01-01T00:00:00Z'::timestamptz, NULL,
         ${opts.forgotten ?? false}, 'normal', ${opts.isLocked ?? false},
         ${opts.tier ?? 'observed'}, ${sourceMemoryIds}::text[],
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `;
  }

  async function memoryExists(id: string): Promise<boolean> {
    const row = await prisma.memory.findUnique({ where: { id }, select: { id: true } });
    return row !== null;
  }

  async function factVisibility(id: string): Promise<string | null> {
    const row = await prisma.memoryFact.findUnique({ where: { id }, select: { visibility: true } });
    return row?.visibility ?? null;
  }

  const DAYS = 30;

  it('erases a memory hidden 31 days', async () => {
    const result = await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS });

    expect(result).toEqual({ enabled: true, due: 1, erased: 1 });
    expect(await memoryExists(OLD31)).toBe(false);
    const tombstones = await prisma.$queryRaw`SELECT table_name, row_pk FROM sync_tombstones`;
    expect(tombstones).toEqual([{ table_name: 'memories', row_pk: OLD31 }]);
  });

  it('keeps a memory hidden 29 days', async () => {
    await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS });

    expect(await memoryExists(HIDDEN29)).toBe(true);
  });

  it('keeps a visible memory, however old', async () => {
    await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS });

    expect(await memoryExists(VISIBLE_OLD)).toBe(true);
  });

  it('erases a pinned memory hidden 31 days', async () => {
    await seedMemory(LOCKED31, 'deleted', 31, true);

    const result = await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS });

    expect(result.erased).toBe(2);
    expect(await memoryExists(LOCKED31)).toBe(false);
  });

  it('with the switch off, changes no row and counts the due ones', async () => {
    await seedMemory(LOCKED31, 'deleted', 31, true);

    const result = await eraseForgottenMemories(prisma, { enabled: false, daysToKeep: DAYS });

    expect(result).toEqual({ enabled: false, due: 2, erased: 0 });
    expect(await memoryExists(OLD31)).toBe(true);
    expect(await memoryExists(HIDDEN29)).toBe(true);
    expect(await memoryExists(VISIBLE_OLD)).toBe(true);
    expect(await memoryExists(LOCKED31)).toBe(true);
  });

  it('hides a fact that cites an erased memory in the same run', async () => {
    await seedFact(FACT, [OLD31, VISIBLE_OLD]);

    await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS });

    expect(await factVisibility(FACT)).toBe('deleted');
  });

  it('keeps a locked fact and a corrected fact that cite an erased memory', async () => {
    await seedFact(FACT_LOCKED, [OLD31], { isLocked: true });
    await seedFact(FACT_CORRECTED, [OLD31], { tier: 'corrected' });

    await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS });

    expect(await factVisibility(FACT_LOCKED)).toBe('normal');
    expect(await factVisibility(FACT_CORRECTED)).toBe('normal');
  });

  it('keeps the row of a forgotten fact', async () => {
    await seedFact(FACT_FORGOTTEN, [OLD31], { forgotten: true });

    await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS });

    expect(await factVisibility(FACT_FORGOTTEN)).toBe('normal');
  });

  it('keeps a memory revived between its pick and its delete', async () => {
    await seedMemory(REVIVED31, 'deleted', 31);
    // Revives REVIVED31 after the batch is picked and before the delete runs.
    const revivingPrisma = {
      memory: {
        count: (args: Prisma.MemoryCountArgs) => prisma.memory.count(args),
        findMany: async (args: Prisma.MemoryFindManyArgs) => {
          const picked = await prisma.memory.findMany(args);
          await prisma.$executeRaw`UPDATE memories SET visibility = 'normal' WHERE id = ${REVIVED31}::uuid`;
          return picked;
        },
      },
      $transaction: prisma.$transaction.bind(prisma),
    } as unknown as PrismaClient;

    const result = await eraseForgottenMemories(revivingPrisma, {
      enabled: true,
      daysToKeep: DAYS,
    });

    expect(result).toEqual({ enabled: true, due: 2, erased: 1 });
    expect(await memoryExists(OLD31)).toBe(false);
    expect(await memoryExists(REVIVED31)).toBe(true);
  });

  it('keeps a memory whose updated_at moved forward between its pick and its delete', async () => {
    await seedMemory(TOUCHED31, 'deleted', 31);
    // Bumps TOUCHED31's updated_at after the batch is picked: still hidden, but no
    // longer past the cutoff, so the delete must keep it.
    const touchingPrisma = {
      memory: {
        count: (args: Prisma.MemoryCountArgs) => prisma.memory.count(args),
        findMany: async (args: Prisma.MemoryFindManyArgs) => {
          const picked = await prisma.memory.findMany(args);
          await prisma.$executeRaw`UPDATE memories SET updated_at = NOW() WHERE id = ${TOUCHED31}::uuid`;
          return picked;
        },
      },
      $transaction: prisma.$transaction.bind(prisma),
    } as unknown as PrismaClient;

    const result = await eraseForgottenMemories(touchingPrisma, {
      enabled: true,
      daysToKeep: DAYS,
    });

    expect(result).toEqual({ enabled: true, due: 2, erased: 1 });
    expect(await memoryExists(OLD31)).toBe(false);
    expect(await memoryExists(TOUCHED31)).toBe(true);
  });

  it('rolls the batch back when the delete fails after the fact step ran', async () => {
    await seedFact(FACT, [OLD31]);
    // The fact step runs on the real transaction; only the hard delete is made to fail.
    const deleteFailingPrisma = {
      memory: prisma.memory,
      $executeRaw: prisma.$executeRaw.bind(prisma),
      $queryRaw: prisma.$queryRaw.bind(prisma),
      $transaction: (
        fn: (tx: Prisma.TransactionClient) => Promise<number>,
        options: Parameters<PrismaClient['$transaction']>[1]
      ) => prisma.$transaction(tx => fn(withFailingDelete(tx)), options),
    } as unknown as PrismaClient;

    await expect(
      eraseForgottenMemories(deleteFailingPrisma, { enabled: true, daysToKeep: DAYS })
    ).rejects.toThrow('delete failed');

    expect(await memoryExists(OLD31)).toBe(true);
    expect(await factVisibility(FACT)).toBe('normal');
  });
});
