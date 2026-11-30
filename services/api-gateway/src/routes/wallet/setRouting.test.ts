/**
 * Tests for PATCH /wallet/:provider/routing route
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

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

vi.mock('../../services/AuthMiddleware.js');

vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

const mockPrisma = {
  userApiKey: {
    findFirst: vi.fn(),
    update: vi.fn(),
  },
};

const mockInvalidation = {
  invalidateUserApiKeys: vi.fn().mockResolvedValue(undefined),
};

import { handleSetWalletKeyRouting } from './setRouting.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { asRouteHandler } from '../../test/shared-route-test-utils.js';
import type { RouteDeps } from '../routeDeps.js';

function createMockReqRes(provider: string, body: unknown) {
  const req = {
    params: { provider },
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

async function callHandler(req: Request & { userId: string }, res: Response): Promise<void> {
  const handler = asRouteHandler(
    handleSetWalletKeyRouting({
      prisma: mockPrisma as unknown as PrismaClient,
      apiKeyCacheInvalidation: mockInvalidation as unknown as RouteDeps['apiKeyCacheInvalidation'],
    })
  );
  await handler(req, res);
}

describe('PATCH /api/user/wallet/:provider/routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.userApiKey.findFirst.mockResolvedValue({ id: 'key-uuid-123' });
    mockPrisma.userApiKey.update.mockResolvedValue({ id: 'key-uuid-123' });
    mockInvalidation.invalidateUserApiKeys.mockResolvedValue(undefined);
  });

  it('rejects a non-openrouter provider with 400 and writes nothing', async () => {
    const { req, res } = createMockReqRes(AIProvider.ElevenLabs, { optOut: true });

    await callHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'VALIDATION_ERROR' }));
    expect(mockPrisma.userApiKey.update).not.toHaveBeenCalled();
  });

  it('rejects a body with a non-strict extra key with 400', async () => {
    const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut: true, extra: 1 });

    await callHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.userApiKey.update).not.toHaveBeenCalled();
  });

  it('rejects a non-boolean optOut with 400', async () => {
    const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut: 'yes' });

    await callHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.userApiKey.update).not.toHaveBeenCalled();
  });

  it('returns 404 when the user has no row for the provider', async () => {
    mockPrisma.userApiKey.findFirst.mockResolvedValue(null);
    const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut: true });

    await callHandler(req, res);

    expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-uuid-123', provider: 'openrouter' } })
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'NOT_FOUND' }));
    expect(mockPrisma.userApiKey.update).not.toHaveBeenCalled();
    expect(mockInvalidation.invalidateUserApiKeys).not.toHaveBeenCalled();
  });

  it('returns 404 and skips the update when the key row is inactive', async () => {
    mockPrisma.userApiKey.findFirst.mockResolvedValue({ id: 'key-uuid-123', isActive: false });
    const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut: true });

    await callHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'NOT_FOUND' }));
    expect(mockPrisma.userApiKey.update).not.toHaveBeenCalled();
    expect(mockInvalidation.invalidateUserApiKeys).not.toHaveBeenCalled();
  });

  it('returns 404 and skips invalidation when the key is deleted between lookup and update (P2025)', async () => {
    mockPrisma.userApiKey.update.mockRejectedValue(
      Object.assign(new Error('Record to update not found'), { code: 'P2025' })
    );
    const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut: true });

    await callHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'NOT_FOUND' }));
    expect(mockInvalidation.invalidateUserApiKeys).not.toHaveBeenCalled();
  });

  it('propagates a non-P2025 update failure instead of answering 404', async () => {
    const failure = Object.assign(new Error('connection lost'), { code: 'P1001' });
    mockPrisma.userApiKey.update.mockRejectedValue(failure);
    const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut: true });

    await expect(callHandler(req, res)).rejects.toBe(failure);

    expect(res.status).not.toHaveBeenCalledWith(404);
    expect(mockInvalidation.invalidateUserApiKeys).not.toHaveBeenCalled();
  });

  it('still updates and responds 200 when no cache invalidation service is wired', async () => {
    const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut: true });
    const handler = asRouteHandler(
      handleSetWalletKeyRouting({ prisma: mockPrisma as unknown as PrismaClient })
    );

    await handler(req, res);

    expect(mockPrisma.userApiKey.update).toHaveBeenCalledTimes(1);
    expect(mockInvalidation.invalidateUserApiKeys).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      provider: 'openrouter',
      providerRoutingOptOut: true,
    });
  });

  it.each([true, false])(
    'updates the column to %s, invalidates the Discord user cache, and responds',
    async optOut => {
      const { req, res } = createMockReqRes(AIProvider.OpenRouter, { optOut });

      await callHandler(req, res);

      expect(mockPrisma.userApiKey.update).toHaveBeenCalledWith({
        where: { id: 'key-uuid-123' },
        data: { providerRoutingOptOut: optOut },
      });
      expect(mockInvalidation.invalidateUserApiKeys).toHaveBeenCalledWith('discord-user-123');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        provider: 'openrouter',
        providerRoutingOptOut: optOut,
      });
    }
  );
});
