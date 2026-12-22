/**
 * Component test: archive auto-promotion over a REAL Prisma client (PGLite).
 * Pins the acceptance behavior a mocked-prisma unit test cannot observe: the
 * optimistic-concurrency settings write against Prisma's actual row, that a
 * promotion leaves the character row alone, and that a character deleted
 * mid-batch rolls the settings-list appends back (one transaction).
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { ARCHIVE_SUMMARY_PROMPT_VERSION } from '@tzurot/common-types/constants/memoryArchive';
import { runArchivePromotion } from './archivePromotion.js';

const USER_ID = 'a4c00000-0000-4000-8000-0000000000a1';
const PERSONA_ID = 'a4c00000-0000-4000-8000-0000000000a2';
const DISCORD_ID = '900000000000000091';

const PERSONALITY_FULL = 'a4c00000-0000-4000-8000-0000000000b1'; // 100/100 coverage
const PERSONALITY_PARTIAL = 'a4c00000-0000-4000-8000-0000000000b2'; // 47/50 coverage
const PERSONALITY_OPTED_OUT = 'a4c00000-0000-4000-8000-0000000000b3'; // 100/100 coverage, opted out
const PERSONALITY_DOOMED = 'a4c00000-0000-4000-8000-0000000000b4'; // created and deleted mid-batch

/**
 * Wrap a prisma client so the batch snapshot (`personality.findMany`) returns
 * its real rows and THEN one character is really deleted, leaving the
 * promotion transaction to run against a row that is gone.
 */
function withDeletionAfterSnapshot(prisma: PrismaClient, personalityId: string): PrismaClient {
  return new Proxy(prisma, {
    get(target, prop) {
      if (prop === 'personality') {
        return {
          findMany: async (args: Parameters<PrismaClient['personality']['findMany']>[0]) => {
            const rows = await target.personality.findMany(args);
            await target.personality.delete({ where: { id: personalityId } });
            return rows;
          },
        };
      }
      return Reflect.get(target, prop);
    },
  }) as unknown as PrismaClient;
}

/**
 * Resets the mutable state each test asserts against, the settings bag, back
 * to just the kill switch plus the standing opt-out entry, so every `it()`
 * starts from the same baseline `beforeAll` left, regardless of what an
 * earlier test did. The memory and personality rows are read-only to
 * `runArchivePromotion` and stay shared across tests.
 *
 * The opt-out entry for `opted-out-coverage` is what keeps that third,
 * always-100%-coverage fixture INERT in every case that isn't about opt-out
 * — without it, that personality would be a candidate (and get promoted) in
 * every other test, breaking their exact-list assertions.
 */
async function resetPromotionState(prisma: PrismaClient): Promise<void> {
  await prisma.adminSettings.update({
    where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    data: {
      systemSettings: {
        archivePromotionEnabled: true,
        archivePromotionOptOutPersonalities: ['opted-out-coverage'],
      },
    },
  });
}

async function seedMemories(
  prisma: PrismaClient,
  personalityId: string,
  total: number,
  doneCount: number
): Promise<void> {
  const now = new Date();
  const data = Array.from({ length: total }, (_, i) => ({
    id: randomUUID(),
    personalityId,
    content: `memory ${i}`,
    lastRetrievedAt: now,
    chunkGroupId: null,
    summaryStatus: i < doneCount ? 'done' : null,
    summaryPromptVersion: i < doneCount ? ARCHIVE_SUMMARY_PROMPT_VERSION : null,
  }));
  await prisma.memory.createMany({ data });
}

describe('runArchivePromotion (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER_ID,
      personaId: PERSONA_ID,
      discordId: DISCORD_ID,
    });

    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_FULL}::uuid, 'FullBot', 'full-coverage', 'Full character', 'Thorough', ${USER_ID}::uuid, NOW()),
             (${PERSONALITY_PARTIAL}::uuid, 'PartialBot', 'partial-coverage', 'Partial character', 'Incomplete', ${USER_ID}::uuid, NOW()),
             (${PERSONALITY_OPTED_OUT}::uuid, 'OptOutBot', 'opted-out-coverage', 'Opted-out character', 'Excluded', ${USER_ID}::uuid, NOW())
    `;

    await seedMemories(prisma, PERSONALITY_FULL, 100, 100);
    await seedMemories(prisma, PERSONALITY_PARTIAL, 50, 47);
    await seedMemories(prisma, PERSONALITY_OPTED_OUT, 50, 50);

    await prisma.adminSettings.create({
      data: {
        id: ADMIN_SETTINGS_SINGLETON_ID,
        systemSettings: { archivePromotionEnabled: true },
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('MEM-ARCH-033: promotes the 100% personality into both lists and leaves its character row untouched; the 94% one is left out', async () => {
    await resetPromotionState(prisma);
    const characterBefore = await prisma.personality.findUniqueOrThrow({
      where: { id: PERSONALITY_FULL },
    });

    const result = await runArchivePromotion({ prisma });

    expect(result.enabled).toBe(true);
    const promotedSlugs = result.promoted.map(p => p.slug);
    expect(promotedSlugs).toContain('full-coverage');
    expect(promotedSlugs).not.toContain('partial-coverage');

    const settingsRow = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    const bag = settingsRow.systemSettings as Record<string, unknown>;
    expect(bag.archiveSplitRenderPersonalities).toEqual(['full-coverage']);
    expect(bag.recentDaysDigestPersonalities).toEqual(['full-coverage']);

    const characterAfter = await prisma.personality.findUniqueOrThrow({
      where: { id: PERSONALITY_FULL },
    });
    expect(characterAfter.configDefaults).toBeNull();
    expect(characterAfter.updatedAt).toEqual(characterBefore.updatedAt);
  });

  it('MEM-ARCH-033: converges a split-listed personality that is missing the digest listing', async () => {
    await resetPromotionState(prisma);
    await prisma.adminSettings.update({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      data: {
        systemSettings: {
          archivePromotionEnabled: true,
          archivePromotionOptOutPersonalities: ['opted-out-coverage'],
          archiveSplitRenderPersonalities: ['full-coverage'],
        },
      },
    });

    const result = await runArchivePromotion({ prisma });

    const fullPromotion = result.promoted.find(p => p.slug === 'full-coverage');
    expect(fullPromotion).toBeDefined();
    expect(fullPromotion?.writes).toEqual({
      archiveSplitRender: false,
      recentDaysDigest: true,
    });
    expect(result.skipped.alreadyListed).toBe(0);

    const settingsRow = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    const bag = settingsRow.systemSettings as Record<string, unknown>;
    expect(bag.archiveSplitRenderPersonalities).toEqual(['full-coverage']);
    expect(bag.recentDaysDigestPersonalities).toEqual(['full-coverage']);

    expect(result.evaluated).toBe(
      result.promoted.length +
        result.skipped.notReady +
        result.skipped.optedOut +
        result.skipped.alreadyListed +
        result.skipped.conflicted
    );
  });

  it('idempotence: a second run promotes nothing further and each list keeps exactly one copy of the slug', async () => {
    await resetPromotionState(prisma);

    const first = await runArchivePromotion({ prisma });
    expect(first.promoted.map(p => p.slug)).toContain('full-coverage');

    const second = await runArchivePromotion({ prisma });
    expect(second.promoted).toHaveLength(0);
    expect(second.skipped.alreadyListed).toBeGreaterThanOrEqual(1);

    const settingsRow = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    const bag = settingsRow.systemSettings as Record<string, unknown>;
    expect(bag.archiveSplitRenderPersonalities).toEqual(['full-coverage']);
    expect(bag.recentDaysDigestPersonalities).toEqual(['full-coverage']);
  });

  it('MEM-ARCH-034: opt-out: a personality at the gate whose slug is on the opt-out list is never promoted', async () => {
    await resetPromotionState(prisma);
    // Its own bag, not just the reset baseline, so every count below is
    // exact: full-coverage already listed, opted-out-coverage opted out,
    // partial-coverage below the gate — one personality per disposition.
    await prisma.adminSettings.update({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      data: {
        systemSettings: {
          archivePromotionEnabled: true,
          archivePromotionOptOutPersonalities: ['opted-out-coverage'],
          archiveSplitRenderPersonalities: ['full-coverage'],
          recentDaysDigestPersonalities: ['full-coverage'],
        },
      },
    });

    const result = await runArchivePromotion({ prisma });

    expect(result.promoted).toHaveLength(0);
    expect(result.skipped.optedOut).toBe(1);
    expect(result.skipped.alreadyListed).toBe(1);
    expect(result.skipped.notReady).toBe(1);

    const settingsRow = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    const bag = settingsRow.systemSettings as Record<string, unknown>;
    expect(bag.archiveSplitRenderPersonalities).toEqual(['full-coverage']);
    expect(bag.recentDaysDigestPersonalities).toEqual(['full-coverage']);
  });

  it('MEM-ARCH-036: a character deleted after the batch snapshot leaves both lists unchanged', async () => {
    await resetPromotionState(prisma);
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_DOOMED}::uuid, 'DoomedBot', 'deleted-mid-batch', 'Doomed character', 'Fleeting', ${USER_ID}::uuid, NOW())
    `;
    await seedMemories(prisma, PERSONALITY_DOOMED, 50, 50);
    await prisma.adminSettings.update({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      data: {
        systemSettings: {
          archivePromotionEnabled: true,
          archivePromotionOptOutPersonalities: ['opted-out-coverage', 'full-coverage'],
        },
      },
    });

    const result = await runArchivePromotion({
      prisma: withDeletionAfterSnapshot(prisma, PERSONALITY_DOOMED),
    });

    expect(result.promoted).toHaveLength(0);
    expect(result.skipped.conflicted).toBe(1);

    const settingsRow = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    const bag = settingsRow.systemSettings as Record<string, unknown>;
    expect(bag.archiveSplitRenderPersonalities).toBeUndefined();
    expect(bag.recentDaysDigestPersonalities).toBeUndefined();
  });

  it('MEM-ARCH-037: a malformed render list refuses every write and is never rewritten', async () => {
    await resetPromotionState(prisma);
    await prisma.adminSettings.update({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      data: {
        systemSettings: {
          archivePromotionEnabled: true,
          archivePromotionOptOutPersonalities: ['opted-out-coverage'],
          archiveSplitRenderPersonalities: ['legacy-persona', 7],
        },
      },
    });

    const result = await runArchivePromotion({ prisma });

    expect(result.promoted).toHaveLength(0);
    expect(result.skipped.conflicted).toBe(1);

    const settingsRow = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    const bag = settingsRow.systemSettings as Record<string, unknown>;
    expect(bag.archiveSplitRenderPersonalities).toEqual(['legacy-persona', 7]);
    expect(bag.recentDaysDigestPersonalities).toBeUndefined();
  });
});
