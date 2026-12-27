/**
 * Tests for POST /wallet/set route
 *
 * Comprehensive tests for API key storage including validation,
 * encryption, and error handling.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';
import { AIProvider } from '@tzurot/common-types/constants/ai';

// Mock apiKeyValidation module
vi.mock('../../utils/apiKeyValidation.js', () => ({
  validateApiKey: vi.fn(),
}));

// Import after mock setup to get the mocked version
import { validateApiKey } from '../../utils/apiKeyValidation.js';
const mockValidateApiKey = vi.mocked(validateApiKey);

// Mock config for bot owner testing
let mockBotOwnerId: string | undefined = undefined;

// Mock dependencies
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({
      BOT_OWNER_ID: mockBotOwnerId,
    }),
  };
});

vi.mock('@tzurot/common-types/utils/encryption', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/encryption')>(
    '@tzurot/common-types/utils/encryption'
  );
  return {
    ...actual,
    encryptApiKey: vi.fn().mockReturnValue({
      iv: 'mock-iv-12345678901234567890123456789012',
      content: 'mock-encrypted-content',
      tag: 'mock-tag-12345678901234567890123456',
    }),
  };
});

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

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: (discordId: string) => {
      return mockBotOwnerId !== undefined && mockBotOwnerId === discordId;
    },
  };
});

// Uses the shared mock at `src/services/__mocks__/AuthMiddleware.ts`
// (auto-discovered by vitest). Passes `getOrCreateUserService` through to
// the real implementation and stubs `requireUserAuth` / `requireProvisionedUser`
// as passthrough middleware.
vi.mock('../../services/AuthMiddleware.js');

vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

// Mock Prisma - includes methods needed by UserService
const mockPrisma = {
  user: {
    findUnique: vi.fn().mockResolvedValue(null), // No existing user - triggers create
    update: vi.fn().mockResolvedValue({ id: 'user-uuid-123' }),
    upsert: vi.fn().mockResolvedValue({ id: 'user-uuid-123' }),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }), // notifyOptedInAt stamp
  },
  persona: {
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  userApiKey: {
    upsert: vi.fn().mockResolvedValue({ id: 'key-uuid-123' }),
  },
  // UserService creates user + default persona atomically via a
  // single $executeRaw CTE. The mock just needs to resolve successfully.
  $executeRaw: vi.fn().mockResolvedValue(1),
};

import { handleSetWalletKey } from './setKey.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { asRouteHandler } from '../../test/shared-route-test-utils.js';

// Helper to create mock request/response
function createMockReqRes(body: Record<string, unknown> = {}) {
  const req = {
    body,
    userId: 'discord-user-123',
    provisionedUserId: 'user-uuid-123',
    provisionedDefaultPersonaId: 'persona-uuid-default',
  } as unknown as Request & { userId: string };

  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;

  return { req, res };
}

// Helper to call the route handler directly
async function callHandler(
  prisma: unknown,
  req: Request & { userId: string },
  res: Response
): Promise<void> {
  const handler = asRouteHandler(handleSetWalletKey({ prisma: prisma as PrismaClient }));
  await handler(req, res);
}

describe('POST /api/user/wallet/set', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateApiKey.mockResolvedValue({ valid: true, credits: 100 });
    mockBotOwnerId = undefined; // Reset bot owner for each test
  });

  describe('validation', () => {
    it('should reject request with missing provider', async () => {
      const { req, res } = createMockReqRes({ apiKey: 'test-key' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should reject request with missing apiKey', async () => {
      const { req, res } = createMockReqRes({ provider: 'openrouter' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should reject request with empty apiKey', async () => {
      const { req, res } = createMockReqRes({ provider: 'openrouter', apiKey: '' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should reject invalid provider', async () => {
      const { req, res } = createMockReqRes({ provider: 'invalid-provider', apiKey: 'test-key' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('provider'),
        })
      );
    });
  });

  describe('API key validation', () => {
    it('should validate API key with provider', async () => {
      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(mockValidateApiKey).toHaveBeenCalledWith('sk-valid-key', AIProvider.OpenRouter);
    });

    it('should return 401 for invalid API key', async () => {
      mockValidateApiKey.mockResolvedValue({
        valid: false,
        errorCode: 'INVALID_KEY',
        error: 'Invalid API key',
      });

      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-invalid-key',
      });

      await callHandler(mockPrisma, req, res);

      // The upstream provider rejected the credential — an authentication
      // failure (401). bot-client renders 401 and 403 identically here.
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'UNAUTHORIZED',
        })
      );
      expect(mockPrisma.userApiKey.upsert).not.toHaveBeenCalled();
    });

    it('should return 402 for quota exceeded', async () => {
      mockValidateApiKey.mockResolvedValue({
        valid: false,
        errorCode: 'QUOTA_EXCEEDED',
        error: 'Insufficient credits',
      });

      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-no-credits',
      });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'PAYMENT_REQUIRED',
        })
      );
    });

    it('should return 400 for other validation errors', async () => {
      mockValidateApiKey.mockResolvedValue({
        valid: false,
        errorCode: 'UNKNOWN',
        error: 'Could not reach provider',
      });

      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-test-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should return 400 with descriptive message for missing permissions', async () => {
      mockValidateApiKey.mockResolvedValue({
        valid: false,
        errorCode: 'MISSING_PERMISSIONS',
        error: 'Your ElevenLabs API key is valid but missing required permissions.',
      });

      const { req, res } = createMockReqRes({
        provider: AIProvider.ElevenLabs,
        apiKey: 'sk-eleven-scoped',
      });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('missing required permissions'),
        })
      );
    });

    it('should return 400 with descriptive message for ACCOUNT_PROBLEM', async () => {
      mockValidateApiKey.mockResolvedValue({
        valid: false,
        errorCode: 'ACCOUNT_PROBLEM',
        error: 'z.ai reports an account billing or status issue — check your z.ai account',
      });

      const { req, res } = createMockReqRes({
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-account-issue',
      });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          code: 'ACCOUNT_PROBLEM',
          message: 'z.ai reports an account billing or status issue — check your z.ai account',
        })
      );
    });

    it('should return 400 (not 402) for UNKNOWN busy 429', async () => {
      mockValidateApiKey.mockResolvedValue({
        valid: false,
        errorCode: 'UNKNOWN',
        error: 'HTTP 429',
      });

      const { req, res } = createMockReqRes({
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-busy',
      });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('successful key storage', () => {
    it('should encrypt and store API key', async () => {
      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      // UserService now generates deterministic UUIDs for users
      expect(mockPrisma.userApiKey.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId_provider: {
              userId: expect.any(String), // Deterministic UUID generated by UserService
              provider: AIProvider.OpenRouter,
            },
          },
          create: expect.objectContaining({
            provider: AIProvider.OpenRouter,
            iv: expect.any(String),
            content: expect.any(String),
            tag: expect.any(String),
            lastValidatedAt: expect.any(Date),
          }),
        })
      );
    });

    it('resets providerRoutingOptOut to pinned on the update branch when a key is replaced', async () => {
      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      const upsertCall = mockPrisma.userApiKey.upsert.mock.calls[0][0] as {
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      };
      expect(upsertCall.update.providerRoutingOptOut).toBe(false);
      expect(upsertCall.create).not.toHaveProperty('providerRoutingOptOut');
    });

    it('stamps lastValidatedAt on both upsert branches (the key was just validated)', async () => {
      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(mockPrisma.userApiKey.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            lastValidatedAt: expect.any(Date),
          }),
          create: expect.objectContaining({
            lastValidatedAt: expect.any(Date),
          }),
        })
      );

      const upsertCall = mockPrisma.userApiKey.upsert.mock.calls[0][0] as {
        create: { lastValidatedAt: Date };
        update: { lastValidatedAt: Date };
      };
      expect(upsertCall.update.lastValidatedAt).toBe(upsertCall.create.lastValidatedAt);
    });

    it('stamps notifyOptedInAt after storing the key (BYOK = deliberate use)', async () => {
      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123', notifyOptedInAt: null },
        data: { notifyOptedInAt: expect.any(Date) },
      });
    });

    it('lifts an infrastructure auto-disable on BYOK setup (flag-guarded, never touches opt-outs)', async () => {
      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123', notifyAutoDisabledAt: { not: null } },
        data: { notifyEnabled: true, notifyAutoDisabledAt: null },
      });
    });

    it('still reports success when the stamp write fails (best-effort bookkeeping)', async () => {
      mockPrisma.user.updateMany.mockRejectedValueOnce(new Error('db blip'));
      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      // The key was stored — a failed eligibility stamp must not 500 the
      // request (it self-heals on the user's first generation).
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('does not stamp notifyOptedInAt when key validation fails', async () => {
      mockValidateApiKey.mockResolvedValue({ valid: false, errorCode: 'INVALID_KEY' });

      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-bad-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('should return success with credits', async () => {
      mockValidateApiKey.mockResolvedValue({ valid: true, credits: 50.25 });

      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          provider: AIProvider.OpenRouter,
          credits: 50.25,
        })
      );
    });

    it('should return success without credits when not provided', async () => {
      mockValidateApiKey.mockResolvedValue({ valid: true });

      const { req, res } = createMockReqRes({
        provider: AIProvider.OpenRouter,
        apiKey: 'sk-valid-key',
      });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          provider: AIProvider.OpenRouter,
          credits: undefined,
        })
      );
    });
  });

  describe('provider validation', () => {
    it('should support OpenRouter provider', () => {
      expect(AIProvider.OpenRouter).toBe('openrouter');
    });
  });
});
