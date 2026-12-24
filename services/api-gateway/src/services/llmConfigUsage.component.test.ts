/**
 * Integration Test: llmConfigUsage
 *
 * Runs the delete-usage probes and the default-slot lookup against PGLite, so
 * each pointer kind is checked against the real schema and foreign keys.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import {
  generateUserUuid,
  generatePersonaUuid,
  generateLlmConfigUuid,
  generatePersonalityUuid,
  generateUserPersonalityConfigUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import {
  createTestPGlite,
  setupTestEnvironment,
  loadPGliteSchema,
  seedUserWithPersona,
  type TestEnvironment,
} from '@tzurot/test-utils';
import { findOccupiedDefaultSlots, getLlmConfigDeleteUsage } from './llmConfigUsage.js';

const NONE = {
  ownDefaultChat: false,
  ownDefaultVision: false,
  ownCharacterChat: false,
  ownCharacterVision: false,
  characterChatDefault: false,
  characterVisionDefault: false,
  otherPeople: false,
};

describe('llmConfigUsage Integration', () => {
  let testEnv: TestEnvironment;
  let pglite: PGlite;
  let prisma: PrismaClient;
  let ownerUserId: string;
  let otherUserId: string;
  let presetId: string;
  let personalityId: string;

  const OWNER_DISCORD_ID = '11111111111111111111';
  const OTHER_DISCORD_ID = '22222222222222222222';

  beforeAll(async () => {
    testEnv = await setupTestEnvironment();

    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    const adapter = new PrismaPGlite(pglite);
    prisma = new PrismaClient({ adapter }) as PrismaClient;
  }, 30000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    // Order matters due to foreign keys: dependants first, users last.
    await prisma.userPersonalityConfig.deleteMany({});
    await prisma.personalityDefaultConfig.deleteMany({});
    await prisma.personalityVisionDefaultConfig.deleteMany({});
    await prisma.adminSettings.deleteMany({});
    await prisma.llmConfig.deleteMany({});
    await prisma.personality.deleteMany({});
    await prisma.user.deleteMany({});

    ownerUserId = generateUserUuid(OWNER_DISCORD_ID);
    otherUserId = generateUserUuid(OTHER_DISCORD_ID);
    await seedUserWithPersona(prisma, {
      userId: ownerUserId,
      personaId: generatePersonaUuid('usage-owner', ownerUserId),
      discordId: OWNER_DISCORD_ID,
      username: 'usage-owner',
      personaName: 'usage-owner',
    });
    await seedUserWithPersona(prisma, {
      userId: otherUserId,
      personaId: generatePersonaUuid('usage-other', otherUserId),
      discordId: OTHER_DISCORD_ID,
      username: 'usage-other',
      personaName: 'usage-other',
    });

    presetId = generateLlmConfigUuid('usage-preset');
    await prisma.llmConfig.create({
      data: {
        id: presetId,
        name: 'Usage Preset',
        model: 'model-usage',
        provider: 'openrouter',
        isGlobal: false,
        ownerId: ownerUserId,
        contextWindowTokens: 100000,
      },
    });

    personalityId = generatePersonalityUuid('usage-personality');
    await prisma.personality.create({
      data: {
        id: personalityId,
        name: 'usage-personality',
        slug: 'usage-personality',
        displayName: 'Usage',
        characterInfo: 'Usage character info',
        personalityTraits: 'Usage traits',
        ownerId: ownerUserId,
      },
    });
  });

  describe('getLlmConfigDeleteUsage', () => {
    it('reports nothing for an unused preset', async () => {
      const usage = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: true,
      });

      expect(usage).toEqual(NONE);
    });

    it('flags the owner default chat preset, and other people via the other user default', async () => {
      await prisma.user.update({
        where: { id: ownerUserId },
        data: { defaultLlmConfigId: presetId },
      });

      const own = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(own).toEqual({ ...NONE, ownDefaultChat: true });

      await prisma.user.update({
        where: { id: ownerUserId },
        data: { defaultLlmConfigId: null },
      });
      await prisma.user.update({
        where: { id: otherUserId },
        data: { defaultLlmConfigId: presetId },
      });

      const others = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(others).toEqual({ ...NONE, otherPeople: true });
    });

    it('flags the owner default vision preset, and other people via the other user vision default', async () => {
      await prisma.user.update({
        where: { id: ownerUserId },
        data: { defaultVisionConfigId: presetId },
      });

      const own = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(own).toEqual({ ...NONE, ownDefaultVision: true });

      await prisma.user.update({
        where: { id: ownerUserId },
        data: { defaultVisionConfigId: null },
      });
      await prisma.user.update({
        where: { id: otherUserId },
        data: { defaultVisionConfigId: presetId },
      });

      const others = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(others).toEqual({ ...NONE, otherPeople: true });
    });

    it('flags the owner character chat override only when chat overrides are included', async () => {
      await prisma.userPersonalityConfig.create({
        data: {
          id: generateUserPersonalityConfigUuid(ownerUserId, personalityId),
          userId: ownerUserId,
          personalityId,
          llmConfigId: presetId,
        },
      });

      const excluded = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(excluded).toEqual(NONE);

      const included = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: true,
      });
      expect(included).toEqual({ ...NONE, ownCharacterChat: true });
    });

    it('flags other people through another user character chat override only when chat overrides are included', async () => {
      await prisma.userPersonalityConfig.create({
        data: {
          id: generateUserPersonalityConfigUuid(otherUserId, personalityId),
          userId: otherUserId,
          personalityId,
          llmConfigId: presetId,
        },
      });

      const excluded = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(excluded).toEqual(NONE);

      const included = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: true,
      });
      expect(included).toEqual({ ...NONE, otherPeople: true });
    });

    it('flags the owner character vision override, and other people via another user vision override', async () => {
      await prisma.userPersonalityConfig.create({
        data: {
          id: generateUserPersonalityConfigUuid(ownerUserId, personalityId),
          userId: ownerUserId,
          personalityId,
          visionConfigId: presetId,
        },
      });

      const own = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(own).toEqual({ ...NONE, ownCharacterVision: true });

      await prisma.userPersonalityConfig.deleteMany({});
      await prisma.userPersonalityConfig.create({
        data: {
          id: generateUserPersonalityConfigUuid(otherUserId, personalityId),
          userId: otherUserId,
          personalityId,
          visionConfigId: presetId,
        },
      });

      const others = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(others).toEqual({ ...NONE, otherPeople: true });
    });

    it('flags a character vision default', async () => {
      await prisma.personalityVisionDefaultConfig.create({
        data: { personalityId, llmConfigId: presetId },
      });

      const usage = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(usage).toEqual({ ...NONE, characterVisionDefault: true });
    });

    it('flags a character chat default only when chat overrides are included', async () => {
      await prisma.personalityDefaultConfig.create({
        data: { personalityId, llmConfigId: presetId },
      });

      const excluded = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: false,
      });
      expect(excluded).toEqual(NONE);

      const included = await getLlmConfigDeleteUsage(prisma, {
        configId: presetId,
        userId: ownerUserId,
        includeChatOverrides: true,
      });
      expect(included).toEqual({ ...NONE, characterChatDefault: true });
    });
  });

  describe('findOccupiedDefaultSlots', () => {
    it('returns no slots when no admin default points at the config', async () => {
      await prisma.adminSettings.create({ data: { id: ADMIN_SETTINGS_SINGLETON_ID } });

      expect(await findOccupiedDefaultSlots(prisma, presetId)).toEqual([]);
    });

    it('returns no slots when the admin settings row does not exist', async () => {
      expect(await findOccupiedDefaultSlots(prisma, presetId)).toEqual([]);
    });

    it.each([
      ['globalDefaultLlmConfigId', 'global chat default'],
      ['globalDefaultVisionConfigId', 'global vision default'],
      ['freeDefaultLlmConfigId', 'free-tier chat default'],
      ['freeDefaultVisionConfigId', 'free-tier vision default'],
    ] as const)('returns the label for the %s slot', async (field, label) => {
      await prisma.adminSettings.create({
        data: { id: ADMIN_SETTINGS_SINGLETON_ID, [field]: presetId },
      });

      expect(await findOccupiedDefaultSlots(prisma, presetId)).toEqual([label]);
    });
  });
});
