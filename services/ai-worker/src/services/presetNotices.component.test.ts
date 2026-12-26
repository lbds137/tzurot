/**
 * Component test: reply-time preset-change notice lookup against PGLite.
 *
 * Verifies live vs stale notice filtering, database deletion of stale rows,
 * and repeat reads returning the same live id before an ack arrives (which is
 * why bot-client claims notice ids in memory across concurrent replies).
 */

import type { PGlite } from '@electric-sql/pglite';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  generateLlmConfigUuid,
  generatePersonaUuid,
  generateUserUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadPresetNotices } from './presetNotices.js';

const PICKER_DISCORD_ID = '410000000000000001';
const PICKER_USER_ID = generateUserUuid(PICKER_DISCORD_ID);
const PICKER_PERSONA_ID = generatePersonaUuid('picker', PICKER_USER_ID);
const LIVE_CONFIG_ID = generateLlmConfigUuid('preset-notices-live');
const DROPPED_CONFIG_ID = generateLlmConfigUuid('preset-notices-dropped');

describe('loadPresetNotices (PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
  }, 30000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  beforeEach(async () => {
    await prisma.presetChangeNotice.deleteMany({});
    await prisma.llmConfig.deleteMany({});
    await prisma.user.deleteMany({});

    await seedUserWithPersona(prisma, {
      userId: PICKER_USER_ID,
      personaId: PICKER_PERSONA_ID,
      discordId: PICKER_DISCORD_ID,
      username: 'picker',
      personaName: 'picker',
    });

    await prisma.llmConfig.createMany({
      data: [
        {
          id: LIVE_CONFIG_ID,
          name: 'Live Preset',
          model: 'vendor/live-model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: PICKER_USER_ID,
          contextWindowTokens: 100000,
        },
        {
          id: DROPPED_CONFIG_ID,
          name: 'Dropped Preset',
          model: 'vendor/dropped-model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: PICKER_USER_ID,
          contextWindowTokens: 100000,
        },
      ],
    });

    // Picker selects only the live preset; the dropped preset is no longer picked.
    await prisma.user.update({
      where: { id: PICKER_USER_ID },
      data: { defaultLlmConfigId: LIVE_CONFIG_ID },
    });
  });

  it('returns only the live notice, deletes the stale row, and repeats the live id until acked', async () => {
    const liveRow = await prisma.presetChangeNotice.create({
      data: {
        userId: PICKER_USER_ID,
        llmConfigId: LIVE_CONFIG_ID,
        presetName: 'Live Preset',
        changeKind: 'updated',
      },
    });
    const staleRow = await prisma.presetChangeNotice.create({
      data: {
        userId: PICKER_USER_ID,
        llmConfigId: DROPPED_CONFIG_ID,
        presetName: 'Dropped Preset',
        changeKind: 'updated',
      },
    });

    const first = await loadPresetNotices(prisma, PICKER_USER_ID);
    expect(first).toEqual({
      presetNotices: [{ presetName: 'Live Preset', changeKind: 'updated' }],
      presetNoticeIds: [liveRow.id],
    });

    const remainingRows = await prisma.presetChangeNotice.findMany({
      where: { userId: PICKER_USER_ID },
      select: { id: true },
    });
    expect(remainingRows.map(row => row.id)).toEqual([liveRow.id]);
    expect(remainingRows.some(row => row.id === staleRow.id)).toBe(false);

    // Second lookup before any ack returns the same live id (why bot-client claims ids in memory).
    const second = await loadPresetNotices(prisma, PICKER_USER_ID);
    expect(second).toEqual(first);
  });
});
