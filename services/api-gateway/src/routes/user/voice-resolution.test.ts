/**
 * Tests for /user/voice-resolution route. Mocks TtsConfigResolver,
 * SttResolver, and fetchAllTzurotVoices at the boundary so we only validate
 * the route's orchestration.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, RequestHandler, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { asRouteHandler, stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import type { RouteDeps } from '../routeDeps.js';

vi.mock('../../services/AuthMiddleware.js', () => ({
  requireUserAuth: () => (_req: Request, _res: Response, next: () => void) => next(),
  requireProvisionedUser: () => (_req: Request, _res: Response, next: () => void) => next(),
}));
vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
}));
vi.mock('../../utils/resolveProvisionedUserId.js', () => ({
  resolveProvisionedUserId: vi.fn(() => 'user-uuid-1'),
}));

const mockResolveAudioProviderKeys = vi.fn();
vi.mock('../../utils/audioProviderKeyResolver.js', () => ({
  resolveAudioProviderKeys: (...args: unknown[]) => mockResolveAudioProviderKeys(...args),
}));

const mockFetchAllTzurotVoices = vi.fn();
vi.mock('../../utils/tzurotVoices.js', () => ({
  fetchAllTzurotVoices: (...args: unknown[]) => mockFetchAllTzurotVoices(...args),
}));

const mockIsBotOwner = vi.hoisted(() => vi.fn());
vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return { ...actual, isBotOwner: mockIsBotOwner };
});

const mockResolveConfig = vi.fn();
const mockResolveStt = vi.fn();
const mockResolveOverrides = vi.fn();
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('@tzurot/config-resolver', () => {
  class FakeTtsConfigResolver {
    resolveConfig(...args: unknown[]) {
      return mockResolveConfig(...args);
    }
  }
  class FakeSttResolver {
    resolveProvider(...args: unknown[]) {
      return mockResolveStt(...args);
    }
  }
  return {
    TtsConfigResolver: FakeTtsConfigResolver,
    SttResolver: FakeSttResolver,
  };
});

const { handleGetVoiceResolution } = await import('./voice-resolution.js');

function makeMockRes() {
  const json = vi.fn();
  const status = vi.fn().mockReturnThis();
  return { res: { status, json } as unknown as Response, json, status };
}
function makeMockReq(query: Record<string, unknown> = {}): Request {
  return {
    userId: '111111111111111111',
    params: {},
    body: {},
    query,
  } as unknown as Request;
}

const VALID_PERSONALITY_ID = '11111111-1111-4111-8111-111111111111';

const mockPrisma = {
  personality: { findFirst: vi.fn() },
  personalityOwner: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
};

/** Build one bare handler with the mock deps — the shape mounts.ts registers. */
function buildHandler(handler: (deps: RouteDeps) => RequestHandler) {
  const resolvers = stubRouteResolvers();
  // Route the cascade-resolver seam through the test-local mock so the
  // Voice Response Mode resolution is assertable.
  const cascadeResolver = {
    ...resolvers.cascadeResolver,
    resolveOverrides: mockResolveOverrides,
  } as unknown as RouteDeps['cascadeResolver'];
  const deps: RouteDeps = { ...resolvers, cascadeResolver, prisma: mockPrisma as never };
  return { handler: asRouteHandler(handler(deps)) };
}

describe('user/voice-resolution route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsBotOwner.mockReturnValue(false);
    mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
    // Default cascade resolution: hardcoded tier supplies the voice mode.
    mockResolveOverrides.mockResolvedValue({
      voiceResponseMode: 'always',
      sources: { voiceResponseMode: 'hardcoded' },
    });
  });

  it('returns the resolved tts/stt/voices payload on the happy path', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'Alice',
      voiceEnabled: true,
      isPublic: true,
      closedToNewUsers: false,
      ownerId: 'owner-uuid-1',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'mistral' },
      source: 'user-default',
      configName: 'mistral-default',
    });
    mockResolveStt.mockResolvedValue({ provider: 'mistral', source: 'tts-derived' });
    mockResolveAudioProviderKeys.mockResolvedValue({
      keys: new Map([['mistral', 'sk-test']]),
    });
    mockFetchAllTzurotVoices.mockResolvedValue({
      voices: [
        { provider: 'mistral', voiceId: 'v1', name: 'tzu_alice', slug: 'alice' },
        { provider: 'mistral', voiceId: 'v2', name: 'tzu_bob', slug: 'bob' },
      ],
      totalVoicesByProvider: new Map([['mistral', 5]]),
      warnings: [],
    });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceEnabled: true,
        voiceResponseMode: { value: 'always', source: 'hardcoded' },
        tts: expect.objectContaining({ provider: 'mistral', source: 'user-default' }),
        stt: expect.objectContaining({ provider: 'mistral', source: 'tts-derived' }),
        voices: expect.objectContaining({
          tzurotCount: 2,
          totalVoices: 5,
          previewSlugs: ['alice', 'bob'],
        }),
      })
    );
  });

  it('resolves Voice Response Mode through the cascade resolver, honoring channelId', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'Alice',
      voiceEnabled: false,
      isPublic: true,
      closedToNewUsers: false,
      ownerId: 'owner-uuid-1',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockResolveOverrides.mockResolvedValue({
      voiceResponseMode: 'voice-only',
      sources: { voiceResponseMode: 'channel' },
    });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json } = makeMockRes();

    await handler(
      makeMockReq({ personalityId: VALID_PERSONALITY_ID, channelId: '222222222222222222' }),
      res
    );

    expect(mockResolveOverrides).toHaveBeenCalledWith(
      '111111111111111111',
      VALID_PERSONALITY_ID,
      '222222222222222222'
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceEnabled: false,
        voiceResponseMode: { value: 'voice-only', source: 'channel' },
      })
    );
  });

  it('rejects a non-snowflake channelId before the handler (manifest query validation)', async () => {
    // The manifest is the ONLY validation layer for this query — the def's
    // channelId regex runs in withManifestInput, so a malformed id 400s
    // without touching Prisma.
    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(
      makeMockReq({ personalityId: VALID_PERSONALITY_ID, channelId: 'not-a-snowflake' }),
      res
    );

    expect(status).toHaveBeenCalledWith(StatusCodes.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('channelId') })
    );
    expect(mockPrisma.personality.findFirst).not.toHaveBeenCalled();
  });

  it('STT resolution is delegated to SttResolver (returns whatever it returns)', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'Alice',
      voiceEnabled: true,
      isPublic: true,
      closedToNewUsers: false,
      ownerId: 'owner-uuid-1',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'self-hosted' },
      source: 'hardcoded',
    });
    mockResolveStt.mockResolvedValue({ provider: 'voice-engine', source: 'hardcoded' });
    mockResolveAudioProviderKeys.mockResolvedValue({ keys: new Map() });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(mockResolveStt).toHaveBeenCalledWith('111111111111111111');
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        stt: { provider: 'voice-engine', source: 'hardcoded' },
      })
    );
  });

  it('returns empty voice summary when user has no audio provider keys', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'Alice',
      voiceEnabled: true,
      isPublic: true,
      closedToNewUsers: false,
      ownerId: 'owner-uuid-1',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'self-hosted' },
      source: 'hardcoded',
    });
    mockResolveStt.mockResolvedValue({ provider: 'voice-engine', source: 'hardcoded' });
    mockResolveAudioProviderKeys.mockResolvedValue({ keys: new Map() });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(mockFetchAllTzurotVoices).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        voices: { tzurotCount: 0, totalVoices: 0, previewSlugs: [] },
      })
    );
  });

  it('returns 404 when personality is missing', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue(null);

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(status).toHaveBeenCalledWith(404);
  });

  it('returns 404 when personality is private and caller has no view access', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'SecretAlice',
      voiceEnabled: true,
      isPublic: false,
      closedToNewUsers: false,
      ownerId: 'other-user-uuid',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.NOT_FOUND);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'NOT_FOUND',
        message: 'Personality not found',
      })
    );
    expect(mockPrisma.personalityOwner.findUnique).toHaveBeenCalledWith({
      where: {
        personalityId_userId: {
          personalityId: VALID_PERSONALITY_ID,
          userId: 'user-uuid-1',
        },
      },
    });
    expect(mockResolveOverrides).not.toHaveBeenCalled();
    expect(mockResolveConfig).not.toHaveBeenCalled();
    expect(mockResolveStt).not.toHaveBeenCalled();
    expect(mockResolveAudioProviderKeys).not.toHaveBeenCalled();
    expect(mockFetchAllTzurotVoices).not.toHaveBeenCalled();
  });

  it('bypasses the visibility check for the bot owner (no co-owner lookup)', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'SecretAlice',
      voiceEnabled: true,
      isPublic: false,
      closedToNewUsers: false,
      ownerId: 'other-user-uuid',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockIsBotOwner.mockReturnValue(true);
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'mistral' },
      source: 'user-default',
      configName: 'mistral-default',
    });
    mockResolveStt.mockResolvedValue({ provider: 'mistral', source: 'tts-derived' });
    mockResolveAudioProviderKeys.mockResolvedValue({ keys: new Map() });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.OK);
    // The owner bypass returns before the co-owner lookup — that is what
    // distinguishes the owner path from the co-owner path.
    expect(mockIsBotOwner).toHaveBeenCalledWith('111111111111111111');
    expect(mockPrisma.personalityOwner.findUnique).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        personalityName: 'SecretAlice',
        voiceEnabled: true,
        voiceResponseMode: { value: 'always', source: 'hardcoded' },
        tts: expect.objectContaining({ provider: 'mistral', source: 'user-default' }),
        stt: expect.objectContaining({ provider: 'mistral', source: 'tts-derived' }),
        voices: expect.any(Object),
      })
    );
  });

  it('returns 200 when personality is private and owned directly by the caller', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'MyPrivateAlice',
      voiceEnabled: true,
      isPublic: false,
      closedToNewUsers: false,
      ownerId: 'user-uuid-1',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'self-hosted' },
      source: 'hardcoded',
    });
    mockResolveStt.mockResolvedValue({ provider: 'voice-engine', source: 'hardcoded' });
    mockResolveAudioProviderKeys.mockResolvedValue({ keys: new Map() });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        personalityName: 'MyPrivateAlice',
        voiceEnabled: true,
      })
    );
    expect(mockPrisma.personalityOwner.findUnique).not.toHaveBeenCalled();
  });

  it('returns 200 when personality is private and caller is in personalityOwner', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'CoOwnedAlice',
      voiceEnabled: true,
      isPublic: false,
      closedToNewUsers: false,
      ownerId: 'other-user-uuid',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockPrisma.personalityOwner.findUnique.mockResolvedValue({
      personalityId: VALID_PERSONALITY_ID,
      userId: 'user-uuid-1',
    });
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'self-hosted' },
      source: 'hardcoded',
    });
    mockResolveStt.mockResolvedValue({ provider: 'voice-engine', source: 'hardcoded' });
    mockResolveAudioProviderKeys.mockResolvedValue({ keys: new Map() });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(mockPrisma.personalityOwner.findUnique).toHaveBeenCalledWith({
      where: {
        personalityId_userId: {
          personalityId: VALID_PERSONALITY_ID,
          userId: 'user-uuid-1',
        },
      },
    });
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        personalityName: 'CoOwnedAlice',
      })
    );
  });

  it('skips audio provider key resolution and voice listing when skipVoices is true', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'Alice',
      voiceEnabled: true,
      isPublic: true,
      closedToNewUsers: false,
      ownerId: 'owner-uuid-1',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'mistral' },
      source: 'user-default',
      configName: 'mistral-default',
    });
    mockResolveStt.mockResolvedValue({ provider: 'mistral', source: 'tts-derived' });
    mockResolveAudioProviderKeys.mockResolvedValue({
      keys: new Map([['mistral', 'fake-mistral-key']]),
    });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID, skipVoices: 'true' }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(mockResolveAudioProviderKeys).not.toHaveBeenCalled();
    expect(mockFetchAllTzurotVoices).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        voices: { tzurotCount: 0, totalVoices: 0, previewSlugs: [] },
      })
    );
  });

  it('still resolves audio provider keys and lists voices when skipVoices is false', async () => {
    mockPrisma.personality.findFirst.mockResolvedValue({
      id: VALID_PERSONALITY_ID,
      name: 'Alice',
      voiceEnabled: true,
      isPublic: true,
      closedToNewUsers: false,
      ownerId: 'owner-uuid-1',
    });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-uuid-1' });
    mockResolveConfig.mockResolvedValue({
      config: { provider: 'mistral' },
      source: 'user-default',
      configName: 'mistral-default',
    });
    mockResolveStt.mockResolvedValue({ provider: 'mistral', source: 'tts-derived' });
    mockResolveAudioProviderKeys.mockResolvedValue({
      keys: new Map([['mistral', 'fake-mistral-key']]),
    });
    mockFetchAllTzurotVoices.mockResolvedValue({
      voices: [{ provider: 'mistral', voiceId: 'v1', name: 'tzu_alice', slug: 'alice' }],
      totalVoicesByProvider: new Map([['mistral', 3]]),
      warnings: [],
    });

    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, json, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID, skipVoices: 'false' }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(mockResolveAudioProviderKeys).toHaveBeenCalledWith(mockPrisma, '111111111111111111');
    expect(mockFetchAllTzurotVoices).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        voices: { tzurotCount: 1, totalVoices: 3, previewSlugs: ['alice'] },
      })
    );
  });

  it('rejects an invalid skipVoices value via manifest query validation', async () => {
    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: VALID_PERSONALITY_ID, skipVoices: 'yes' }), res);

    expect(status).toHaveBeenCalledWith(StatusCodes.BAD_REQUEST);
    expect(mockPrisma.personality.findFirst).not.toHaveBeenCalled();
  });

  it('rejects non-uuid personalityId via Zod', async () => {
    const { handler } = buildHandler(handleGetVoiceResolution);
    const { res, status } = makeMockRes();

    await handler(makeMockReq({ personalityId: 'not-a-uuid' }), res);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockPrisma.personality.findFirst).not.toHaveBeenCalled();
  });
});
