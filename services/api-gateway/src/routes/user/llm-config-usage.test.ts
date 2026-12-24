/**
 * Tests for GET /user/llm-config/:id/delete-usage
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { computeLlmConfigPermissions } from '@tzurot/common-types/utils/permissions';
import { getLlmConfigDeleteUsage } from '../../services/llmConfigUsage.js';
import { handleGetUserLlmConfigDeleteUsage } from './llm-config-usage.js';
import type { RouteDeps } from '../routeDeps.js';

vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

vi.mock('@tzurot/common-types/utils/permissions', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/permissions')>(
    '@tzurot/common-types/utils/permissions'
  );
  return {
    ...actual,
    computeLlmConfigPermissions: vi.fn(),
  };
});

vi.mock('../../services/llmConfigUsage.js', () => ({
  getLlmConfigDeleteUsage: vi.fn(),
}));

const USAGE_NONE = {
  ownDefaultChat: false,
  ownDefaultVision: false,
  ownCharacterChat: false,
  ownCharacterVision: false,
  characterChatDefault: false,
  characterVisionDefault: false,
  otherPeople: false,
};

const mockPrisma = {
  llmConfig: {
    findUnique: vi.fn(),
  },
};

const mockDeps = {
  prisma: mockPrisma as unknown as PrismaClient,
  llmConfigCacheInvalidation: undefined,
} as unknown as RouteDeps;

function createMockReqRes(params: Record<string, string>) {
  const req = {
    params,
    userId: 'discord-user-123',
    provisionedUserId: 'user-uuid-123',
  } as unknown as Request;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response;
  return { req, res };
}

function presetOwnedBy(ownerId: string): void {
  mockPrisma.llmConfig.findUnique.mockResolvedValue({
    id: 'config-123',
    ownerId,
    isGlobal: false,
    name: 'Usage Preset',
    memoryScoreThreshold: { toNumber: () => 0.5 },
    memoryLimit: 20,
  });
}

describe('GET /api/user/llm-config/:id/delete-usage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getLlmConfigDeleteUsage).mockResolvedValue(USAGE_NONE);
  });

  it('returns 404 when the config does not exist', async () => {
    mockPrisma.llmConfig.findUnique.mockResolvedValue(null);

    const handler = handleGetUserLlmConfigDeleteUsage(mockDeps);
    const { req, res } = createMockReqRes({ id: 'config-123' });
    await handler(req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(404);
    expect(getLlmConfigDeleteUsage).not.toHaveBeenCalled();
  });

  it('returns 403 for a user who cannot delete the preset, so other-people flags never leak', async () => {
    presetOwnedBy('other-user');
    vi.mocked(computeLlmConfigPermissions).mockReturnValueOnce({
      canEdit: false,
      canDelete: false,
    });

    const handler = handleGetUserLlmConfigDeleteUsage(mockDeps);
    const { req, res } = createMockReqRes({ id: 'config-123' });
    await handler(req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(getLlmConfigDeleteUsage).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.anything() })
    );
  });

  it('returns usage for the owner with chat overrides excluded', async () => {
    presetOwnedBy('user-uuid-123');
    vi.mocked(computeLlmConfigPermissions).mockReturnValueOnce({
      canEdit: true,
      canDelete: true,
    });
    vi.mocked(getLlmConfigDeleteUsage).mockResolvedValueOnce({
      ...USAGE_NONE,
      ownDefaultChat: true,
    });

    const handler = handleGetUserLlmConfigDeleteUsage(mockDeps);
    const { req, res } = createMockReqRes({ id: 'config-123' });
    await handler(req, res, vi.fn());

    expect(getLlmConfigDeleteUsage).toHaveBeenCalledWith(mockPrisma, {
      configId: 'config-123',
      userId: 'user-uuid-123',
      includeChatOverrides: false,
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      usage: { ...USAGE_NONE, ownDefaultChat: true },
    });
  });

  it('includes chat overrides for the bot owner viewing another user preset', async () => {
    presetOwnedBy('other-user');
    vi.mocked(computeLlmConfigPermissions).mockReturnValueOnce({
      canEdit: true,
      canDelete: true,
    });

    const handler = handleGetUserLlmConfigDeleteUsage(mockDeps);
    const { req, res } = createMockReqRes({ id: 'config-123' });
    await handler(req, res, vi.fn());

    expect(getLlmConfigDeleteUsage).toHaveBeenCalledWith(mockPrisma, {
      configId: 'config-123',
      userId: 'user-uuid-123',
      includeChatOverrides: true,
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
