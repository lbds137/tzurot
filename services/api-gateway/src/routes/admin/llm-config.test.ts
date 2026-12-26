/**
 * Admin LLM Config Routes Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import {
  handleCreateGlobalLlmConfig,
  handleDeleteGlobalLlmConfig,
  handleGetGlobalLlmConfig,
  handleListGlobalLlmConfigs,
  handleSetGlobalLlmConfigDefault,
  handleSetGlobalLlmConfigFreeDefault,
  handleUpdateGlobalLlmConfig,
} from './llm-config.js';
import { MODEL_SLOT_LABELS } from '@tzurot/common-types/constants/ai';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LlmConfigCacheInvalidationService } from '@tzurot/cache-invalidation';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import { requireOwnerAuth } from '../../services/AuthMiddleware.js';
import type { RouteDeps } from '../routeDeps.js';

// Mock the admin auth middleware
vi.mock('../../services/AuthMiddleware.js', () => ({
  requireOwnerAuth: () => (req: { userId?: string }, _res: unknown, next: () => void) => {
    req.userId = 'admin-discord-id'; // Set admin user ID
    next();
  },
}));

// Mock validateLlmConfigModelFields so tests can force early-return on
// invalid-model paths without orchestrating a full model cache.
const { mockValidateLlmConfigModelFields } = vi.hoisted(() => ({
  mockValidateLlmConfigModelFields: vi.fn().mockResolvedValue({ ok: true, warnings: [] }),
}));

// Partial mock: stub validateLlmConfigModelFields, but keep the REAL
// ensureVisionCapableModel so the vision-slot capability gate actually runs
// against the test's modelCache (buildAppWithVisionCache).
vi.mock('../../utils/llmConfigValidation.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../utils/llmConfigValidation.js')>();
  return {
    ...actual,
    validateLlmConfigModelFields: mockValidateLlmConfigModelFields,
  };
});

const createMockCacheInvalidationService = () => ({
  invalidateAll: vi.fn().mockResolvedValue(undefined),
  invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
  invalidateConfigUsers: vi.fn().mockResolvedValue(undefined),
});

const createMockPrismaClient = () => {
  const mockLlmConfig = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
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
    findUnique: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
  };

  const mockPresetChangeNotice = {
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    createMany: vi.fn().mockResolvedValue({ count: 0 }),
  };

  const mockAdminSettings = {
    upsert: vi.fn().mockResolvedValue({ id: 'admin-settings-singleton' }),
    // Default: no config occupies any default slot (delete guard reads this).
    findUnique: vi.fn().mockResolvedValue({
      globalDefaultLlmConfigId: null,
      globalDefaultVisionConfigId: null,
      freeDefaultLlmConfigId: null,
      freeDefaultVisionConfigId: null,
    }),
  };

  return {
    llmConfig: mockLlmConfig,
    personalityDefaultConfig: mockPersonalityDefaultConfig,
    personalityVisionDefaultConfig: mockPersonalityVisionDefaultConfig,
    userPersonalityConfig: mockUserPersonalityConfig,
    user: mockUser,
    presetChangeNotice: mockPresetChangeNotice,
    adminSettings: mockAdminSettings,
    // Transaction mock - executes callback with all mock objects and returns result
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      // Provide all models that might be used in transactions
      const txMock = {
        llmConfig: mockLlmConfig,
        user: mockUser,
        personalityDefaultConfig: mockPersonalityDefaultConfig,
        personalityVisionDefaultConfig: mockPersonalityVisionDefaultConfig,
        userPersonalityConfig: mockUserPersonalityConfig,
        presetChangeNotice: mockPresetChangeNotice,
      };
      return callback(txMock);
    }),
  };
};

/**
 * Register the admin LLM-config handlers at the paths
 * routes/_generated/mounts.ts serves them from. Owner auth is applied at the
 * mount site there too; here the mocked `requireOwnerAuth` stands in and
 * seeds `req.userId`, which the write handlers read to resolve the owner row.
 */
function mountAdminLlmConfig(app: express.Express, deps: RouteDeps): void {
  app.get('/admin/llm-config', requireOwnerAuth(), handleListGlobalLlmConfigs(deps));
  app.post('/admin/llm-config', requireOwnerAuth(), handleCreateGlobalLlmConfig(deps));
  app.get('/admin/llm-config/:id', requireOwnerAuth(), handleGetGlobalLlmConfig(deps));
  app.put('/admin/llm-config/:id', requireOwnerAuth(), handleUpdateGlobalLlmConfig(deps));
  app.put(
    '/admin/llm-config/:id/set-default',
    requireOwnerAuth(),
    handleSetGlobalLlmConfigDefault(deps)
  );
  app.put(
    '/admin/llm-config/:id/set-free-default',
    requireOwnerAuth(),
    handleSetGlobalLlmConfigFreeDefault(deps)
  );
  app.delete('/admin/llm-config/:id', requireOwnerAuth(), handleDeleteGlobalLlmConfig(deps));
}

describe('Admin LLM Config Routes', () => {
  let app: Express;
  let prisma: ReturnType<typeof createMockPrismaClient>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = createMockPrismaClient();

    // Default: admin user exists (required for ownerId)
    prisma.user.findUnique.mockResolvedValue({ id: 'admin-user-id' });

    app = express();
    app.use(express.json());
    mountAdminLlmConfig(app, {
      ...stubRouteResolvers(),
      prisma: prisma as unknown as PrismaClient,
    });
  });

  // App wired with a vision-aware model cache, for the vision-slot capability gate:
  // gpt-4o / *-vl-* models → vision-capable, glm → text-only, anything else → unknown.
  const buildAppWithVisionCache = (): Express => {
    const mockModelCache = {
      // Reasoning support is unknown to these stubs — the three-state contract
      // means undefined, so no thinking warning is derived from them.
      supportsReasoning: vi.fn().mockResolvedValue(undefined),
      getModelById: vi.fn(async (id: string) =>
        id.includes('gpt-4o') || id.includes('-vl')
          ? { supportsVision: true }
          : id.includes('glm')
            ? { supportsVision: false }
            : null
      ),
    };
    const a = express();
    a.use(express.json());
    mountAdminLlmConfig(a, {
      ...stubRouteResolvers(),
      prisma: prisma as unknown as PrismaClient,
      modelCache:
        mockModelCache as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache,
    });
    return a;
  };

  describe('GET /api/admin/llm-config', () => {
    it('should list all LLM configs', async () => {
      prisma.llmConfig.findMany.mockResolvedValue([
        {
          id: 'config-1',
          name: 'Default Config',
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
          isGlobal: true,
          isDefault: true,
          isFreeDefault: false,
          ownerId: 'admin-user-id',
        },
        {
          id: 'config-2',
          name: 'User Config',
          model: 'google/gemini-2.0-flash',
          provider: 'openrouter',
          isGlobal: false,
          isDefault: false,
          isFreeDefault: false,
          ownerId: 'user-id',
        },
      ]);

      const response = await request(app).get('/admin/llm-config');

      expect(response.status).toBe(200);
      expect(response.body.configs).toHaveLength(2);
      expect(response.body.configs[0].name).toBe('Default Config');
      expect(response.body.configs[1].name).toBe('User Config');
      // ownerId is an internal column; the list response projects only public
      // fields via formatConfigSummary, so it must NOT be exposed.
      expect(response.body.configs[1].ownerId).toBeUndefined();
      expect(response.body.configs[1].isOwned).toBe(true);
    });

    it('enriches each list row with supportsVision from the model capabilities', async () => {
      // gpt-4o resolves vision-capable via OpenRouter; glm-4.7 misses OpenRouter
      // and resolves text-only from the z.ai catalog → supportsVision false.
      const mockModelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'openai/gpt-4o'
            ? {
                id,
                name: 'GPT-4o',
                contextLength: 128_000,
                supportsVision: true,
                supportsImageGeneration: false,
                supportsAudioInput: false,
                supportsAudioOutput: false,
                promptPricePerMillion: 1,
                completionPricePerMillion: 1,
              }
            : null
        ),
      };
      const appWithModel = express();
      appWithModel.use(express.json());
      mountAdminLlmConfig(appWithModel, {
        ...stubRouteResolvers(),
        prisma: prisma as unknown as PrismaClient,
        // List handler doesn't touch cache invalidation, so omit it; modelCache
        // drives the enrichment.
        modelCache:
          mockModelCache as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache,
      });
      prisma.llmConfig.findMany.mockResolvedValue([
        {
          id: 'vc-1',
          name: 'Vision',
          model: 'openai/gpt-4o',
          provider: 'openrouter',
          isGlobal: true,
          isDefault: false,
          isFreeDefault: false,
          ownerId: 'admin-user-id',
        },
        {
          id: 'tc-1',
          name: 'Text',
          model: 'z-ai/glm-4.7',
          provider: 'openrouter',
          isGlobal: true,
          isDefault: false,
          isFreeDefault: false,
          ownerId: 'admin-user-id',
        },
      ]);

      const response = await request(appWithModel).get('/admin/llm-config');

      expect(response.status).toBe(200);
      expect(response.body.configs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'vc-1', supportsVision: true }),
          expect.objectContaining({ id: 'tc-1', supportsVision: false }),
        ])
      );
    });
  });

  describe('invalid ?slot= on by-id write routes', () => {
    // Only set-default / set-free-default parse ?slot= — edit and delete take
    // no slot query, so they aren't covered here.
    it.each([
      { path: '/admin/llm-config/cfg-1/set-default' },
      { path: '/admin/llm-config/cfg-1/set-free-default' },
    ])('rejects put $path with 400 (slot parsed before any DB work)', async ({ path }) => {
      const response = await request(app).put(`${path}?slot=audio`);

      expect(response.status).toBe(400);
      // The slot gate runs before the config fetch, so nothing is touched.
      expect(prisma.llmConfig.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/admin/llm-config/:id', () => {
    it('should return a single global config', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        name: 'Default Config',
        description: 'System default',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: true,
        isFreeDefault: false,
        advancedParameters: { temperature: 0.7 },
      });

      const response = await request(app).get('/admin/llm-config/config-1');

      expect(response.status).toBe(200);
      expect(response.body.config.id).toBe('config-1');
      expect(response.body.config.name).toBe('Default Config');
      expect(response.body.config.isGlobal).toBe(true);
      expect(response.body.config.params).toEqual({ temperature: 0.7 });
    });

    it('should return contextWindowTokens', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        name: 'Config with context',
        description: null,
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        isFreeDefault: false,
        advancedParameters: null,
        contextWindowTokens: 65536,
      });

      const response = await request(app).get('/admin/llm-config/config-1');

      expect(response.status).toBe(200);
      expect(response.body.config.contextWindowTokens).toBe(65536);
    });

    it('should return 404 when config not found', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(null);

      const response = await request(app).get('/admin/llm-config/nonexistent');

      expect(response.status).toBe(404);
      expect(response.body.message).toMatch(/not found/i);
    });

    it('should allow viewing non-global configs (admin access)', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        name: 'User Config',
        description: null,
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: false,
        isDefault: false,
        isFreeDefault: false,
        advancedParameters: null,
      });

      const response = await request(app).get('/admin/llm-config/config-1');

      // Admin endpoint allows viewing any config
      expect(response.status).toBe(200);
      expect(response.body.config.name).toBe('User Config');
      expect(response.body.config.isGlobal).toBe(false);
    });

    it('should parse advancedParameters correctly', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        name: 'Config with params',
        description: null,
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        isFreeDefault: false,
        advancedParameters: {
          temperature: 0.8,
          top_p: 0.95,
          thinking: 'high',
        },
      });

      const response = await request(app).get('/admin/llm-config/config-1');

      expect(response.status).toBe(200);
      expect(response.body.config.params.temperature).toBe(0.8);
      expect(response.body.config.params.top_p).toBe(0.95);
      expect(response.body.config.params.thinking).toBe('high');
    });

    it('should handle null advancedParameters', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        name: 'Config without params',
        description: null,
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        isFreeDefault: false,
        advancedParameters: null,
      });

      const response = await request(app).get('/admin/llm-config/config-1');

      expect(response.status).toBe(200);
      expect(response.body.config.params).toEqual({});
    });
  });

  describe('POST /api/admin/llm-config', () => {
    it('should return 400 when model validation fails on create', async () => {
      // Mock must write the error to res before returning false — matches the
      // real helper's contract. Otherwise supertest hangs waiting for a response.
      mockValidateLlmConfigModelFields.mockImplementationOnce(
        async (opts: { res: { status: (n: number) => { json: (body: unknown) => unknown } } }) => {
          opts.res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Test: invalid model' });
          return { ok: false, warnings: [] };
        }
      );

      const response = await request(app)
        .post('/admin/llm-config')
        .send({ name: 'Bad Config', model: 'invalid-model' });

      expect(mockValidateLlmConfigModelFields).toHaveBeenCalled();
      expect(prisma.llmConfig.create).not.toHaveBeenCalled();
      expect(response.status).toBe(400);
    });

    it('should create a global LLM config', async () => {
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.create.mockResolvedValue({
        id: 'new-config-id',
        name: 'New Global Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).post('/admin/llm-config').send({
        name: 'New Global Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
      });

      expect(response.status).toBe(201);
      expect(response.body.config.name).toBe('New Global Config');
      expect(response.body.config.isGlobal).toBe(true);
      expect(response.body.warnings).toEqual([]);
    });

    it('threads validation warnings into the create response', async () => {
      // Seam test: the mocked validator returns the warnings either way — only
      // this assertion proves the route forwards them into the JSON body. A
      // dropped key would otherwise surface only as a client-side parse failure.
      mockValidateLlmConfigModelFields.mockResolvedValueOnce({
        ok: true,
        warnings: ['sentinel-create-warning'],
      });
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.create.mockResolvedValue({
        id: 'new-config-id',
        name: 'New Global Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).post('/admin/llm-config').send({
        name: 'New Global Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
      });

      expect(response.status).toBe(201);
      expect(response.body.warnings).toEqual(['sentinel-create-warning']);
    });

    it('should accept contextWindowTokens in create', async () => {
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.create.mockResolvedValue({
        id: 'new-config-id',
        name: 'Config with Context Window',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        contextWindowTokens: 100000,
      });

      const response = await request(app).post('/admin/llm-config').send({
        name: 'Config with Context Window',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        contextWindowTokens: 100000,
      });

      expect(response.status).toBe(201);
      // Verify contextWindowTokens is passed to Prisma create
      expect(prisma.llmConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            contextWindowTokens: 100000,
          }),
        })
      );
    });

    it('should return 403 if admin user not found in database', async () => {
      prisma.user.findUnique.mockResolvedValue(null); // Admin not registered

      const response = await request(app).post('/admin/llm-config').send({
        name: 'New Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
      });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('FORBIDDEN');
      expect(response.body.message).toMatch(/admin user not found/i);
    });

    it('should reject when name is missing', async () => {
      const response = await request(app).post('/admin/llm-config').send({
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
      });

      expect(response.status).toBe(400);
      // Zod schema validation - either "name is required" (min check) or type error for missing field
      expect(response.body.message).toMatch(/name/i);
    });

    it('should reject when model is missing', async () => {
      const response = await request(app).post('/admin/llm-config').send({
        name: 'Test Config',
      });

      expect(response.status).toBe(400);
      // Zod schema validation - either "model is required" (min check) or type error for missing field
      expect(response.body.message).toMatch(/model/i);
    });

    it('should reject when name exceeds 100 characters', async () => {
      const response = await request(app)
        .post('/admin/llm-config')
        .send({
          name: 'a'.repeat(101),
          model: 'anthropic/claude-sonnet-4',
          provider: 'openrouter',
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/100 characters/i);
    });

    it('should reject duplicate global config names', async () => {
      prisma.llmConfig.findFirst.mockResolvedValue({ id: 'existing-config' });

      const response = await request(app).post('/admin/llm-config').send({
        name: 'Existing Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/already exists/i);
    });
  });

  describe('z.ai-only model acceptance (hasZaiCodingKey wiring)', () => {
    // The catalog-path validation logic lives in modelValidation.test.ts; these
    // close the *route-level* story: the admin routes pass hasZaiCodingKey:true
    // unconditionally (global presets), which is what lets a z.ai-only model like
    // z-ai/glm-5.2 (absent from OpenRouter) reach the catalog path and be saved.
    it('should accept a z.ai-only model (z-ai/glm-5.2) on create', async () => {
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.create.mockResolvedValue({
        id: 'new-config-id',
        name: 'GLM Global',
        model: 'z-ai/glm-5.2',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).post('/admin/llm-config').send({
        name: 'GLM Global',
        model: 'z-ai/glm-5.2',
        provider: 'openrouter',
      });

      expect(response.status).toBe(201);
      expect(response.body.config.model).toBe('z-ai/glm-5.2');
      expect(mockValidateLlmConfigModelFields).toHaveBeenCalledWith(
        expect.objectContaining({
          hasZaiCodingKey: true,
          body: expect.objectContaining({ model: 'z-ai/glm-5.2' }),
        })
      );
    });

    it('should accept a z.ai-only model (z-ai/glm-5.2) on update', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        isGlobal: true,
      });
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        model: 'z-ai/glm-5.2',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app)
        .put('/admin/llm-config/config-id')
        .send({ model: 'z-ai/glm-5.2' });

      expect(response.status).toBe(200);
      expect(response.body.config.model).toBe('z-ai/glm-5.2');
      expect(mockValidateLlmConfigModelFields).toHaveBeenCalledWith(
        expect.objectContaining({
          hasZaiCodingKey: true,
          body: expect.objectContaining({ model: 'z-ai/glm-5.2' }),
        })
      );
    });
  });

  describe('PUT /api/admin/llm-config/:id', () => {
    it('should return 400 when model validation fails on update', async () => {
      // The config must exist before model validation runs — validation is
      // after the row fetch, so mock findUnique.
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Existing',
        isGlobal: true,
      });
      mockValidateLlmConfigModelFields.mockImplementationOnce(
        async (opts: { res: { status: (n: number) => { json: (body: unknown) => unknown } } }) => {
          opts.res
            .status(400)
            .json({ error: 'VALIDATION_ERROR', message: 'Test: context too large' });
          return { ok: false, warnings: [] };
        }
      );

      const response = await request(app)
        .put('/admin/llm-config/config-id')
        .send({ contextWindowTokens: 999999999 });

      expect(mockValidateLlmConfigModelFields).toHaveBeenCalled();
      expect(prisma.llmConfig.update).not.toHaveBeenCalled();
      expect(response.status).toBe(400);
    });

    it('should update a global config', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        isGlobal: true,
      });
      // No duplicate name exists
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'New Name',
        model: 'google/gemini-2.0-flash',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        name: 'New Name',
        model: 'google/gemini-2.0-flash',
      });

      expect(response.status).toBe(200);
      expect(response.body.config.name).toBe('New Name');
      expect(prisma.llmConfig.update).toHaveBeenCalledWith({
        where: { id: 'config-id' },
        data: { name: 'New Name', model: 'google/gemini-2.0-flash' },
        select: expect.any(Object),
      });
    });

    it('threads validation warnings into the update response', async () => {
      // Seam test — same rationale as the create-path sibling above.
      mockValidateLlmConfigModelFields.mockResolvedValueOnce({
        ok: true,
        warnings: ['sentinel-update-warning'],
      });
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        isGlobal: true,
      });
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'New Name',
        model: 'google/gemini-2.0-flash',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        name: 'New Name',
        model: 'google/gemini-2.0-flash',
      });

      expect(response.status).toBe(200);
      expect(response.body.warnings).toEqual(['sentinel-update-warning']);
    });

    it('should accept contextWindowTokens in update', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Existing Config',
        isGlobal: true,
      });
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'Existing Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        contextWindowTokens: 200000,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        contextWindowTokens: 200000,
      });

      expect(response.status).toBe(200);
      // Verify contextWindowTokens is passed to Prisma update
      expect(prisma.llmConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            contextWindowTokens: 200000,
          }),
        })
      );
    });

    it('should return 404 when config not found', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(null);

      const response = await request(app).put('/admin/llm-config/nonexistent').send({
        name: 'New Name',
      });

      expect(response.status).toBe(404);
      expect(response.body.message).toMatch(/not found/i);
    });

    it('should reject editing non-global configs', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: false,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        name: 'New Name',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/only.*global/i);
    });

    it('should reject when no fields to update', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: true,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({});

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/no fields/i);
    });

    it('should reject when name exceeds 100 characters', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: true,
      });

      const response = await request(app)
        .put('/admin/llm-config/config-id')
        .send({
          name: 'a'.repeat(101),
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/100 characters/i);
    });

    it('should only update provided fields', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: true,
      });
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'Unchanged',
        model: 'new-model',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        model: 'new-model',
      });

      expect(response.status).toBe(200);
      expect(prisma.llmConfig.update).toHaveBeenCalledWith({
        where: { id: 'config-id' },
        data: { model: 'new-model' },
        select: expect.any(Object),
      });
    });
  });

  describe('PUT /api/admin/llm-config/:id/set-default', () => {
    it('writes the global chat-slot pointer (default text slot)', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'My Config',
        isGlobal: true,
        model: 'openai/gpt-4o',
      });

      const response = await request(app).put('/admin/llm-config/config-id/set-default');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.configName).toBe('My Config');
      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { globalDefaultLlmConfigId: 'config-id' } })
      );
    });

    it('should return 404 when config not found', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(null);

      const response = await request(app).put('/admin/llm-config/nonexistent/set-default');

      expect(response.status).toBe(404);
    });

    it('should reject setting non-global config as default', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: false,
        model: 'openai/gpt-4o',
      });

      const response = await request(app).put('/admin/llm-config/config-id/set-default');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/only global/i);
    });

    it('writes the global vision-slot pointer when ?slot=vision and the model is vision-capable', async () => {
      // Any vision-capable config can fill the vision slot. The pointer write
      // targets globalDefaultVisionConfigId, leaving the chat slot untouched.
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'vision-default',
        name: 'vision-default',
        isGlobal: true,
        model: 'openai/gpt-4o',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/vision-default/set-default?slot=vision'
      );

      expect(response.status).toBe(200);
      expect(response.body.configName).toBe('vision-default');
      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { globalDefaultVisionConfigId: 'vision-default' } })
      );
    });

    it('rejects ?slot=vision when the model is not vision-capable', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'text-only',
        name: 'text-only',
        isGlobal: true,
        model: 'z-ai/glm-4.7',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/text-only/set-default?slot=vision'
      );

      expect(response.status).toBe(400);
      expect(response.body.message).not.toContain(`retry with slot ${MODEL_SLOT_LABELS.text}`);
      expect(prisma.adminSettings.upsert).not.toHaveBeenCalled();
    });

    it('rejects ?slot=vision when the model is unknown to the catalog (fail closed)', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'mystery',
        name: 'Mystery',
        isGlobal: true,
        model: 'mystery/model',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/mystery/set-default?slot=vision'
      );

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/couldn't confirm/i);
      expect(prisma.adminSettings.upsert).not.toHaveBeenCalled();
    });

    it('writes BOTH global default pointers when ?slot=both and the model is vision-capable', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'both-default',
        name: 'GPT-4o',
        isGlobal: true,
        model: 'openai/gpt-4o',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/both-default/set-default?slot=both'
      );

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      // One upsert carrying BOTH pointers — the both alias is a single request.
      expect(prisma.adminSettings.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {
            globalDefaultLlmConfigId: 'both-default',
            globalDefaultVisionConfigId: 'both-default',
          },
        })
      );
    });

    it('rejects ?slot=both with a text-only model and writes NOTHING (no half-apply)', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'text-only',
        name: 'Text Only',
        isGlobal: true,
        model: 'z-ai/glm-4.7',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/text-only/set-default?slot=both'
      );

      // The vision gate runs BEFORE any write: a text-only preset gets one
      // clear refusal and neither pointer moves.
      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/vision/i);
      expect(response.body.message).toContain(`retry with slot ${MODEL_SLOT_LABELS.text}`);
      expect(prisma.adminSettings.upsert).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/admin/llm-config/:id/set-free-default', () => {
    it('writes the free chat-slot pointer (default text slot)', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Free Config',
        isGlobal: true,
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        provider: 'openrouter',
      });

      const response = await request(app).put('/admin/llm-config/config-id/set-free-default');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.configName).toBe('Free Config');
      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { freeDefaultLlmConfigId: 'config-id' } })
      );
    });

    it('writes the free vision-slot pointer when ?slot=vision and the model is a free vision model', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'vision-free',
        name: 'Vision Free',
        isGlobal: true,
        model: 'qwen/qwen3-vl-30b-a3b-instruct:free',
        provider: 'openrouter',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/vision-free/set-free-default?slot=vision'
      );

      expect(response.status).toBe(200);
      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { freeDefaultVisionConfigId: 'vision-free' } })
      );
    });

    it('rejects ?slot=vision when the free model is not vision-capable', async () => {
      // Passes the :free check but fails the vision capability gate.
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'glm-free',
        name: 'GLM Free',
        isGlobal: true,
        model: 'z-ai/glm-4.7:free',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/glm-free/set-free-default?slot=vision'
      );

      expect(response.status).toBe(400);
      expect(response.body.message).not.toContain(`retry with slot ${MODEL_SLOT_LABELS.text}`);
      expect(prisma.adminSettings.upsert).not.toHaveBeenCalled();
    });

    it('writes BOTH free default pointers when ?slot=both and the model is a free vision model', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'vision-free-both',
        name: 'Vision Free Both',
        isGlobal: true,
        model: 'qwen/qwen3-vl-30b-a3b-instruct:free',
        provider: 'openrouter',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/vision-free-both/set-free-default?slot=both'
      );

      expect(response.status).toBe(200);
      expect(prisma.adminSettings.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.adminSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {
            freeDefaultLlmConfigId: 'vision-free-both',
            freeDefaultVisionConfigId: 'vision-free-both',
          },
        })
      );
    });

    it('rejects ?slot=both with a free text-only model and writes NOTHING (no half-apply)', async () => {
      // Passes the :free check; fails only the vision half of the both alias.
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'glm-free-both',
        name: 'GLM Free Both',
        isGlobal: true,
        model: 'z-ai/glm-4.7:free',
      });

      const response = await request(buildAppWithVisionCache()).put(
        '/admin/llm-config/glm-free-both/set-free-default?slot=both'
      );

      expect(response.status).toBe(400);
      expect(response.body.message).toContain(`retry with slot ${MODEL_SLOT_LABELS.text}`);
      expect(prisma.adminSettings.upsert).not.toHaveBeenCalled();
    });

    it('should return 404 when config not found', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(null);

      const response = await request(app).put('/admin/llm-config/nonexistent/set-free-default');

      expect(response.status).toBe(404);
    });

    it('should reject setting non-global config as free default', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: false,
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        provider: 'openrouter',
      });

      const response = await request(app).put('/admin/llm-config/config-id/set-free-default');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/only global/i);
    });

    it('should reject setting non-free model as free tier default', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Paid Config',
        isGlobal: true,
        model: 'anthropic/claude-sonnet-4', // Not a :free model
      });

      const response = await request(app).put('/admin/llm-config/config-id/set-free-default');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/free models/i);
      expect(response.body.message).toMatch(/:free/i);
      // Should not proceed to update
      expect(prisma.llmConfig.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/admin/llm-config/:id', () => {
    it('should delete a global config', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Test Config',
        isGlobal: true,
        isDefault: false,
      });
      prisma.personalityDefaultConfig.count.mockResolvedValue(0);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.llmConfig.delete.mockResolvedValue({});

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(200);
      expect(response.body.deleted).toBe(true);
      // Clean delete (no users adopting): warning field absent from response.
      expect(response.body.warning).toBeUndefined();
    });

    it('allows deletion when AdminSettings has no singleton row yet (fresh install)', async () => {
      // settings === null → the guard finds no occupied slots → deletion is
      // allowed. A brand-new DB has no AdminSettings row, so nothing is pinned. (The
      // default mock returns an all-null-pointers object; this exercises the distinct
      // null-row branch.)
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Test Config',
        isGlobal: true,
      });
      prisma.adminSettings.findUnique.mockResolvedValue(null);
      prisma.personalityDefaultConfig.count.mockResolvedValue(0);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.llmConfig.delete.mockResolvedValue({});

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(200);
      expect(response.body.deleted).toBe(true);
      expect(prisma.llmConfig.delete).toHaveBeenCalled();
    });

    it('should return 404 when config not found', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue(null);

      const response = await request(app).delete('/admin/llm-config/nonexistent');

      expect(response.status).toBe(404);
    });

    it('should reject deleting non-global configs', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: false,
        isDefault: false,
      });

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/only.*global/i);
    });

    it('rejects deleting a config that occupies a global default slot', async () => {
      // The delete guard now reads the AdminSettings pointers, not config flags:
      // a config wired as any global/free default slot is blocked (FK SetNull would
      // otherwise silently drop that default to the floor).
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Global Default',
        isGlobal: true,
      });
      prisma.adminSettings.findUnique.mockResolvedValue({
        globalDefaultLlmConfigId: 'config-id',
        globalDefaultVisionConfigId: null,
        freeDefaultLlmConfigId: null,
        freeDefaultVisionConfigId: null,
      });

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/global or free-tier default/i);
      expect(response.body.message).toBe(
        'Cannot delete a config that is set as a global or free-tier default (config config-id occupies: global chat default). Point that default at another config first.'
      );
      expect(prisma.llmConfig.delete).not.toHaveBeenCalled();
    });

    it('rejects deleting a config that occupies the free-tier vision slot', async () => {
      // Guest/no-BYOK users would otherwise lose the vision default to the floor.
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Free Vision Default',
        isGlobal: true,
      });
      prisma.adminSettings.findUnique.mockResolvedValue({
        globalDefaultLlmConfigId: null,
        globalDefaultVisionConfigId: null,
        freeDefaultLlmConfigId: null,
        freeDefaultVisionConfigId: 'config-id',
      });

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/global or free-tier default/i);
      expect(response.body.message).toBe(
        'Cannot delete a config that is set as a global or free-tier default (config config-id occupies: free-tier vision default). Point that default at another config first.'
      );
      expect(prisma.llmConfig.delete).not.toHaveBeenCalled();
    });

    it('rejects deleting a config that occupies two default slots and names both', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Two Slot Default',
        isGlobal: true,
      });
      prisma.adminSettings.findUnique.mockResolvedValue({
        globalDefaultLlmConfigId: null,
        globalDefaultVisionConfigId: 'config-id',
        freeDefaultLlmConfigId: 'config-id',
        freeDefaultVisionConfigId: null,
      });

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(400);
      expect(response.body.message).toBe(
        'Cannot delete a config that is set as a global or free-tier default (config config-id occupies: global vision default, free-tier chat default). Point those defaults at another config first.'
      );
      expect(prisma.llmConfig.delete).not.toHaveBeenCalled();
    });

    it('should reject deleting config in use by personalities', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: true,
        isDefault: false,
      });
      prisma.personalityDefaultConfig.count.mockResolvedValue(3);

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/personality/i);
      expect(response.body.message).not.toMatch(/\d/);
    });

    it('should reject deleting config in use by user overrides', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: true,
        isDefault: false,
      });
      prisma.personalityDefaultConfig.count.mockResolvedValue(0);
      prisma.userPersonalityConfig.count.mockResolvedValue(5);

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/user override/i);
      expect(response.body.message).not.toMatch(/\d/);
    });

    it('should propagate non-null warning to response body when users adopt config as personal default', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Adopted Config',
        isGlobal: true,
        isDefault: false,
      });
      prisma.personalityDefaultConfig.count.mockResolvedValue(0);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.user.count.mockResolvedValue(7);
      prisma.llmConfig.delete.mockResolvedValue({});

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(200);
      expect(response.body.deleted).toBe(true);
      expect(response.body.warning).toMatch(/7 user/i);
    });

    it('should drop warning when blocker also fires (blocker wins)', async () => {
      // Deliberate behavior: when a delete is blocked, the admin can't proceed
      // until they reassign — so showing both blocker + warning at once is
      // informational not actionable. The 400 response carries blocker only;
      // the warning surfaces on the retry after the blocker is cleared.
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        isGlobal: true,
        isDefault: false,
      });
      prisma.personalityDefaultConfig.count.mockResolvedValue(2);
      prisma.userPersonalityConfig.count.mockResolvedValue(0);
      prisma.user.count.mockResolvedValue(7);

      const response = await request(app).delete('/admin/llm-config/config-id');

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/personality/i);
      expect(response.body.message).not.toMatch(/\d/);
      expect(response.body.warning).toBeUndefined();
    });
  });

  describe('PUT /api/admin/llm-config/:id - duplicate name check', () => {
    it('should reject duplicate name when renaming config', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        isGlobal: true,
      });
      // Simulate another config with the same name exists
      prisma.llmConfig.findFirst.mockResolvedValue({
        id: 'other-config-id',
        name: 'Duplicate Name',
        isGlobal: true,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        name: 'Duplicate Name',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/already exists/i);
      expect(prisma.llmConfig.update).not.toHaveBeenCalled();
    });

    it('should allow keeping the same name (no duplicate check against self)', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Same Name',
        isGlobal: true,
      });
      // findFirst returns null because we exclude the current config from the check
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'Same Name',
        model: 'new-model',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        name: 'Same Name',
        model: 'new-model',
        provider: 'openrouter',
      });

      expect(response.status).toBe(200);
      // Service's checkNameExists includes select: { id: true }
      expect(prisma.llmConfig.findFirst).toHaveBeenCalledWith({
        where: {
          isGlobal: true,
          name: 'Same Name',
          id: { not: 'config-id' },
        },
        select: { id: true },
      });
    });
  });

  describe('Cache invalidation', () => {
    let appWithCache: Express;
    let cacheService: ReturnType<typeof createMockCacheInvalidationService>;

    beforeEach(() => {
      cacheService = createMockCacheInvalidationService();
      appWithCache = express();
      appWithCache.use(express.json());
      mountAdminLlmConfig(appWithCache, {
        ...stubRouteResolvers(),
        prisma: prisma as unknown as PrismaClient,
        llmConfigCacheInvalidation: cacheService as unknown as LlmConfigCacheInvalidationService,
      });
    });

    it('should invalidate cache after updating a global config', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        isGlobal: true,
      });
      prisma.llmConfig.findFirst.mockResolvedValue(null); // No duplicate
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'New Name',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(appWithCache).put('/admin/llm-config/config-id').send({
        name: 'New Name',
      });

      expect(response.status).toBe(200);
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });

    it('should invalidate cache after setting a config as default', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'My Config',
        isGlobal: true,
      });
      prisma.llmConfig.updateMany.mockResolvedValue({ count: 1 });
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        isDefault: true,
      });

      const response = await request(appWithCache).put('/admin/llm-config/config-id/set-default');

      expect(response.status).toBe(200);
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });

    it('should invalidate cache after setting a config as free default', async () => {
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Free Config',
        isGlobal: true,
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        provider: 'openrouter',
      });
      prisma.llmConfig.updateMany.mockResolvedValue({ count: 1 });
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        isFreeDefault: true,
      });

      const response = await request(appWithCache).put(
        '/admin/llm-config/config-id/set-free-default'
      );

      expect(response.status).toBe(200);
      expect(cacheService.invalidateAll).toHaveBeenCalled();
    });

    it('should enrich GET response with model context info when modelCache provided', async () => {
      const mockModelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn().mockResolvedValue({
          id: 'anthropic/claude-sonnet-4',
          name: 'Claude Sonnet 4',
          contextLength: 200000,
          supportsVision: true,
          supportsImageGeneration: false,
          supportsAudioInput: false,
          supportsAudioOutput: false,
          promptPricePerMillion: 3,
          completionPricePerMillion: 15,
        }),
      };

      const appWithModel = express();
      appWithModel.use(express.json());
      mountAdminLlmConfig(appWithModel, {
        ...stubRouteResolvers(),
        prisma: prisma as unknown as PrismaClient,
        llmConfigCacheInvalidation: cacheService as unknown as LlmConfigCacheInvalidationService,
        modelCache:
          mockModelCache as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache,
      });

      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        name: 'Test Config',
        description: null,
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        isFreeDefault: false,
        advancedParameters: null,
        contextWindowTokens: 65000,
      });

      const response = await request(appWithModel).get('/admin/llm-config/config-1');

      expect(response.status).toBe(200);
      expect(response.body.config.modelContextLength).toBe(200000);
      expect(response.body.config.contextWindowCap).toBe(100000);
    });

    it('should enrich POST response with model context info when modelCache provided', async () => {
      const mockModelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn().mockResolvedValue({
          id: 'anthropic/claude-sonnet-4',
          name: 'Claude Sonnet 4',
          contextLength: 200000,
          supportsVision: true,
          supportsImageGeneration: false,
          supportsAudioInput: false,
          supportsAudioOutput: false,
          promptPricePerMillion: 3,
          completionPricePerMillion: 15,
        }),
      };

      const appWithModel = express();
      appWithModel.use(express.json());
      mountAdminLlmConfig(appWithModel, {
        ...stubRouteResolvers(),
        prisma: prisma as unknown as PrismaClient,
        llmConfigCacheInvalidation: cacheService as unknown as LlmConfigCacheInvalidationService,
        modelCache:
          mockModelCache as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache,
      });

      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.create.mockResolvedValue({
        id: 'new-config',
        name: 'New Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        isFreeDefault: false,
        contextWindowTokens: 65000,
        advancedParameters: null,
      });

      const response = await request(appWithModel).post('/admin/llm-config').send({
        name: 'New Config',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
      });

      expect(response.status).toBe(201);
      expect(response.body.config.modelContextLength).toBe(200000);
      expect(response.body.config.contextWindowCap).toBe(100000);
    });

    it('should enrich PUT response with model context info when modelCache provided', async () => {
      const mockModelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn().mockResolvedValue({
          id: 'anthropic/claude-sonnet-4',
          name: 'Claude Sonnet 4',
          contextLength: 200000,
          supportsVision: true,
          supportsImageGeneration: false,
          supportsAudioInput: false,
          supportsAudioOutput: false,
          promptPricePerMillion: 3,
          completionPricePerMillion: 15,
        }),
      };

      const appWithModel = express();
      appWithModel.use(express.json());
      mountAdminLlmConfig(appWithModel, {
        ...stubRouteResolvers(),
        prisma: prisma as unknown as PrismaClient,
        llmConfigCacheInvalidation: cacheService as unknown as LlmConfigCacheInvalidationService,
        modelCache:
          mockModelCache as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache,
      });

      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        isGlobal: true,
      });
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'New Name',
        model: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        isGlobal: true,
        isDefault: false,
        isFreeDefault: false,
        contextWindowTokens: 65000,
        advancedParameters: null,
      });

      const response = await request(appWithModel).put('/admin/llm-config/config-id').send({
        name: 'New Name',
      });

      expect(response.status).toBe(200);
      expect(response.body.config.modelContextLength).toBe(200000);
      expect(response.body.config.contextWindowCap).toBe(100000);
    });

    it('should not call invalidate when no cache service provided', async () => {
      // Using the default app without cache service
      prisma.llmConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        name: 'Old Name',
        isGlobal: true,
      });
      prisma.llmConfig.findFirst.mockResolvedValue(null);
      prisma.llmConfig.update.mockResolvedValue({
        id: 'config-id',
        name: 'New Name',
        isGlobal: true,
        isDefault: false,
      });

      const response = await request(app).put('/admin/llm-config/config-id').send({
        name: 'New Name',
      });

      expect(response.status).toBe(200);
      // No error should occur even without cache service
    });
  });
});
