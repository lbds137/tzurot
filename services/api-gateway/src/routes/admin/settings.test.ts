/**
 * Tests for Admin Settings Routes (Singleton Pattern)
 *
 * AdminSettings uses a singleton pattern with a fixed UUID.
 * GET /admin/settings - Returns the singleton
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  handleClearAdminSettings,
  handleGetAdminSettings,
  handleUpdateAdminSettings,
} from './settings.js';
import {
  ADMIN_SETTINGS_SINGLETON_ID,
  AdminSettingsSchema,
} from '@tzurot/common-types/schemas/api/adminSettings';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import express from 'express';
import request from 'supertest';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import { requireOwnerAuth } from '../../services/AuthMiddleware.js';
import type { RouteDeps } from '../routeDeps.js';

// Mock isBotOwner - must be before vi.mock to be hoisted
const mockIsBotOwner = vi.fn().mockReturnValue(true);
const mockMergeOverride = vi.fn();

vi.mock('../../utils/configOverrideMerge.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../utils/configOverrideMerge.js')>();
  return {
    ...actual,
    mergeConfigOverrides: (...args: Parameters<typeof actual.mergeConfigOverrides>) => {
      const override = mockMergeOverride(...args);
      return override !== undefined ? override : actual.mergeConfigOverrides(...args);
    },
  };
});

// Mock dependencies
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: (...args: unknown[]) => mockIsBotOwner(...args),
  };
});

// Mock AuthMiddleware so requireOwnerAuth() routes through the same
// mockIsBotOwner that the inline isAuthorizedForRead path uses. Without
// this, requireOwnerAuth would call the real isValidOwner -> config check
// (which has no BOT_OWNER_ID in .env.test), failing all PATCH/DELETE tests.
// isAuthorizedForRead stays real because GET / still uses it inline (the
// service-only path can't migrate to middleware).
vi.mock('../../services/AuthMiddleware.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/AuthMiddleware.js')>();
  return {
    ...actual,
    requireOwnerAuth:
      () =>
      (
        req: { userId?: string },
        res: { status: (n: number) => { json: (b: unknown) => void } },
        next: () => void
      ): void => {
        if (mockIsBotOwner(req.userId)) {
          next();
        } else {
          res.status(403).json({ error: 'FORBIDDEN', message: 'Only bot owners can modify this' });
        }
      },
  };
});

// Mock user ID middleware
const MOCK_USER_ID = 'owner-discord-id';
const MOCK_USER_UUID = '550e8400-e29b-41d4-a716-446655440000';

function createMockPrisma(): {
  adminSettings: {
    upsert: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  user: {
    findFirst: ReturnType<typeof vi.fn>;
  };
} {
  return {
    adminSettings: {
      upsert: vi.fn(),
      update: vi.fn(),
    },
    user: {
      findFirst: vi.fn(),
    },
  };
}

function createDefaultSettings(
  overrides: Partial<{
    id: string;
    updatedBy: string | null;
    configDefaults: Record<string, unknown> | null;
    systemSettings: Record<string, unknown> | null;
    createdAt: Date;
    updatedAt: Date;
  }> = {}
) {
  return {
    id: ADMIN_SETTINGS_SINGLETON_ID,
    updatedBy: null,
    configDefaults: null,
    systemSettings: null,
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
    ...overrides,
  };
}

/**
 * Register the three admin-settings handlers the way
 * routes/_generated/mounts.ts does: GET keeps its inline `isAuthorizedForRead`
 * check (so service-only calls with no userId still pass), while the two
 * writes sit behind `requireOwnerAuth()`.
 */
function mountAdminSettings(app: express.Express, deps: RouteDeps): void {
  app.get('/admin/settings', handleGetAdminSettings(deps));
  app.patch('/admin/settings/config-defaults', requireOwnerAuth(), handleUpdateAdminSettings(deps));
  app.delete('/admin/settings/config-defaults', requireOwnerAuth(), handleClearAdminSettings(deps));
}

describe('Admin Settings Routes (Singleton)', () => {
  let mockPrisma: ReturnType<typeof createMockPrisma>;
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsBotOwner.mockReturnValue(true);

    mockPrisma = createMockPrisma();
    // Set default return values
    mockPrisma.user.findFirst.mockResolvedValue({ id: MOCK_USER_UUID });
    mockPrisma.adminSettings.upsert.mockResolvedValue(createDefaultSettings());

    app = express();
    app.use(express.json());
    // Inject userId and X-User-Id header. PATCH/DELETE use requireOwnerAuth(),
    // which reads ownerId via extractOwnerId() from the X-User-Id header.
    // GET still consults req.userId via the inline isAuthorizedForRead check.
    app.use((req, _res, next) => {
      (req as express.Request & { userId: string }).userId = MOCK_USER_ID;
      req.headers['x-user-id'] = MOCK_USER_ID;
      next();
    });
    mountAdminSettings(app, {
      ...stubRouteResolvers(),
      prisma: mockPrisma as unknown as PrismaClient,
    });
    // Add error handler
    app.use(
      (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ error: err.message, stack: err.stack });
      }
    );
  });

  describe('GET /api/admin/settings', () => {
    it('should return the AdminSettings singleton', async () => {
      const settings = createDefaultSettings();
      mockPrisma.adminSettings.upsert.mockResolvedValue(settings);

      const response = await request(app).get('/admin/settings');

      expect(response.status).toBe(200);
      expect(response.body.id).toBe(ADMIN_SETTINGS_SINGLETON_ID);
    });

    it('should create singleton with defaults if not exists', async () => {
      // upsert creates with defaults if not exists
      mockPrisma.adminSettings.upsert.mockResolvedValue(createDefaultSettings());

      const response = await request(app).get('/admin/settings');

      expect(response.status).toBe(200);

      // Verify upsert was called with singleton ID
      expect(mockPrisma.adminSettings.upsert).toHaveBeenCalledWith({
        where: { id: ADMIN_SETTINGS_SINGLETON_ID },
        create: { id: ADMIN_SETTINGS_SINGLETON_ID },
        update: {},
      });
    });

    it('should reject non-owners when userId is provided', async () => {
      mockIsBotOwner.mockReturnValue(false);

      const response = await request(app).get('/admin/settings');

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('FORBIDDEN');
    });

    it('emits the stored systemSettings bag', async () => {
      mockPrisma.adminSettings.upsert.mockResolvedValue(
        createDefaultSettings({ systemSettings: { multiTagMaxCharacters: 7 } })
      );

      const response = await request(app).get('/admin/settings');

      expect(response.status).toBe(200);
      expect(response.body.systemSettings).toEqual({ multiTagMaxCharacters: 7 });
    });

    it('emits systemSettings as null when the column has never been seeded', async () => {
      mockPrisma.adminSettings.upsert.mockResolvedValue(createDefaultSettings());

      const response = await request(app).get('/admin/settings');

      expect(response.status).toBe(200);
      expect(response.body.systemSettings).toBeNull();
    });

    it('normalizes a stored legacy showModelFooter false to footerStyle off in configDefaults', async () => {
      // buildResponse normalizes on the GET side: the retired boolean must not
      // reach the bot-client cache as an unknown key (the response schema would
      // strip it and the setting would silently fall back to the default).
      mockPrisma.adminSettings.upsert.mockResolvedValue(
        createDefaultSettings({ configDefaults: { showModelFooter: false } })
      );

      const response = await request(app).get('/admin/settings');

      expect(response.status).toBe(200);
      expect(response.body.configDefaults).toEqual({ footerStyle: 'off' });
      expect(response.body.configDefaults).not.toHaveProperty('showModelFooter');
    });
  });

  /**
   * The response is re-parsed client-side through AdminSettingsSchema, which
   * strips undeclared keys. A mocked client never runs that parse, so field
   * survival is pinned at the schema boundary directly.
   */
  describe('CONTRACT: systemSettings survives the response schema parse', () => {
    it('keeps a sentinel systemSettings value through AdminSettingsSchema', () => {
      const parsed = AdminSettingsSchema.safeParse({
        id: ADMIN_SETTINGS_SINGLETON_ID,
        updatedBy: null,
        configDefaults: null,
        systemSettings: { multiTagMaxCharacters: 9 },
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      });

      expect(parsed.success).toBe(true);
      expect(parsed.data?.systemSettings).toEqual({ multiTagMaxCharacters: 9 });
    });

    it('accepts a response with systemSettings absent (old gateway, new client)', () => {
      const parsed = AdminSettingsSchema.safeParse({
        id: ADMIN_SETTINGS_SINGLETON_ID,
        updatedBy: null,
        configDefaults: null,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      });

      expect(parsed.success).toBe(true);
      expect(parsed.data?.systemSettings).toBeUndefined();
    });
  });

  /**
   * CONTRACT TESTS
   *
   * These tests verify the API contract requirements:
   * - GET without userId: allowed (service-only operation, e.g., bot reading settings)
   * - GET with userId: requires bot owner (user-initiated)
   */
  describe('CONTRACT: userId requirement', () => {
    let appWithoutUserId: express.Express;

    beforeEach(() => {
      // Create app WITHOUT userId middleware to test service-only scenario
      appWithoutUserId = express();
      appWithoutUserId.use(express.json());
      // Intentionally NOT injecting userId - simulating internal service call
      mountAdminSettings(appWithoutUserId, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
    });

    it('should allow GET request without userId (service-only operation)', async () => {
      // Service-only operation - no userId means no isBotOwner check needed
      mockPrisma.adminSettings.upsert.mockResolvedValue(createDefaultSettings());

      const response = await request(appWithoutUserId).get('/admin/settings');

      expect(response.status).toBe(200);
      expect(response.body.id).toBe(ADMIN_SETTINGS_SINGLETON_ID);
      // isBotOwner should NOT be called for service-only operations
      expect(mockIsBotOwner).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /api/admin/settings/config-defaults', () => {
    it('should accept flat body and update configDefaults', async () => {
      const updatedSettings = createDefaultSettings({
        configDefaults: { maxMessages: 42 },
        updatedBy: MOCK_USER_UUID,
      });
      mockPrisma.adminSettings.update.mockResolvedValue(updatedSettings);

      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ maxMessages: 42 });

      expect(response.status).toBe(200);
      expect(response.body.configDefaults).toEqual({ maxMessages: 42 });
    });

    it('should reject non-owners', async () => {
      mockIsBotOwner.mockReturnValue(false);

      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ maxMessages: 30 });

      expect(response.status).toBe(403);
    });

    it('should reject invalid config format', async () => {
      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ maxMessages: 'not-a-number' });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid config format');
    });

    it('should return the policy reason verbatim when mergeConfigOverrides returns disallowed', async () => {
      const reason = 'Setting "example" cannot be configured at the admin level';
      mockMergeOverride.mockReturnValueOnce({ ok: false, kind: 'disallowed', reason });

      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ maxMessages: 30 });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('VALIDATION_ERROR');
      expect(response.body.message).toBe(reason);
      expect(mockPrisma.adminSettings.update).not.toHaveBeenCalled();
    });

    it('should allow configuring voiceTranscriptionEnabled at the admin tier', async () => {
      const updatedSettings = createDefaultSettings({
        configDefaults: { voiceTranscriptionEnabled: false },
        updatedBy: MOCK_USER_UUID,
      });
      mockPrisma.adminSettings.update.mockResolvedValue(updatedSettings);

      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ voiceTranscriptionEnabled: false });

      expect(response.status).toBe(200);
      expect(response.body.configDefaults).toEqual({ voiceTranscriptionEnabled: false });
    });

    it('should merge with existing configDefaults', async () => {
      mockPrisma.adminSettings.upsert.mockResolvedValue(
        createDefaultSettings({ configDefaults: { maxImages: 5 } })
      );

      const updatedSettings = createDefaultSettings({
        configDefaults: { maxImages: 5, maxMessages: 30 },
        updatedBy: MOCK_USER_UUID,
      });
      mockPrisma.adminSettings.update.mockResolvedValue(updatedSettings);

      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ maxMessages: 30 });

      expect(response.status).toBe(200);
      expect(response.body.configDefaults).toEqual({ maxImages: 5, maxMessages: 30 });
    });

    it('clears several overrides in one write when a multi-key body sends null', async () => {
      // The settings dashboard's Reset page sends one PATCH naming every
      // locally-set key as null; a stored explicit OFF (maxAge: null) clears too.
      mockPrisma.adminSettings.upsert.mockResolvedValue(
        createDefaultSettings({ configDefaults: { maxImages: 5, maxMessages: 30, maxAge: null } })
      );
      mockPrisma.adminSettings.update.mockResolvedValue(createDefaultSettings());

      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ maxImages: null, maxAge: null });

      expect(response.status).toBe(200);
      expect(mockPrisma.adminSettings.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.adminSettings.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ configDefaults: { maxMessages: 30 } }),
        })
      );
    });

    it('should set updatedBy on update', async () => {
      const updatedSettings = createDefaultSettings({
        configDefaults: { maxMessages: 30 },
        updatedBy: MOCK_USER_UUID,
      });
      mockPrisma.adminSettings.update.mockResolvedValue(updatedSettings);

      const response = await request(app)
        .patch('/admin/settings/config-defaults')
        .send({ maxMessages: 30 });

      expect(mockPrisma.adminSettings.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            updatedBy: MOCK_USER_UUID,
          }),
        })
      );
      expect(response.status).toBe(200);
    });

    it('should swallow cascade invalidation errors', async () => {
      const mockInvalidation = {
        invalidateAdmin: vi.fn().mockRejectedValue(new Error('Redis down')),
      };

      const appWithInvalidation = express();
      appWithInvalidation.use(express.json());
      appWithInvalidation.use((req, _res, next) => {
        (req as express.Request & { userId: string }).userId = MOCK_USER_ID;
        next();
      });
      mountAdminSettings(appWithInvalidation, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        cascadeInvalidation: mockInvalidation as never,
      });

      const updatedSettings = createDefaultSettings({
        configDefaults: { maxMessages: 30 },
        updatedBy: MOCK_USER_UUID,
      });
      mockPrisma.adminSettings.update.mockResolvedValue(updatedSettings);

      const response = await request(appWithInvalidation)
        .patch('/admin/settings/config-defaults')
        .send({ maxMessages: 30 });

      expect(response.status).toBe(200);
      expect(mockInvalidation.invalidateAdmin).toHaveBeenCalled();
    });
  });

  describe('DELETE /api/admin/settings/config-defaults', () => {
    it('should clear configDefaults and return success', async () => {
      mockPrisma.adminSettings.update.mockResolvedValue(
        createDefaultSettings({ configDefaults: null, updatedBy: MOCK_USER_UUID })
      );

      const response = await request(app).delete('/admin/settings/config-defaults');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(mockPrisma.adminSettings.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            configDefaults: expect.anything(), // Prisma.JsonNull
            updatedBy: MOCK_USER_UUID,
          }),
        })
      );
    });

    it('should reject non-owners', async () => {
      mockIsBotOwner.mockReturnValue(false);

      const response = await request(app).delete('/admin/settings/config-defaults');

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('FORBIDDEN');
    });

    it('should ensure singleton exists before clearing', async () => {
      mockPrisma.adminSettings.update.mockResolvedValue(createDefaultSettings());

      await request(app).delete('/admin/settings/config-defaults');

      // upsert is called first (getOrCreateSettings), then update
      expect(mockPrisma.adminSettings.upsert).toHaveBeenCalledBefore(
        mockPrisma.adminSettings.update
      );
    });

    it('should trigger cascade invalidation', async () => {
      const mockInvalidation = {
        invalidateAdmin: vi.fn().mockResolvedValue(undefined),
      };

      const appWithInvalidation = express();
      appWithInvalidation.use(express.json());
      appWithInvalidation.use((req, _res, next) => {
        (req as express.Request & { userId: string }).userId = MOCK_USER_ID;
        next();
      });
      mountAdminSettings(appWithInvalidation, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        cascadeInvalidation: mockInvalidation as never,
      });

      mockPrisma.adminSettings.update.mockResolvedValue(createDefaultSettings());

      const response = await request(appWithInvalidation).delete('/admin/settings/config-defaults');

      expect(response.status).toBe(200);
      expect(mockInvalidation.invalidateAdmin).toHaveBeenCalled();
    });
  });
});
