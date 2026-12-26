/**
 * Integration Test: LlmConfigService
 *
 * Tests the LlmConfigService against a real database:
 * - CRUD operations work with actual Prisma queries
 * - Scope-based access control (GLOBAL vs USER)
 * - Name uniqueness validation
 * - Delete constraint checking
 *
 * Uses PGLite for fast, isolated database tests.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  generateUserUuid,
  generatePersonaUuid,
  generateLlmConfigUuid,
  generatePersonalityUuid,
  generateUserPersonalityConfigUuid,
  newLlmConfigId,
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
import { LlmConfigService, type LlmConfigScope } from './LlmConfigService.js';

describe('LlmConfigService Integration', () => {
  let testEnv: TestEnvironment;
  let pglite: PGlite;
  let prisma: PrismaClient;
  let service: LlmConfigService;
  let testUserId: string;
  let adminUserId: string;

  const TEST_DISCORD_ID = '12345678901234567890';
  const ADMIN_DISCORD_ID = '98765432109876543210';

  beforeAll(async () => {
    testEnv = await setupTestEnvironment();

    // Set up PGLite with Prisma
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    const adapter = new PrismaPGlite(pglite);
    prisma = new PrismaClient({ adapter }) as PrismaClient;

    // Create service (no cache for integration tests)
    service = new LlmConfigService(prisma);
  }, 30000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    // Clean up test data - order matters due to foreign keys.
    // Users must be deleted BEFORE personas because
    // users.default_persona_id is a Restrict FK (user cascade-deletes its own
    // personas via the reverse owner FK).
    await prisma.presetChangeNotice.deleteMany({});
    await prisma.userPersonalityConfig.deleteMany({});
    await prisma.personalityDefaultConfig.deleteMany({});
    await prisma.llmConfig.deleteMany({});
    await prisma.personality.deleteMany({});
    await prisma.user.deleteMany({});

    // Create test users. users.default_persona_id is NOT NULL, so
    // each user must be seeded with a matching persona via the CTE helper.
    testUserId = generateUserUuid(TEST_DISCORD_ID);
    adminUserId = generateUserUuid(ADMIN_DISCORD_ID);

    await seedUserWithPersona(prisma, {
      userId: testUserId,
      personaId: generatePersonaUuid('test-user', testUserId),
      discordId: TEST_DISCORD_ID,
      username: 'test-user',
      personaName: 'test-user',
    });
    await seedUserWithPersona(prisma, {
      userId: adminUserId,
      personaId: generatePersonaUuid('admin-user', adminUserId),
      discordId: ADMIN_DISCORD_ID,
      username: 'admin-user',
      personaName: 'admin-user',
    });
  });

  describe('create', () => {
    it('should create a global config with GLOBAL scope', async () => {
      const scope: LlmConfigScope = { type: 'GLOBAL' };
      const data = {
        name: 'Global Preset',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        description: 'A global preset',
        contextWindowTokens: 100000,
      };

      const config = await service.create(scope, data, adminUserId);

      expect(config.name).toBe('Global Preset');
      expect(config.model).toBe('anthropic/claude-sonnet-4');
      expect(config.isGlobal).toBe(true);
      expect(config.ownerId).toBe(adminUserId);
    });

    it('should create a user config with USER scope', async () => {
      const scope: LlmConfigScope = {
        type: 'USER',
        userId: testUserId,
        discordId: TEST_DISCORD_ID,
      };
      const data = {
        name: 'My Preset',
        model: 'openai/gpt-4o',
        provider: 'openrouter',
      };

      const config = await service.create(scope, data, testUserId);

      expect(config.name).toBe('My Preset');
      expect(config.isGlobal).toBe(false);
      expect(config.ownerId).toBe(testUserId);
    });

    it('should apply default values for optional fields', async () => {
      const scope: LlmConfigScope = {
        type: 'USER',
        userId: testUserId,
        discordId: TEST_DISCORD_ID,
      };
      const data = {
        name: 'Minimal Preset',
        model: 'test-model',
        provider: 'openrouter',
      };

      const config = await service.create(scope, data, testUserId);

      // Check defaults are applied (memory/context-limit settings are no longer
      // on the LlmConfig — they resolve via the config cascade — so the surviving
      // defaulted column is contextWindowTokens).
      expect(config.provider).toBe('openrouter');
      expect(config.contextWindowTokens).toBeGreaterThan(0);
    });
  });

  describe('list', () => {
    beforeEach(async () => {
      // Create a mix of global and user configs
      await prisma.llmConfig.createMany({
        data: [
          {
            id: generateLlmConfigUuid('global-1'),
            name: 'Global Default',
            model: 'model-1',
            provider: 'openrouter',
            isGlobal: true,
            ownerId: adminUserId,
            contextWindowTokens: 100000,
          },
          {
            id: generateLlmConfigUuid('global-2'),
            name: 'Global Alt',
            model: 'model-2',
            provider: 'openrouter',
            isGlobal: true,
            ownerId: adminUserId,
            contextWindowTokens: 100000,
          },
          {
            id: generateLlmConfigUuid('user-1'),
            name: 'User Preset',
            model: 'model-3',
            provider: 'openrouter',
            isGlobal: false,
            ownerId: testUserId,
            contextWindowTokens: 100000,
          },
        ],
      });
    });

    it('should list all configs with GLOBAL scope', async () => {
      const scope: LlmConfigScope = { type: 'GLOBAL' };

      const configs = await service.list(scope);

      expect(configs).toHaveLength(3);
      expect(configs.map(c => c.name)).toContain('Global Default');
      expect(configs.map(c => c.name)).toContain('Global Alt');
      expect(configs.map(c => c.name)).toContain('User Preset');
    });

    it('should list global configs + user configs with USER scope', async () => {
      const scope: LlmConfigScope = {
        type: 'USER',
        userId: testUserId,
        discordId: TEST_DISCORD_ID,
      };

      const configs = await service.list(scope);

      expect(configs).toHaveLength(3);
      // Should include global configs
      expect(configs.some(c => c.name === 'Global Default')).toBe(true);
      expect(configs.some(c => c.name === 'Global Alt')).toBe(true);
      // Should include user's own config
      expect(configs.some(c => c.name === 'User Preset')).toBe(true);
    });

    it('should not include other users configs in USER scope', async () => {
      // Create another user's config
      const otherUserId = generateUserUuid('other-user');
      await seedUserWithPersona(prisma, {
        userId: otherUserId,
        personaId: generatePersonaUuid('other', otherUserId),
        discordId: 'other-discord-id',
        username: 'other',
        personaName: 'other',
      });
      await prisma.llmConfig.create({
        data: {
          id: generateLlmConfigUuid('other-user-config'),
          name: 'Other User Preset',
          model: 'model-x',
          provider: 'openrouter',
          isGlobal: false,
          ownerId: otherUserId,
          contextWindowTokens: 100000,
        },
      });

      const scope: LlmConfigScope = {
        type: 'USER',
        userId: testUserId,
        discordId: TEST_DISCORD_ID,
      };
      const configs = await service.list(scope);

      // Should not include other user's private config
      expect(configs.some(c => c.name === 'Other User Preset')).toBe(false);
    });
  });

  describe('update', () => {
    let configId: string;

    beforeEach(async () => {
      configId = generateLlmConfigUuid('update-test');
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'Original Name',
          model: 'original-model',
          provider: 'openrouter',
          isGlobal: false,
          ownerId: testUserId,
          contextWindowTokens: 100000,
        },
      });
    });

    it('should update config fields', async () => {
      const updated = await service.update(
        configId,
        {
          name: 'Updated Name',
          model: 'new-model',
          provider: 'openrouter',
          contextWindowTokens: 90000,
        },
        { editorDiscordId: 'test-discord-id' }
      );

      expect(updated.name).toBe('Updated Name');
      expect(updated.model).toBe('new-model');
      expect(updated.contextWindowTokens).toBe(90000);
    });

    it('should only update provided fields', async () => {
      const original = await service.getById(configId);

      await service.update(
        configId,
        { name: 'Only Name Changed' },
        { editorDiscordId: 'test-discord-id' }
      );

      const updated = await service.getById(configId);
      expect(updated?.name).toBe('Only Name Changed');
      expect(updated?.model).toBe(original?.model);
    });
  });

  describe('delete', () => {
    it('should delete a config', async () => {
      const configId = generateLlmConfigUuid('delete-test');
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'To Delete',
          model: 'model',
          provider: 'openrouter',
          isGlobal: false,
          ownerId: testUserId,
          contextWindowTokens: 100000,
        },
      });

      await service.delete(configId);

      const config = await service.getById(configId);
      expect(config).toBeNull();
    });
  });

  describe('checkNameExists', () => {
    beforeEach(async () => {
      await prisma.llmConfig.create({
        data: {
          id: generateLlmConfigUuid('existing-global'),
          name: 'Existing Global',
          model: 'model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: adminUserId,
          contextWindowTokens: 100000,
        },
      });
      await prisma.llmConfig.create({
        data: {
          id: generateLlmConfigUuid('existing-user'),
          name: 'Existing User',
          model: 'model',
          provider: 'openrouter',
          isGlobal: false,
          ownerId: testUserId,
          contextWindowTokens: 100000,
        },
      });
    });

    it('should detect existing global name in GLOBAL scope', async () => {
      const scope: LlmConfigScope = { type: 'GLOBAL' };

      const result = await service.checkNameExists('Existing Global', scope);

      expect(result.exists).toBe(true);
    });

    it('should not detect user name in GLOBAL scope', async () => {
      const scope: LlmConfigScope = { type: 'GLOBAL' };

      const result = await service.checkNameExists('Existing User', scope);

      expect(result.exists).toBe(false);
    });

    it('should detect existing user name in USER scope', async () => {
      const scope: LlmConfigScope = {
        type: 'USER',
        userId: testUserId,
        discordId: TEST_DISCORD_ID,
      };

      const result = await service.checkNameExists('Existing User', scope);

      expect(result.exists).toBe(true);
    });

    it('should allow same name for different users', async () => {
      // User B tries to use same name as User A
      const scope: LlmConfigScope = {
        type: 'USER',
        userId: adminUserId,
        discordId: ADMIN_DISCORD_ID,
      };

      const result = await service.checkNameExists('Existing User', scope);

      expect(result.exists).toBe(false);
    });

    it('should exclude specified ID from check (for updates)', async () => {
      const existingId = generateLlmConfigUuid('existing-global');
      const scope: LlmConfigScope = { type: 'GLOBAL' };

      const result = await service.checkNameExists('Existing Global', scope, existingId);

      expect(result.exists).toBe(false);
    });
  });

  describe('checkDeleteConstraints', () => {
    it('should allow deletion when config has no references', async () => {
      const configId = generateLlmConfigUuid('deletable');
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'Deletable',
          model: 'model',
          provider: 'openrouter',
          isGlobal: false,
          ownerId: testUserId,
          contextWindowTokens: 100000,
        },
      });

      const constraint = await service.checkDeleteConstraints(configId);

      expect(constraint).toEqual({ blocker: null, warning: null });
    });

    it('should block deletion when config is used by personality default', async () => {
      const configId = generateLlmConfigUuid('used-by-personality');
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'Used Config',
          model: 'model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: adminUserId,
          contextWindowTokens: 100000,
        },
      });

      // Create personality that references this config
      const personalityId = generatePersonalityUuid('test-personality');
      await prisma.personality.create({
        data: {
          id: personalityId,
          name: 'test-personality',
          slug: 'test-personality',
          displayName: 'Test',
          characterInfo: 'Test character info',
          personalityTraits: 'Test traits',
          ownerId: adminUserId,
        },
      });

      // Link config to personality
      await prisma.personalityDefaultConfig.create({
        data: {
          personalityId,
          llmConfigId: configId,
        },
      });

      const constraint = await service.checkDeleteConstraints(configId);

      expect(constraint.blocker).toMatch(/personality/i);
      expect(constraint.warning).toBeNull();
    });

    it('should block deletion when config is used by user override', async () => {
      const configId = generateLlmConfigUuid('used-by-user');
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'User Override Config',
          model: 'model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: adminUserId,
          contextWindowTokens: 100000,
        },
      });

      // Create personality for user override
      const personalityId = generatePersonalityUuid('for-override');
      await prisma.personality.create({
        data: {
          id: personalityId,
          name: 'for-override',
          slug: 'for-override',
          displayName: 'For Override',
          characterInfo: 'Character info',
          personalityTraits: 'Traits',
          ownerId: adminUserId,
        },
      });

      // Create user override referencing this config
      await prisma.userPersonalityConfig.create({
        data: {
          id: generateUserPersonalityConfigUuid(testUserId, personalityId),
          userId: testUserId,
          personalityId,
          llmConfigId: configId,
        },
      });

      const constraint = await service.checkDeleteConstraints(configId);

      expect(constraint.blocker).toMatch(/user override/i);
      expect(constraint.warning).toBeNull();
    });

    it('reports a warning when users have this config as their personal default', async () => {
      const configId = generateLlmConfigUuid('used-as-personal-default');
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'Used As Default',
          model: 'model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: adminUserId,
          contextWindowTokens: 100000,
        },
      });

      // Wire two existing test users to point at this config as their personal default.
      await prisma.user.update({
        where: { id: testUserId },
        data: { defaultLlmConfigId: configId },
      });
      await prisma.user.update({
        where: { id: adminUserId },
        data: { defaultLlmConfigId: configId },
      });

      const constraint = await service.checkDeleteConstraints(configId);

      // No blocker (no personality defaults / user overrides), but warning fires.
      expect(constraint.blocker).toBeNull();
      expect(constraint.warning).toMatch(/2 user/i);
    });
  });

  describe('setAsDefault', () => {
    it('writes the global chat-slot pointer on AdminSettings (vision slot untouched)', async () => {
      const newDefaultId = generateLlmConfigUuid('new-default');
      await prisma.llmConfig.create({
        data: {
          id: newDefaultId,
          name: 'New Default',
          model: 'model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: adminUserId,
          contextWindowTokens: 100000,
        },
      });

      await service.setAsDefault(newDefaultId, 'text');

      const settings = await prisma.adminSettings.findFirst({
        select: { globalDefaultLlmConfigId: true, globalDefaultVisionConfigId: true },
      });
      expect(settings?.globalDefaultLlmConfigId).toBe(newDefaultId);
      expect(settings?.globalDefaultVisionConfigId).toBeNull();
    });

    it('lets one config be the chat default and another the vision default simultaneously', async () => {
      // The capability-driven model's payoff: the chat and vision slots are
      // independent pointers, so a single model can serve both — or two different
      // configs can occupy the two slots — without the old per-kind flag collision.
      const chatId = generateLlmConfigUuid('chat-default');
      const visionId = generateLlmConfigUuid('vision-default');
      await prisma.llmConfig.createMany({
        data: [
          {
            id: chatId,
            name: 'Chat Default',
            model: 'chat-model',
            provider: 'openrouter',
            isGlobal: true,
            ownerId: adminUserId,
            contextWindowTokens: 100000,
          },
          {
            id: visionId,
            name: 'Vision Default',
            model: 'vision-model',
            provider: 'openrouter',
            isGlobal: true,
            ownerId: adminUserId,
            contextWindowTokens: 100000,
          },
        ],
      });

      await service.setAsDefault(chatId, 'text');
      await service.setAsDefault(visionId, 'vision');

      const settings = await prisma.adminSettings.findFirst({
        select: { globalDefaultLlmConfigId: true, globalDefaultVisionConfigId: true },
      });
      expect(settings?.globalDefaultLlmConfigId).toBe(chatId);
      expect(settings?.globalDefaultVisionConfigId).toBe(visionId);
    });
  });

  describe('formatConfigDetail', () => {
    it('should format raw config for API response', async () => {
      const configId = generateLlmConfigUuid('format-test');
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'Format Test',
          description: 'Test description',
          model: 'test-model',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: adminUserId,
          contextWindowTokens: 128000,
          advancedParameters: { temperature: 0.7 },
        },
      });

      const raw = await service.getById(configId);
      const formatted = service.formatConfigDetail(raw!);

      expect(formatted).toEqual({
        id: configId,
        name: 'Format Test',
        description: 'Test description',
        model: 'test-model',
        provider: 'openrouter',
        isGlobal: true,
        // isDefault/isFreeDefault intentionally absent from the detail — see S4a.
        // Memory/context-limit fields are retired from the LlmConfig detail —
        // they resolve via the config cascade now.
        contextWindowTokens: 128000,
        params: { temperature: 0.7 },
      });
    });
  });

  /**
   * Regression test for the phantom-PK-collision bug.
   *
   * Before fix: `id: generateLlmConfigUuid(name)` (deterministic UUIDv5 from
   * the user-editable name) meant the flow below hit PK collision on step 4:
   *
   *   1. Create "X"              → id U1
   *   2. Clone "X" → "X (Copy)"  → id U2
   *   3. Rename "X (Copy)" → "Repurposed"  (row is now (id=U2, name="Repurposed"))
   *   4. Clone "X" again → name "X (Copy)" free at name level, BUT id U2
   *      is taken → 500 `Unique constraint failed on the fields: (id)`
   *
   * After fix: new rows get UUIDv7 (no dependency on name), and the
   * @@unique([ownerId, name]) DB constraint enforces uniqueness at the
   * correct level. Step 4 now succeeds with a fresh random id.
   */
  describe('clone-after-rename regression (phantom PK collision)', () => {
    const userScope = (): LlmConfigScope => ({
      type: 'USER',
      userId: testUserId,
      discordId: TEST_DISCORD_ID,
    });

    it('allows re-cloning the original after a prior clone was renamed', async () => {
      // Step 1: create the original
      const original = await service.create(
        userScope(),
        { name: 'X', model: 'anthropic/claude-sonnet-4' },
        testUserId
      );
      expect(original.name).toBe('X');

      // Step 2: first clone — server picks "X (Copy)" via autoSuffixOnCollision
      const firstClone = await service.create(
        userScope(),
        {
          name: 'X (Copy)',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          autoSuffixOnCollision: true,
        },
        testUserId
      );
      expect(firstClone.name).toBe('X (Copy)');
      expect(firstClone.id).not.toBe(original.id);

      // Step 3: rename the clone — row still exists, but "X (Copy)" is
      // now a free name slot at the application level.
      await service.update(
        firstClone.id,
        { name: 'Repurposed' },
        { editorDiscordId: 'test-discord-id' }
      );

      // Step 4: the bug scenario. Under the old deterministic-UUID scheme
      // this would fail with "Unique constraint failed on the fields: (id)"
      // because the new row's computed UUID would match the renamed row's PK.
      const secondClone = await service.create(
        userScope(),
        {
          name: 'X (Copy)',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          autoSuffixOnCollision: true,
        },
        testUserId
      );

      expect(secondClone.name).toBe('X (Copy)');
      expect(secondClone.id).not.toBe(original.id);
      expect(secondClone.id).not.toBe(firstClone.id);

      // Sanity: all three rows coexist under distinct ids.
      const allForUser = await prisma.llmConfig.findMany({
        where: { ownerId: testUserId },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      });
      expect(allForUser.map(c => c.name)).toEqual(['Repurposed', 'X', 'X (Copy)']);
    });

    it('generates UUIDv7 ids for newly-created configs', async () => {
      const config = await service.create(
        userScope(),
        { name: 'V7 Test', model: 'anthropic/claude-sonnet-4' },
        testUserId
      );
      // UUIDv7: version digit at position 14 (0-indexed) is '7'.
      expect(config.id[14]).toBe('7');
    });

    it('server-side suffix bumping skips existing (Copy N) variants in a single query', async () => {
      // Seed the user's preset slot with a base + two copy variants
      await service.create(
        userScope(),
        { name: 'Seed', model: 'anthropic/claude-sonnet-4' },
        testUserId
      );
      await service.create(
        userScope(),
        {
          name: 'Seed (Copy)',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          autoSuffixOnCollision: true,
        },
        testUserId
      );
      await service.create(
        userScope(),
        {
          name: 'Seed (Copy 5)',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          autoSuffixOnCollision: true,
        },
        testUserId
      );

      // Now request "Seed (Copy)" again — server should find "Seed (Copy)"
      // is taken, bump to "(Copy 2)", see that's free, and use it.
      const result = await service.create(
        userScope(),
        {
          name: 'Seed (Copy)',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          autoSuffixOnCollision: true,
        },
        testUserId
      );

      expect(result.name).toBe('Seed (Copy 2)');
    });

    it('enforces (owner_id, name) uniqueness at the DB level for non-autoSuffix creates', async () => {
      await service.create(
        userScope(),
        { name: 'Strict', model: 'anthropic/claude-sonnet-4' },
        testUserId
      );

      // Regular create (no autoSuffixOnCollision) with a colliding name
      // bypasses the app-level check in this test because we're calling the
      // service directly, not the route. The DB constraint must still bite.
      await expect(
        service.create(
          userScope(),
          { name: 'Strict', model: 'anthropic/claude-sonnet-4' },
          testUserId
        )
      ).rejects.toMatchObject({ code: 'P2002' });
    });
  });

  describe('case-insensitive name uniqueness (citext)', () => {
    const userScope = (): LlmConfigScope => ({
      type: 'USER',
      userId: testUserId,
      discordId: TEST_DISCORD_ID,
    });

    it('rejects case-variant duplicate on insert (DB-level citext invariant)', async () => {
      await service.create(
        userScope(),
        { name: 'Preset', model: 'anthropic/claude-sonnet-4' },
        testUserId
      );

      // citext index treats "preset" and "Preset" as the same key.
      await expect(
        service.create(
          userScope(),
          { name: 'preset', model: 'anthropic/claude-sonnet-4' },
          testUserId
        )
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('auto-suffix walk treats a lowercase DB row as taken against a title-case candidate', async () => {
      // Legacy / hand-edited row: "preset (copy)" in lowercase.
      await prisma.llmConfig.create({
        data: {
          id: newLlmConfigId(),
          name: 'preset (copy)',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          ownerId: testUserId,
        },
      });

      // Clone request asks for "Preset (Copy)". Without lowercase
      // normalization of takenNames + candidate in the walk, the in-memory
      // Set.has("Preset (Copy)") would miss the lowercased row and try to
      // insert — which citext would then reject with P2002. With the fix,
      // the walk sees the collision and bumps to "(Copy 2)" instead.
      const result = await service.create(
        userScope(),
        {
          name: 'Preset (Copy)',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          autoSuffixOnCollision: true,
        },
        testUserId
      );

      expect(result.name).toBe('Preset (Copy 2)');
    });

    it('checkNameExists is case-insensitive', async () => {
      await service.create(
        userScope(),
        { name: 'MixedCase', model: 'anthropic/claude-sonnet-4' },
        testUserId
      );

      const hit = await service.checkNameExists('mixedcase', userScope());
      expect(hit.exists).toBe(true);
    });
  });

  describe('global-name partial-unique constraint (DB-level, via PGLite)', () => {
    // Guards the hand-written partial-unique index Prisma can't represent (harvested
    // into the PGLite schema by generate-schema.ts): `llm_configs_global_name_unique`
    // is UNIQUE (name) WHERE is_global — ONE shared namespace for every global preset.
    // Verified against the real Postgres engine (PGLite), since the unit tier mocks
    // the DB and can't see it. Generic over the overrides so their keys (id, name, …)
    // survive in the return type — a non-generic `Record<string, unknown>` param would
    // erase them and leave the merged object missing the required `id`/`name` at the
    // type level.
    const baseConfig = <T extends Record<string, unknown>>(overrides: T) => ({
      model: 'test/model',
      provider: 'openrouter',
      ownerId: adminUserId,
      contextWindowTokens: 100000,
      ...overrides,
    });

    it('rejects two cross-owner global configs of the same name (llm_configs_global_name_unique)', async () => {
      // Different owners bypass `owner_id+name`, isolating the global-name partial
      // unique: two GLOBAL configs of the same name must be rejected regardless of
      // owner — the single namespace the kind-column retirement collapsed to.
      await prisma.llmConfig.create({
        data: baseConfig({
          id: newLlmConfigId(),
          name: 'dup',
          isGlobal: true,
          ownerId: adminUserId,
        }),
      });
      await expect(
        prisma.llmConfig.create({
          data: baseConfig({
            id: newLlmConfigId(),
            name: 'dup',
            isGlobal: true,
            ownerId: testUserId,
          }),
        })
      ).rejects.toThrow();
    });

    it('permits the same name on a NON-global config (the unique is partial)', async () => {
      // The WHERE (is_global) clause is what makes the index partial: a user's own
      // private preset may share a name with someone's global one.
      await prisma.llmConfig.create({
        data: baseConfig({
          id: newLlmConfigId(),
          name: 'partial-name',
          isGlobal: true,
          ownerId: adminUserId,
        }),
      });
      await expect(
        prisma.llmConfig.create({
          data: baseConfig({
            id: newLlmConfigId(),
            name: 'partial-name',
            isGlobal: false,
            ownerId: testUserId,
          }),
        })
      ).resolves.toBeDefined();
    });
  });

  describe('preset change notices (DB-level, via PGLite)', () => {
    it('replaces repeated updated notices for non-editor pickers, excludes the editor, snapshots the pre-edit name, and adds unshared alongside it', async () => {
      const configId = newLlmConfigId();
      await prisma.llmConfig.create({
        data: {
          id: configId,
          name: 'Original Preset',
          model: 'vendor/model-v1',
          provider: 'openrouter',
          isGlobal: true,
          ownerId: adminUserId,
          contextWindowTokens: 100000,
        },
      });

      // Both the second user and the editor pick this preset.
      await prisma.user.update({
        where: { id: testUserId },
        data: { defaultLlmConfigId: configId },
      });
      await prisma.user.update({
        where: { id: adminUserId },
        data: { defaultLlmConfigId: configId },
      });

      // First model edit (name is still 'Original Preset').
      await service.update(
        configId,
        { model: 'vendor/model-v2' },
        { editorDiscordId: ADMIN_DISCORD_ID }
      );

      // Second model edit, renaming the preset in the same update.
      await service.update(
        configId,
        { model: 'vendor/model-v3', name: 'Renamed Preset' },
        { editorDiscordId: ADMIN_DISCORD_ID }
      );

      const afterUpdates = await prisma.presetChangeNotice.findMany({
        where: { llmConfigId: configId },
        orderBy: [{ changeKind: 'asc' }, { createdAt: 'asc' }],
      });
      expect(afterUpdates).toHaveLength(1);
      expect(afterUpdates[0]).toMatchObject({
        userId: testUserId,
        llmConfigId: configId,
        changeKind: 'updated',
        presetName: 'Original Preset',
      });

      // Un-share the preset: one `unshared` row is written beside the existing `updated` row.
      await service.update(configId, { isGlobal: false }, { editorDiscordId: ADMIN_DISCORD_ID });

      const afterUnshare = await prisma.presetChangeNotice.findMany({
        where: { llmConfigId: configId },
        orderBy: [{ changeKind: 'asc' }, { createdAt: 'asc' }],
      });
      expect(afterUnshare).toHaveLength(2);
      expect(afterUnshare[0]).toMatchObject({
        userId: testUserId,
        llmConfigId: configId,
        changeKind: 'unshared',
        presetName: 'Renamed Preset',
      });
      expect(afterUnshare[1]).toMatchObject({
        userId: testUserId,
        llmConfigId: configId,
        changeKind: 'updated',
        presetName: 'Original Preset',
      });
    });
  });
});
