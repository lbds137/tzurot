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
import { buildFooterLines } from '@tzurot/common-types/constants/footerLines';
import { stripBotFooters } from '@tzurot/common-types/utils/discord';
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
import {
  ackModeEndedMarkers,
  buildModeEndedKey,
  serializeModeEndedValue,
} from '../../services/modeEndedStore.js';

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
  setex: vi.fn((key: string, _ttl: number, value: string) => {
    store.set(key, value);
    return Promise.resolve('OK');
  }),
  del: vi.fn((...keys: string[]) => {
    let deleted = 0;
    for (const key of keys) {
      if (store.delete(key)) {
        deleted += 1;
      }
    }
    return Promise.resolve(deleted);
  }),
  eval: vi.fn((_script: string, _numKeys: number, key: string, expectedValue: string) => {
    if (store.get(key) === expectedValue) {
      store.delete(key);
      return Promise.resolve(1);
    }
    return Promise.resolve(0);
  }),
  multi: vi.fn(() => {
    const ops: (() => unknown)[] = [];
    const tx = {
      set(key: string, value: string) {
        ops.push(() => {
          store.set(key, value);
          return 'OK';
        });
        return tx;
      },
      setex(key: string, _ttl: number, value: string) {
        ops.push(() => {
          store.set(key, value);
          return 'OK';
        });
        return tx;
      },
      del(...keys: string[]) {
        ops.push(() => {
          let deleted = 0;
          for (const key of keys) {
            if (store.delete(key)) {
              deleted += 1;
            }
          }
          return deleted;
        });
        return tx;
      },
      exec() {
        return Promise.resolve(ops.map(op => [null, op()]));
      },
    };
    return tx;
  }),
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
    expect(response.body).not.toHaveProperty('endedMode');
  });

  it('returns endedMode after a timed mode expires and omits it after ack', async () => {
    mockResolveRoutingContext.mockResolvedValue(RESOLVED);
    const endedAt = new Date(Date.now() - 60_000).toISOString();
    store.set(
      buildModeEndedKey(VALID_BODY.discordId, VALID_BODY.personalityId, 'incognito'),
      serializeModeEndedValue(endedAt)
    );

    const first = await request(buildApp()).post('/internal/v1/routing-context').send(VALID_BODY);

    expect(first.status).toBe(200);
    expect(first.body.turnMode).toEqual({
      usesPast: true,
      leavesTrace: true,
      knowsYou: true,
    });
    expect(first.body.endedMode).toEqual({
      endedMode: 'offRecord',
      remainingMode: 'normal',
      scope: 'character',
      endedAt,
      ackMarkers: [
        {
          target: VALID_BODY.personalityId,
          switchName: 'incognito',
          endsAt: endedAt,
        },
      ],
    });

    await ackModeEndedMarkers(redis, VALID_BODY.discordId, first.body.endedMode.ackMarkers);

    const second = await request(buildApp()).post('/internal/v1/routing-context').send(VALID_BODY);

    expect(second.status).toBe(200);
    expect(second.body).not.toHaveProperty('endedMode');
  });

  it('real chain: expired timed session -> routing-context -> approved footer line -> stripBotFooters -> ack -> omitted', async () => {
    mockResolveRoutingContext.mockResolvedValue(RESOLVED);
    const baseMs = Date.parse('2026-12-27T12:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseMs);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(baseMs);
    try {
      await new MemoryModeSessionManager(redis, 'incognito').enable(
        VALID_BODY.discordId,
        VALID_BODY.personalityId,
        '30m'
      );
      const endedAtMs = baseMs + 30 * 60 * 1000;
      const endedAt = new Date(endedAtMs).toISOString();
      const unix = Math.floor(endedAtMs / 1000);

      // Simulate Redis TTL expiring the live key while the ended marker remains.
      vi.setSystemTime(endedAtMs + 1_000);
      nowSpy.mockReturnValue(endedAtMs + 1_000);
      store.delete(`incognito:${VALID_BODY.discordId}:${VALID_BODY.personalityId}`);

      const first = await request(buildApp()).post('/internal/v1/routing-context').send(VALID_BODY);
      expect(first.status).toBe(200);
      const ended = first.body.endedMode;
      expect(ended).toMatchObject({
        endedMode: 'offRecord',
        remainingMode: 'normal',
        scope: 'character',
        endedAt,
      });

      const lines = buildFooterLines({
        style: 'off',
        modeEnded: {
          endedMode: ended.endedMode,
          remainingMode: ended.remainingMode,
          scope: ended.scope,
          characterName: 'Nyx',
          endedAt: ended.endedAt,
        },
      });
      const expectedLine = `🤫 Off the record with Nyx ended <t:${unix}:R>. From this reply on, chats are remembered again.`;
      expect(lines).toEqual([expectedLine]);
      expect(stripBotFooters(`Hello!\n-# ${lines[0]}`)).toBe('Hello!');

      const deleted = await ackModeEndedMarkers(redis, VALID_BODY.discordId, ended.ackMarkers);
      expect(deleted).toBe(1);

      const second = await request(buildApp())
        .post('/internal/v1/routing-context')
        .send(VALID_BODY);
      expect(second.status).toBe(200);
      expect(second.body).not.toHaveProperty('endedMode');
    } finally {
      vi.useRealTimers();
    }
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
