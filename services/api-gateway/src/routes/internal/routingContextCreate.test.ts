/**
 * Tests for POST /internal/v1/routing-context
 *
 * Isolates the HTTP layer: the orchestration (`resolveRoutingContext`) is
 * unit-tested in common-types, so here it's mocked to exercise the parse →
 * resolve → respond wiring plus the bot-author and validation error paths.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import type { Redis } from 'ioredis';

const mockResolveRoutingContext = vi.fn();

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

// Partial-mock identity: stub getOrCreatePersonaResolver (the handler calls
// it directly) so the factory doesn't construct a real PersonaResolver against
// the mocked prisma and register it in the module-level per-PrismaClient
// WeakMap (getOrCreatePersonaResolver's registry) — a real instance there
// would be shared beyond this test via that registry. Also stub
// resolveRoutingContext to isolate the HTTP layer. UserService is reached via
// getOrCreateUserService (the real AuthMiddleware path), so keep the real
// export by spreading the actual module.
vi.mock('@tzurot/identity', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/identity')>('@tzurot/identity');
  return {
    ...actual,
    getOrCreatePersonaResolver: vi.fn(),
    resolveRoutingContext: (...args: unknown[]) => mockResolveRoutingContext(...args),
  };
});

import { handleRoutingContextCreate } from './routingContextCreate.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import { MemoryModeSessionManager } from '../../services/MemoryModeSessionManager.js';

const VALID_BODY = {
  discordId: '278863839632818186',
  username: 'lila',
  displayName: 'Lila',
  personalityId: '550e8400-e29b-41d4-a716-446655440002',
};

const RESOLVED = {
  userId: '11111111-1111-1111-1111-111111111111',
  personaId: '550e8400-e29b-41d4-a716-446655440003',
  personaName: 'Nyx',
  timezone: 'UTC',
  contextEpoch: '2026-06-20T00:00:00.000Z',
};

const store = new Map<string, string>();
const fakeRedis = {
  get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
  mget: vi.fn((keys: string[]) => Promise.resolve(keys.map(key => store.get(key) ?? null))),
  setex: vi.fn((key: string, _ttl: number, value: string) =>
    Promise.resolve(store.set(key, value))
  ),
};
const redis = fakeRedis as unknown as Redis;

function buildApp(redisClient: Redis | null = redis): express.Express {
  const app = express();
  app.use(express.json());
  app.post(
    '/internal/v1/routing-context',
    handleRoutingContextCreate({
      prisma: {} as unknown as PrismaClient,
      ...stubRouteResolvers(),
      redis: redisClient ?? undefined,
    })
  );
  return app;
}

/** Seed an incognito session the way the gateway writes one: under the Discord id. */
async function enableIncognito(): Promise<void> {
  await new MemoryModeSessionManager(redis, 'incognito').enable(
    VALID_BODY.discordId,
    VALID_BODY.personalityId,
    '1h'
  );
}

describe('POST /api/internal/v1/routing-context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    fakeRedis.mget.mockImplementation(async keys => keys.map(key => store.get(key) ?? null));
  });
  afterEach(() => vi.restoreAllMocks());

  it('returns the turn mode stored under the Discord id', async () => {
    mockResolveRoutingContext.mockResolvedValue(RESOLVED);
    await enableIncognito();

    const response = await request(buildApp())
      .post('/internal/v1/routing-context')
      .send(VALID_BODY);

    expect(response.status).toBe(200);
    expect(response.body.turnMode).toEqual({
      usesPast: true,
      leavesTrace: false,
      knowsYou: true,
    });
  });

  it('returns 503 and no mode when the store fails twice', async () => {
    mockResolveRoutingContext.mockResolvedValue(RESOLVED);
    fakeRedis.mget.mockRejectedValue(new Error('store down'));

    const response = await request(buildApp())
      .post('/internal/v1/routing-context')
      .send(VALID_BODY);

    expect(response.status).toBe(503);
    expect(response.body).not.toHaveProperty('turnMode');
  });

  it('returns the right mode when one store read fails', async () => {
    mockResolveRoutingContext.mockResolvedValue(RESOLVED);
    await enableIncognito();
    fakeRedis.mget.mockRejectedValueOnce(new Error('connection reset'));

    const response = await request(buildApp())
      .post('/internal/v1/routing-context')
      .send(VALID_BODY);

    expect(response.status).toBe(200);
    expect(response.body.turnMode).toMatchObject({ usesPast: true, leavesTrace: false });
  });

  it('returns 503 when there is no Redis client', async () => {
    mockResolveRoutingContext.mockResolvedValue(RESOLVED);

    const response = await request(buildApp(null))
      .post('/internal/v1/routing-context')
      .send(VALID_BODY);

    expect(response.status).toBe(503);
  });

  it('resolves and returns the routing bundle', async () => {
    mockResolveRoutingContext.mockResolvedValue(RESOLVED);

    const response = await request(buildApp())
      .post('/internal/v1/routing-context')
      .send(VALID_BODY);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject(RESOLVED);
    // The parsed request is forwarded verbatim to the resolver.
    expect(mockResolveRoutingContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        discordId: '278863839632818186',
        personalityId: '550e8400-e29b-41d4-a716-446655440002',
      })
    );
  });

  it('returns 400 for a bot author (resolver returns null)', async () => {
    mockResolveRoutingContext.mockResolvedValue(null);

    const response = await request(buildApp())
      .post('/internal/v1/routing-context')
      .send({ ...VALID_BODY, isBot: true });

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
    // A refused provisioning never reaches the session store
    expect(fakeRedis.mget).not.toHaveBeenCalled();
  });

  it('returns 400 when the request body is invalid', async () => {
    const response = await request(buildApp())
      .post('/internal/v1/routing-context')
      .send({ discordId: '', username: 'x' }); // missing displayName + personalityId, empty discordId

    expect(response.status).toBe(400);
    expect(mockResolveRoutingContext).not.toHaveBeenCalled();
  });
});
