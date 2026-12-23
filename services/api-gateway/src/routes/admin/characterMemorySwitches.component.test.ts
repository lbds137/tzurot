/**
 * Component Test: the character memory switch write over a REAL Prisma client
 * (PGLite). Pins what a mocked Prisma cannot: the `updatedAt` guard against a
 * real promotion run that commits around the write, and that the stored bag
 * reads back through the resolvers as the owner chose.
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { SystemSettingsSchema } from '@tzurot/common-types/schemas/api/systemSettings';
import { ARCHIVE_SUMMARY_PROMPT_VERSION } from '@tzurot/common-types/constants/memoryArchive';
import {
  resolveCondensedMemories,
  resolveRecentDaysRecap,
} from '@tzurot/common-types/utils/characterMemorySwitches';
import { runArchivePromotion } from '../../services/archivePromotion.js';
import { handleUpdateCharacterMemorySwitches } from './characterMemorySwitches.js';
import { handleUpdateSystemSettings } from './systemSettings.js';
import type { RouteDeps } from '../routeDeps.js';

const USER_ID = 'a4c10000-0000-4000-8000-0000000000a1';
const PERSONA_ID = 'a4c10000-0000-4000-8000-0000000000a2';
const DISCORD_ID = '900000000000000092';
const PERSONALITY_ID = 'a4c10000-0000-4000-8000-0000000000b1';
const SLUG = 'switch-bot';

function appFor(client: PrismaClient): express.Express {
  const deps = { prisma: client } as unknown as RouteDeps;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { userId: string }).userId = DISCORD_ID;
    next();
  });
  app.patch('/switches', handleUpdateCharacterMemorySwitches(deps));
  app.patch('/system', handleUpdateSystemSettings(deps));
  return app;
}

describe('character memory switch write (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  async function readBag(): Promise<Record<string, unknown>> {
    const row = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    return row.systemSettings as Record<string, unknown>;
  }

  async function resetBag(extra: Record<string, unknown> = {}): Promise<void> {
    await prisma.adminSettings.update({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      data: { systemSettings: { archivePromotionEnabled: true, futureKey: 'kept', ...extra } },
    });
  }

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
      VALUES (${PERSONALITY_ID}::uuid, 'SwitchBot', ${SLUG}, 'A character', 'Steady', ${USER_ID}::uuid, NOW())
    `;
    // Full coverage, so a promotion run has this character as its candidate.
    await prisma.memory.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        id: randomUUID(),
        personalityId: PERSONALITY_ID,
        content: `memory ${i}`,
        lastRetrievedAt: new Date(),
        chunkGroupId: null,
        summaryStatus: 'done',
        summaryPromptVersion: ARCHIVE_SUMMARY_PROMPT_VERSION,
      })),
    });
    await prisma.adminSettings.create({
      data: { id: ADMIN_SETTINGS_SINGLETON_ID, systemSettings: {} },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  beforeEach(async () => {
    await resetBag();
  });

  it('MEM-ARCH-040: keeps the promoted slug and the switch when a promotion commits between the read and the write', async () => {
    let promotions = 0;
    let writes = 0;
    const racing = new Proxy(prisma, {
      get(target, prop) {
        if (prop !== 'adminSettings') {
          return Reflect.get(target, prop);
        }
        return {
          upsert: async (args: Parameters<PrismaClient['adminSettings']['upsert']>[0]) => {
            const row = await target.adminSettings.upsert(args);
            if (promotions === 0) {
              const result = await runArchivePromotion({ prisma: target });
              promotions = result.promoted.length;
            }
            return row;
          },
          updateMany: (args: Parameters<PrismaClient['adminSettings']['updateMany']>[0]) => {
            writes += 1;
            return target.adminSettings.updateMany(args);
          },
        };
      },
    }) as unknown as PrismaClient;

    const res = await request(appFor(racing))
      .patch('/switches')
      .send({ personalityId: PERSONALITY_ID, recap: 'off' });

    expect(res.status).toBe(200);
    const bag = await readBag();
    expect(bag.archiveSplitRenderPersonalities).toEqual([SLUG]);
    expect(bag.characterMemorySwitches).toEqual({ [PERSONALITY_ID]: { recap: 'off' } });
    expect(bag.futureKey).toBe('kept');
    // The race really happened: one promotion, and the first write lost to it.
    expect(promotions).toBe(1);
    expect(writes).toBe(2);
  });

  it('MEM-ARCH-040: keeps the switch and the promoted slug when the write lands between the promotion snapshot and its transaction', async () => {
    let writeStatus = 0;
    const order: string[] = [];
    const racing = new Proxy(prisma, {
      get(target, prop) {
        if (prop === 'adminSettings') {
          return {
            findUnique: async (
              args: Parameters<PrismaClient['adminSettings']['findUnique']>[0]
            ) => {
              order.push('snapshot');
              return target.adminSettings.findUnique(args);
            },
          };
        }
        if (prop !== 'personality') {
          return Reflect.get(target, prop);
        }
        return {
          findMany: async (args: Parameters<PrismaClient['personality']['findMany']>[0]) => {
            const rows = await target.personality.findMany(args);
            const res = await request(appFor(target))
              .patch('/switches')
              .send({ personalityId: PERSONALITY_ID, recap: 'off' });
            writeStatus = res.status;
            order.push('switch write');
            return rows;
          },
        };
      },
    }) as unknown as PrismaClient;

    const result = await runArchivePromotion({ prisma: racing });

    expect(writeStatus).toBe(200);
    // The interleave really happened: the write landed after the batch snapshot.
    expect(order).toEqual(['snapshot', 'switch write']);
    expect(result.promoted.map(p => p.slug)).toEqual([SLUG]);
    const bag = await readBag();
    expect(bag.characterMemorySwitches).toEqual({ [PERSONALITY_ID]: { recap: 'off' } });
    expect(bag.archiveSplitRenderPersonalities).toEqual([SLUG]);
    expect(bag.futureKey).toBe('kept');
  });

  it('makes a system-settings write holding the earlier token conflict', async () => {
    // Cleared so the updatedBy assertion below can only be met by this write.
    await prisma.adminSettings.update({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      data: { updatedBy: null },
    });
    const before = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });

    const written = await request(appFor(prisma))
      .patch('/switches')
      .send({ personalityId: PERSONALITY_ID, recap: 'off' });
    expect(written.status).toBe(200);
    expect(written.body.updatedAt).not.toBe(before.updatedAt.toISOString());

    const stale = await request(appFor(prisma))
      .patch('/system')
      .send({
        expectedUpdatedAt: before.updatedAt.toISOString(),
        patch: { recentDaysDigestForEveryone: true },
      });

    expect(stale.status).toBe(409);
    const row = await prisma.adminSettings.findUniqueOrThrow({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    });
    expect(row.updatedBy).toBe(USER_ID);
    expect(await readBag()).not.toHaveProperty('recentDaysDigestForEveryone');
  });

  it('MEM-ARCH-040: drops the entry of a character that has no row', async () => {
    await resetBag({ characterMemorySwitches: { [randomUUID()]: { recap: 'off' } } });

    const res = await request(appFor(prisma))
      .patch('/switches')
      .send({ personalityId: PERSONALITY_ID, recap: 'on' });

    expect(res.status).toBe(200);
    expect((await readBag()).characterMemorySwitches).toEqual({
      [PERSONALITY_ID]: { recap: 'on' },
    });
  });

  describe.each([
    ['listed', [SLUG]],
    ['not listed', [] as string[]],
  ])('with the slug %s', (_label, slugs) => {
    const listed = slugs.length > 0;

    it.each([
      ['on', { condensed: 'on', recap: 'on' }, true],
      ['off', { condensed: 'off', recap: 'off' }, false],
      ['cleared', { condensed: 'automatic', recap: 'default' }, listed],
    ])('the resolvers read a stored "%s" choice', async (_choice, change, enabled) => {
      await resetBag({
        archiveSplitRenderPersonalities: slugs,
        recentDaysDigestPersonalities: slugs,
        // A prior opposite entry, so "cleared" has something to remove.
        characterMemorySwitches: {
          [PERSONALITY_ID]: listed
            ? { condensed: 'off', recap: 'off' }
            : { condensed: 'on', recap: 'on' },
        },
      });

      const res = await request(appFor(prisma))
        .patch('/switches')
        .send({ personalityId: PERSONALITY_ID, ...change });
      expect(res.status).toBe(200);

      const bag = await readBag();
      const settings = {
        // Everyone off: the list and the stored choice alone decide the recap.
        recentDaysDigestForEveryone: false,
        characterMemorySwitches: SystemSettingsSchema.shape.characterMemorySwitches.parse(
          bag.characterMemorySwitches
        ),
        archiveSplitRenderPersonalities:
          SystemSettingsSchema.shape.archiveSplitRenderPersonalities.parse(
            bag.archiveSplitRenderPersonalities
          ),
        recentDaysDigestPersonalities:
          SystemSettingsSchema.shape.recentDaysDigestPersonalities.parse(
            bag.recentDaysDigestPersonalities
          ),
      };
      const character = { id: PERSONALITY_ID, slug: SLUG };
      expect(resolveCondensedMemories(character, settings).enabled).toBe(enabled);
      expect(resolveRecentDaysRecap(character, settings).enabled).toBe(enabled);
    });
  });
});
