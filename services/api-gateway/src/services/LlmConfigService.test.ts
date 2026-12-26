/**
 * LlmConfigService Tests
 *
 * Unit tests for the unified LLM config service layer.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  LlmConfigService,
  AutoSuffixCollisionError,
  CloneNameExhaustedError,
  type LlmConfigScope,
} from './LlmConfigService.js';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LlmConfigCacheInvalidationService } from '@tzurot/cache-invalidation';

// Mock logger
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

// Helper to create mock Prisma client
function createMockPrisma() {
  const mockLlmConfig = {
    findUnique: vi.fn().mockResolvedValue(null),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
  };

  const mockPersonalityDefaultConfig = {
    count: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
  };

  const mockPersonalityVisionDefaultConfig = {
    findMany: vi.fn().mockResolvedValue([]),
  };

  const mockUserPersonalityConfig = {
    count: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
  };

  const mockUser = {
    count: vi.fn().mockResolvedValue(0),
    findUnique: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
  };

  const mockPresetChangeNotice = {
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    createMany: vi.fn().mockResolvedValue({ count: 0 }),
  };

  const mockAdminSettings = {
    upsert: vi.fn().mockResolvedValue({ id: ADMIN_SETTINGS_SINGLETON_ID }),
    // list() derives isDefault/isFreeDefault from these pointers; default = none set.
    findUnique: vi.fn().mockResolvedValue(null),
  };

  return {
    llmConfig: mockLlmConfig,
    personalityDefaultConfig: mockPersonalityDefaultConfig,
    personalityVisionDefaultConfig: mockPersonalityVisionDefaultConfig,
    userPersonalityConfig: mockUserPersonalityConfig,
    user: mockUser,
    presetChangeNotice: mockPresetChangeNotice,
    adminSettings: mockAdminSettings,
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        llmConfig: mockLlmConfig,
        user: mockUser,
        userPersonalityConfig: mockUserPersonalityConfig,
        personalityDefaultConfig: mockPersonalityDefaultConfig,
        personalityVisionDefaultConfig: mockPersonalityVisionDefaultConfig,
        presetChangeNotice: mockPresetChangeNotice,
      };
      return callback(txMock);
    }),
  };
}

// Helper to create mock cache invalidation service
function createMockCacheService() {
  return {
    invalidateAll: vi.fn().mockResolvedValue(undefined),
    invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
    invalidateConfigUsers: vi.fn().mockResolvedValue(undefined),
  };
}

// Sample config data for tests
const sampleConfigDetail = {
  id: 'config-123',
  name: 'Test Config',
  description: 'A test config',
  model: 'anthropic/claude-sonnet-4',
  provider: 'openrouter',
  isGlobal: true,
  isDefault: false,
  isFreeDefault: false,
  ownerId: 'user-123',
  advancedParameters: { temperature: 0.7 },
  contextWindowTokens: 131072,
};

describe('LlmConfigService', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let cacheService: ReturnType<typeof createMockCacheService>;
  let service: LlmConfigService;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = createMockPrisma();
    cacheService = createMockCacheService();
    service = new LlmConfigService(
      prisma as unknown as PrismaClient,
      cacheService as unknown as LlmConfigCacheInvalidationService
    );
  });

  describe('getById', () => {
    it('should return config when found', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(sampleConfigDetail);

      const result = await service.getById('config-123');

      expect(result).toEqual(sampleConfigDetail);
      expect(prisma.llmConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'config-123' },
        select: expect.objectContaining({ id: true, advancedParameters: true }),
      });
    });

    it('should return null when not found', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(null);

      const result = await service.getById('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('list', () => {
    it('should list all configs for GLOBAL scope (DB base-orders by name; defaults-first applied in-app)', async () => {
      const configs = [
        { id: 'config-1', name: 'Global 1', isGlobal: true },
        { id: 'config-2', name: 'User 1', isGlobal: false },
      ];
      prisma.llmConfig.findMany.mockResolvedValue(configs);

      const result = await service.list({ type: 'GLOBAL' });

      // No pointers set → no defaults; the derived flags are present and false.
      expect(result.map(c => c.id)).toEqual(['config-1', 'config-2']);
      expect(result.every(c => c.isDefault === false && c.isFreeDefault === false)).toBe(true);
      expect(prisma.llmConfig.findMany).toHaveBeenCalledTimes(1);
      // The DB orderBy no longer sorts by the (stale) isDefault/isFreeDefault columns.
      expect(prisma.llmConfig.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { name: 'asc' } })
      );
    });

    it('should list global + user configs for USER scope', async () => {
      const globalConfigs = [{ id: 'global-1', name: 'Global', isGlobal: true }];
      const userConfigs = [{ id: 'user-1', name: 'My Config', isGlobal: false }];
      prisma.llmConfig.findMany
        .mockResolvedValueOnce(globalConfigs)
        .mockResolvedValueOnce(userConfigs);

      const scope: LlmConfigScope = { type: 'USER', userId: 'user-123', discordId: 'discord-123' };
      const result = await service.list(scope);

      // Globals first, then the user's own; the result carries the derived flags.
      expect(result.map(c => c.id)).toEqual(['global-1', 'user-1']);
      expect(prisma.llmConfig.findMany).toHaveBeenCalledTimes(2);
      // First call: global configs
      expect(prisma.llmConfig.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ where: { isGlobal: true } })
      );
      // Second call: user's own configs
      expect(prisma.llmConfig.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ where: { ownerId: 'user-123', isGlobal: false } })
      );
    });

    it('derives isDefault/isFreeDefault from the AdminSettings pointers and sorts defaults first', async () => {
      // Base-ordered by name (AAA, ZZZ, plain), but the pointers must float the
      // global default first, then the free default, regardless of name.
      const configs = [
        { id: 'the-free', name: 'AAA Free', isGlobal: true },
        { id: 'the-default', name: 'ZZZ Default', isGlobal: true },
        { id: 'plain', name: 'Plain', isGlobal: true },
      ];
      prisma.llmConfig.findMany.mockResolvedValue(configs);
      prisma.adminSettings.findUnique.mockResolvedValue({
        globalDefaultLlmConfigId: 'the-default',
        globalDefaultVisionConfigId: null,
        freeDefaultLlmConfigId: 'the-free',
        freeDefaultVisionConfigId: null,
      });

      const result = await service.list({ type: 'GLOBAL' });

      expect(result.map(c => c.id)).toEqual(['the-default', 'the-free', 'plain']);
      expect(result.find(c => c.id === 'the-default')?.isDefault).toBe(true);
      expect(result.find(c => c.id === 'the-free')?.isFreeDefault).toBe(true);
      expect(result.find(c => c.id === 'plain')?.isDefault).toBe(false);
      // The singleton pointer read is id-filtered, not a bare findFirst — keeps
      // the flags correct even if a stray admin_settings row ever appeared.
      expect(prisma.adminSettings.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: ADMIN_SETTINGS_SINGLETON_ID } })
      );
    });

    it('treats a config targeted by the VISION default pointer as isDefault ("any-default" semantics)', async () => {
      const configs = [{ id: 'vision-default', name: 'Gemini', isGlobal: true }];
      prisma.llmConfig.findMany.mockResolvedValue(configs);
      prisma.adminSettings.findUnique.mockResolvedValue({
        globalDefaultLlmConfigId: null,
        globalDefaultVisionConfigId: 'vision-default',
        freeDefaultLlmConfigId: null,
        freeDefaultVisionConfigId: null,
      });

      const result = await service.list({ type: 'GLOBAL' });

      expect(result[0].isDefault).toBe(true);
    });
  });

  describe('getDefaultPointerIds', () => {
    it('returns the AdminSettings four-pointer row as two membership sets', async () => {
      prisma.adminSettings.findUnique.mockResolvedValue({
        globalDefaultLlmConfigId: 'the-default',
        globalDefaultVisionConfigId: 'the-vision-default',
        freeDefaultLlmConfigId: 'the-free',
        freeDefaultVisionConfigId: null,
      });

      const result = await service.getDefaultPointerIds();

      // Chat and vision pointers share a set ("any-default" semantics); a
      // null pointer is dropped, not stringified.
      expect(result.globalDefaultIds).toEqual(new Set(['the-default', 'the-vision-default']));
      expect(result.freeDefaultIds).toEqual(new Set(['the-free']));
      expect(prisma.adminSettings.findUnique).toHaveBeenCalledWith({
        where: { id: ADMIN_SETTINGS_SINGLETON_ID },
        select: {
          globalDefaultLlmConfigId: true,
          globalDefaultVisionConfigId: true,
          freeDefaultLlmConfigId: true,
          freeDefaultVisionConfigId: true,
        },
      });
    });
  });

  describe('create', () => {
    it('should create a global config for GLOBAL scope', async () => {
      prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

      const result = await service.create(
        { type: 'GLOBAL' },
        { name: 'Test Config', model: 'anthropic/claude-sonnet-4' },
        'admin-user-id'
      );

      expect(result).toEqual(sampleConfigDetail);
      expect(prisma.llmConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isGlobal: true,
            ownerId: 'admin-user-id',
          }),
        })
      );
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });

    it('should create a user config for USER scope', async () => {
      const userConfig = { ...sampleConfigDetail, isGlobal: false };
      prisma.llmConfig.create.mockResolvedValue(userConfig);

      const scope: LlmConfigScope = { type: 'USER', userId: 'user-123', discordId: 'discord-123' };
      const result = await service.create(
        scope,
        { name: 'My Config', model: 'anthropic/claude-sonnet-4' },
        'user-123'
      );

      expect(result).toEqual(userConfig);
      expect(prisma.llmConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isGlobal: false,
            ownerId: 'user-123',
          }),
        })
      );
    });

    it('should apply default values when not provided', async () => {
      prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

      await service.create({ type: 'GLOBAL' }, { name: 'Test', model: 'test-model' }, 'owner-id');

      expect(prisma.llmConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            provider: 'openrouter',
          }),
        })
      );
    });

    it('should trim name and model', async () => {
      prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

      await service.create(
        { type: 'GLOBAL' },
        { name: '  Spaced Name  ', model: '  spaced-model  ' },
        'owner-id'
      );

      expect(prisma.llmConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'Spaced Name',
            model: 'spaced-model',
            provider: 'openrouter',
          }),
        })
      );
    });

    it('should include contextWindowTokens when provided', async () => {
      prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

      await service.create(
        { type: 'GLOBAL' },
        {
          name: 'Test',
          model: 'test-model',
          provider: 'openrouter',
          contextWindowTokens: 65536,
        },
        'owner-id'
      );

      expect(prisma.llmConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            contextWindowTokens: 65536,
          }),
        })
      );
    });

    describe('autoSuffixOnCollision', () => {
      const scope: LlmConfigScope = { type: 'USER', userId: 'user-1', discordId: 'discord-1' };

      it('uses requested name unchanged when no collision exists', async () => {
        prisma.llmConfig.findMany.mockResolvedValue([]);
        prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

        await service.create(
          scope,
          { name: 'Fresh Name', model: 'm', autoSuffixOnCollision: true },
          'user-1'
        );

        expect(prisma.llmConfig.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ name: 'Fresh Name' }),
          })
        );
      });

      it('bumps to (Copy 2) when base and (Copy) are both taken', async () => {
        prisma.llmConfig.findMany.mockResolvedValue([
          { name: 'Preset' },
          { name: 'Preset (Copy)' },
        ]);
        prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

        await service.create(
          scope,
          { name: 'Preset (Copy)', model: 'm', autoSuffixOnCollision: true },
          'user-1'
        );

        expect(prisma.llmConfig.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ name: 'Preset (Copy 2)' }),
          })
        );
      });

      it('finds the first free (Copy N) slot when gaps exist', async () => {
        prisma.llmConfig.findMany.mockResolvedValue([
          { name: 'Preset' },
          { name: 'Preset (Copy)' },
          { name: 'Preset (Copy 5)' },
        ]);
        prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

        await service.create(
          scope,
          { name: 'Preset (Copy)', model: 'm', autoSuffixOnCollision: true },
          'user-1'
        );

        // "Preset (Copy)" is taken → generateClonedName gives "Preset (Copy 2)".
        // That's free in our set (only (Copy) and (Copy 5) are taken), so (Copy 2) wins.
        expect(prisma.llmConfig.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ name: 'Preset (Copy 2)' }),
          })
        );
      });

      it('queries findMany with OR(exact base, (Copy), (Copy number)) + orderBy + bounded take', async () => {
        prisma.llmConfig.findMany.mockResolvedValue([]);
        prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

        await service.create(
          scope,
          { name: 'Preset (Copy 5)', model: 'm', autoSuffixOnCollision: true },
          'user-1'
        );

        // Split copy-variant match so "(Copycat Theme)" doesn't false-match.
        expect(prisma.llmConfig.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              ownerId: 'user-1',
              OR: [
                { name: 'Preset' },
                { name: { startsWith: 'Preset (Copy)', mode: 'insensitive' } },
                { name: { startsWith: 'Preset (Copy ', mode: 'insensitive' } },
              ],
            }),
            orderBy: { name: 'asc' },
            take: 21, // MAX_CLONE_NAME_ATTEMPTS (20) + 1
          })
        );
      });

      it('does NOT query or bump when autoSuffixOnCollision is omitted (regular create)', async () => {
        prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

        await service.create(scope, { name: 'Regular', model: 'm' }, 'user-1');

        expect(prisma.llmConfig.findMany).not.toHaveBeenCalled();
        expect(prisma.llmConfig.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ name: 'Regular' }),
          })
        );
      });

      it('throws CloneNameExhaustedError carrying the stripped base name', async () => {
        // Caller requests "Preset (Copy 5)"; the walk climbs from (Copy 5)
        // through (Copy 24), so all 20 of those must be in takenNames to
        // force exhaustion.
        const allTaken = Array.from({ length: 20 }, (_, i) => ({
          name: `Preset (Copy ${i + 5})`,
        }));
        prisma.llmConfig.findMany.mockResolvedValue(allTaken);

        try {
          await service.create(
            scope,
            { name: 'Preset (Copy 5)', model: 'm', autoSuffixOnCollision: true },
            'user-1'
          );
          throw new Error('should have thrown');
        } catch (err) {
          expect(err).toBeInstanceOf(CloneNameExhaustedError);
          // The error should report the stripped base ("Preset"), not the
          // caller's copy-suffixed input — that's how the user identifies it.
          expect((err as CloneNameExhaustedError).baseName).toBe('Preset');
        }

        expect(prisma.llmConfig.create).not.toHaveBeenCalled();
      });

      it('wraps P2002 from the auto-suffix insert in AutoSuffixCollisionError', async () => {
        // SELECT sees nothing, so resolve picks the bare candidate. Then the
        // INSERT races and Prisma throws P2002 — the service should rewrap
        // that with the candidate name so the route can cite it accurately.
        prisma.llmConfig.findMany.mockResolvedValue([]);
        const p2002 = Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: { target: ['owner_id', 'name'] },
        });
        prisma.llmConfig.create.mockRejectedValue(p2002);

        await expect(
          service.create(
            scope,
            { name: 'Preset', model: 'm', autoSuffixOnCollision: true },
            'user-1'
          )
        ).rejects.toBeInstanceOf(AutoSuffixCollisionError);

        // Second assertion: the wrapped error carries the bumped name the
        // route needs to cite in the user-facing message.
        prisma.llmConfig.findMany.mockResolvedValue([]);
        try {
          await service.create(
            scope,
            { name: 'Preset', model: 'm', autoSuffixOnCollision: true },
            'user-1'
          );
        } catch (err) {
          expect(err).toBeInstanceOf(AutoSuffixCollisionError);
          expect((err as AutoSuffixCollisionError).effectiveName).toBe('Preset');
        }
      });

      it('does NOT wrap P2002 when autoSuffixOnCollision is false', async () => {
        // The regular-create path lets P2002 propagate so the route's
        // existing `isPrismaUniqueConstraintError` catch handles it.
        const p2002 = Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: { target: ['owner_id', 'name'] },
        });
        prisma.llmConfig.create.mockRejectedValue(p2002);

        await expect(service.create(scope, { name: 'Regular', model: 'm' }, 'user-1')).rejects.toBe(
          p2002
        );
      });

      it('does NOT wrap a P2002 whose target is not (owner_id, name)', async () => {
        // Defense-in-depth against mislabeling: a hypothetical PK collision
        // (target: ['id']) must propagate untouched, not get re-thrown as
        // AutoSuffixCollisionError with a misleading `effectiveName`.
        prisma.llmConfig.findMany.mockResolvedValue([]);
        const pkCollision = Object.assign(new Error('PK collision'), {
          code: 'P2002',
          meta: { target: ['id'] },
        });
        prisma.llmConfig.create.mockRejectedValue(pkCollision);

        await expect(
          service.create(
            scope,
            { name: 'Preset', model: 'm', autoSuffixOnCollision: true },
            'user-1'
          )
        ).rejects.toBe(pkCollision);
      });
    });
  });

  describe('update', () => {
    it('should update only provided fields', async () => {
      prisma.llmConfig.update.mockResolvedValue(sampleConfigDetail);

      await service.update('config-123', { name: 'New Name' }, { editorDiscordId: 'discord-1' });

      expect(prisma.llmConfig.update).toHaveBeenCalledWith({
        where: { id: 'config-123' },
        data: { name: 'New Name' },
        select: expect.any(Object),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });

    it('should update contextWindowTokens', async () => {
      prisma.llmConfig.update.mockResolvedValue(sampleConfigDetail);

      await service.update(
        'config-123',
        {
          contextWindowTokens: 100000,
        },
        { editorDiscordId: 'discord-1' }
      );

      expect(prisma.llmConfig.update).toHaveBeenCalledWith({
        where: { id: 'config-123' },
        data: {
          contextWindowTokens: 100000,
        },
        select: expect.any(Object),
      });
    });

    it('should allow toggling isGlobal', async () => {
      prisma.llmConfig.update.mockResolvedValue(sampleConfigDetail);

      await service.update('config-123', { isGlobal: true }, { editorDiscordId: 'discord-1' });

      expect(prisma.llmConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { isGlobal: true },
        })
      );
    });

    it('notifies every non-editor picker once with the pre-update name on a model change', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        name: 'Old Shared Preset',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
      });
      prisma.llmConfig.update.mockResolvedValue({
        ...sampleConfigDetail,
        name: 'Renamed Shared Preset',
        model: 'openai/gpt-4o',
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'user-editor' });
      prisma.user.findMany
        .mockResolvedValueOnce([{ id: 'user-editor' }, { id: 'user-other' }])
        .mockResolvedValueOnce([]);

      await service.update(
        'config-123',
        { name: 'Renamed Shared Preset', model: 'openai/gpt-4o' },
        { editorDiscordId: 'discord-editor' }
      );

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.presetChangeNotice.deleteMany).toHaveBeenCalledWith({
        where: {
          userId: { in: ['user-other'] },
          llmConfigId: 'config-123',
          changeKind: 'updated',
        },
      });
      expect(prisma.presetChangeNotice.createMany).toHaveBeenCalledWith({
        data: [
          {
            userId: 'user-other',
            llmConfigId: 'config-123',
            presetName: 'Old Shared Preset',
            changeKind: 'updated',
          },
        ],
      });
      expect(cacheService.invalidateAll).toHaveBeenCalledTimes(1);
    });

    it('propagates missing-row update error when pre-read finds nothing', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(null);
      const notFoundErr = Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      prisma.llmConfig.update.mockRejectedValue(notFoundErr);

      await expect(
        service.update('missing-id', { model: 'openai/gpt-4o' }, { editorDiscordId: 'discord-1' })
      ).rejects.toBe(notFoundErr);
      expect(prisma.presetChangeNotice.createMany).not.toHaveBeenCalled();
      expect(cacheService.invalidateAll).not.toHaveBeenCalled();
    });

    it('propagates notice-write failure and skips cache invalidation', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        name: 'Shared Preset',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
      });
      prisma.llmConfig.update.mockResolvedValue(sampleConfigDetail);
      prisma.user.findUnique.mockResolvedValue({ id: 'user-editor' });
      prisma.user.findMany.mockResolvedValueOnce([{ id: 'user-other' }]).mockResolvedValueOnce([]);
      const noticeErr = new Error('notice write failed');
      prisma.presetChangeNotice.createMany.mockRejectedValue(noticeErr);

      await expect(
        service.update('config-123', { model: 'openai/gpt-4o' }, { editorDiscordId: 'discord-1' })
      ).rejects.toBe(noticeErr);
      expect(cacheService.invalidateAll).not.toHaveBeenCalled();
    });

    it('propagates P2002 unique-constraint errors out of the transaction unchanged', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        name: 'Shared Preset',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: false,
      });
      const p2002 = Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { target: ['name'] },
      });
      prisma.llmConfig.update.mockRejectedValue(p2002);

      await expect(
        service.update(
          'config-123',
          { name: 'Taken', isGlobal: true },
          { editorDiscordId: 'discord-1' }
        )
      ).rejects.toBe(p2002);
    });
  });

  describe('delete', () => {
    it('should delete config and invalidate cache', async () => {
      prisma.llmConfig.delete.mockResolvedValue({});

      await service.delete('config-123');

      expect(prisma.llmConfig.delete).toHaveBeenCalledWith({ where: { id: 'config-123' } });
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });
  });

  describe('setAsDefault', () => {
    // The slot (chat vs vision) is the caller's choice — it writes the matching
    // pointer on the AdminSettings singleton, NOT a flag on the config row. The route layer
    // verifies the config exists + capability-gates the vision slot before this runs.
    it('writes the global chat-slot pointer for slot=text', async () => {
      await service.setAsDefault('config-123', 'text');

      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { globalDefaultLlmConfigId: 'config-123' },
        })
      );
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });

    it('writes the global vision-slot pointer for slot=vision', async () => {
      await service.setAsDefault('config-123', 'vision');

      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { globalDefaultVisionConfigId: 'config-123' },
        })
      );
    });
  });

  describe('setAsFreeDefault', () => {
    it('writes the free chat-slot pointer for slot=text', async () => {
      await service.setAsFreeDefault('config-123', 'text');

      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { freeDefaultLlmConfigId: 'config-123' },
        })
      );
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });

    it('writes the free vision-slot pointer for slot=vision', async () => {
      await service.setAsFreeDefault('config-123', 'vision');

      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { freeDefaultVisionConfigId: 'config-123' },
        })
      );
    });
  });

  describe('checkNameExists', () => {
    it('should check global names for GLOBAL scope', async () => {
      prisma.llmConfig.findFirst.mockResolvedValue(null);

      const result = await service.checkNameExists('Test Name', { type: 'GLOBAL' });

      expect(result).toEqual({ exists: false });
      expect(prisma.llmConfig.findFirst).toHaveBeenCalledWith({
        where: { name: 'Test Name', isGlobal: true },
        select: { id: true },
      });
    });

    it('should check user names for USER scope', async () => {
      prisma.llmConfig.findFirst.mockResolvedValue({ id: 'existing-config' });

      const scope: LlmConfigScope = { type: 'USER', userId: 'user-123', discordId: 'discord-123' };
      const result = await service.checkNameExists('Test Name', scope);

      expect(result).toEqual({ exists: true, conflictId: 'existing-config' });
      expect(prisma.llmConfig.findFirst).toHaveBeenCalledWith({
        where: { name: 'Test Name', ownerId: 'user-123' },
        select: { id: true },
      });
    });

    it('should exclude current config ID when updating', async () => {
      prisma.llmConfig.findFirst.mockResolvedValue(null);

      await service.checkNameExists('Test Name', { type: 'GLOBAL' }, 'current-config-id');

      expect(prisma.llmConfig.findFirst).toHaveBeenCalledWith({
        where: {
          name: 'Test Name',
          isGlobal: true,
          id: { not: 'current-config-id' },
        },
        select: { id: true },
      });
    });

    it('USER scope with postIsGlobal=true also checks the global namespace', async () => {
      // Cross-user collision case: user Bob promotes their config; the
      // suffixed name (e.g. "MyVoice-bob") happens to match an existing
      // global config (e.g., bot-owner's). Without this branch, the second
      // findFirst would fire as a Prisma P2002 inside update().
      prisma.llmConfig.findFirst.mockResolvedValueOnce(null); // own-namespace miss
      prisma.llmConfig.findFirst.mockResolvedValueOnce({ id: 'someone-elses-global' });

      const scope: LlmConfigScope = { type: 'USER', userId: 'user-123', discordId: 'd-123' };
      const result = await service.checkNameExists('MyVoice-bob', scope, undefined, true);

      expect(result).toEqual({ exists: true, conflictId: 'someone-elses-global' });
      expect(prisma.llmConfig.findFirst).toHaveBeenCalledTimes(2);
      // Second call queries the global namespace (mirrors the partial-unique
      // index it pre-empts: UNIQUE (name) WHERE is_global)
      expect(prisma.llmConfig.findFirst).toHaveBeenNthCalledWith(2, {
        where: { name: 'MyVoice-bob', isGlobal: true },
        select: { id: true },
      });
    });

    it('USER scope with postIsGlobal=true returns own conflict when both fire', async () => {
      // If the user's own config AND a global both match, the own-namespace
      // result wins (more specific to the caller). Both queries fire in
      // parallel; the result merges with `own ?? global`.
      prisma.llmConfig.findFirst.mockResolvedValueOnce({ id: 'own-config' });
      prisma.llmConfig.findFirst.mockResolvedValueOnce({ id: 'someone-elses-global' });

      const scope: LlmConfigScope = { type: 'USER', userId: 'user-123', discordId: 'd-123' };
      const result = await service.checkNameExists('Conflict', scope, undefined, true);

      expect(result).toEqual({ exists: true, conflictId: 'own-config' });
    });

    it('USER scope with postIsGlobal=false skips the global namespace check', async () => {
      // Default behavior — back-compat for non-promoting updates.
      prisma.llmConfig.findFirst.mockResolvedValue(null);

      const scope: LlmConfigScope = { type: 'USER', userId: 'user-123', discordId: 'd-123' };
      await service.checkNameExists('Test Name', scope);

      expect(prisma.llmConfig.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.llmConfig.findFirst).toHaveBeenCalledWith({
        where: { name: 'Test Name', ownerId: 'user-123' },
        select: { id: true },
      });
    });
  });

  describe('checkDeleteConstraints', () => {
    it('returns { blocker: null, warning: null } when deletable with no users adopting it', async () => {
      prisma.personalityDefaultConfig.count.mockResolvedValue(0);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.user.count.mockResolvedValue(0);

      const result = await service.checkDeleteConstraints('config-123');

      expect(result).toEqual({ blocker: null, warning: null });
    });

    it('returns blocker when used by personalities', async () => {
      prisma.personalityDefaultConfig.count.mockResolvedValue(3);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.user.count.mockResolvedValue(0);

      const result = await service.checkDeleteConstraints('config-123');

      expect(result.blocker).toContain('personality');
      expect(result.blocker).not.toMatch(/\d/);
      expect(result.warning).toBeNull();
    });

    it('returns blocker when used by user overrides', async () => {
      prisma.personalityDefaultConfig.count.mockResolvedValue(0);
      prisma.userPersonalityConfig.count.mockResolvedValue(5);
      prisma.user.count.mockResolvedValue(0);

      const result = await service.checkDeleteConstraints('config-123');

      expect(result.blocker).toContain('user override');
      expect(result.blocker).not.toMatch(/\d/);
      expect(result.warning).toBeNull();
    });

    it('returns non-blocking warning when N users have it as their personal default', async () => {
      // No personality/override blockers, but 7 users adopted this config
      // as their personal default (`users.default_llm_config_id`). Schema's
      // ON DELETE SET NULL handles deletion gracefully — warning lets the
      // admin confirm before silently nulling those preferences.
      prisma.personalityDefaultConfig.count.mockResolvedValue(0);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.user.count.mockResolvedValue(7);

      const result = await service.checkDeleteConstraints('config-123');

      expect(result.blocker).toBeNull();
      expect(result.warning).toContain('7 user');
    });

    it('returns both blocker and warning when both conditions exist', async () => {
      // Service returns full information when both apply; the route handler
      // is what enforces precedence (drops warning on the 400 error path).
      prisma.personalityDefaultConfig.count.mockResolvedValue(2);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.user.count.mockResolvedValue(7);

      const result = await service.checkDeleteConstraints('config-123');

      expect(result.blocker).toContain('personality');
      expect(result.blocker).not.toMatch(/\d/);
      expect(result.warning).toContain('7 user');
    });
  });

  describe('formatConfigDetail', () => {
    it('should format raw config for API response', () => {
      const raw = { ...sampleConfigDetail };

      const result = service.formatConfigDetail(raw);

      expect(result).toEqual({
        id: 'config-123',
        name: 'Test Config',
        description: 'A test config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        // isDefault/isFreeDefault are intentionally NOT on the detail response —
        // default-ness is an AdminSettings pointer relationship, carried on the
        // list summary (for badges), not the canonical config detail. See S4a.
        contextWindowTokens: 131072,
        params: { temperature: 0.7 },
      });
    });

    it('should handle null/invalid advancedParameters', () => {
      const raw = { ...sampleConfigDetail, advancedParameters: null };

      const result = service.formatConfigDetail(raw);

      expect(result.params).toEqual({});
    });
  });

  describe('cache invalidation', () => {
    it('should not fail when cache service is not provided', async () => {
      const serviceWithoutCache = new LlmConfigService(prisma as unknown as PrismaClient);
      prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

      await expect(
        serviceWithoutCache.create(
          { type: 'GLOBAL' },
          { name: 'Test', model: 'test-model' },
          'owner-id'
        )
      ).resolves.toBeDefined();
    });

    it('should not throw when cache invalidation fails', async () => {
      cacheService.invalidateAll.mockRejectedValue(new Error('Redis error'));
      prisma.llmConfig.create.mockResolvedValue(sampleConfigDetail);

      await expect(
        service.create({ type: 'GLOBAL' }, { name: 'Test', model: 'test-model' }, 'owner-id')
      ).resolves.toBeDefined();
    });
  });
});
