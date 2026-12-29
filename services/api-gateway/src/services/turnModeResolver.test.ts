/**
 * Tests for resolveTurnModeWithEnded against the real MemoryModeSessionManager
 * over an in-memory Redis double.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import { MemoryModeSessionManager } from './MemoryModeSessionManager.js';
import { resolveTurnModeWithEnded, TurnModeUnavailableError } from './turnModeResolver.js';
import { setSessionMode } from './sessionModeStore.js';
import {
  createMemoryModeRedisDouble,
  type MemoryModeRedisDouble,
} from '../test/memoryModeRedisDouble.js';

const USER_ID = '278863839632818186';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';

function createFakeRedis() {
  const store = new Map<string, string>();
  const multi = vi.fn(() => {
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
        ops.push(() => keys.reduce((n, k) => (store.delete(k) ? n + 1 : n), 0));
        return tx;
      },
      exec() {
        return Promise.resolve(ops.map(op => [null, op()]));
      },
    };
    return tx;
  });
  return {
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: vi.fn((key: string, value: string) => Promise.resolve(store.set(key, value))),
    setex: vi.fn((key: string, _ttl: number, value: string) =>
      Promise.resolve(store.set(key, value))
    ),
    del: vi.fn((key: string) => Promise.resolve(store.delete(key) ? 1 : 0)),
    mget: vi.fn((keys: string[]) => Promise.resolve(keys.map(key => store.get(key) ?? null))),
    multi,
  };
}

describe('resolveTurnModeWithEnded', () => {
  let fake: ReturnType<typeof createFakeRedis>;
  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    fake = createFakeRedis();
    redis = fake as unknown as Redis;
  });

  const enable = async (mode: 'fresh' | 'incognito', personalityId = PERSONALITY_ID) => {
    await new MemoryModeSessionManager(redis, mode).enable(USER_ID, personalityId, '1h');
  };

  const resolve = () => resolveTurnModeWithEnded(redis, USER_ID, PERSONALITY_ID);

  it('uses the past and leaves a trace with no session', async () => {
    await expect(resolve()).resolves.toEqual({
      turnMode: {
        usesPast: true,
        leavesTrace: true,
        knowsYou: true,
      },
    });
  });

  it('stops using the past under a fresh session only', async () => {
    await enable('fresh');
    await expect(resolve()).resolves.toEqual({
      turnMode: {
        usesPast: false,
        leavesTrace: true,
        knowsYou: true,
      },
    });
  });

  it('stops leaving a trace under an incognito session only', async () => {
    await enable('incognito');
    await expect(resolve()).resolves.toEqual({
      turnMode: {
        usesPast: true,
        leavesTrace: false,
        knowsYou: true,
      },
    });
  });

  it('closes both under both sessions', async () => {
    await enable('fresh');
    await enable('incognito');
    await expect(resolve()).resolves.toEqual({
      turnMode: {
        usesPast: false,
        leavesTrace: false,
        knowsYou: true,
      },
    });
  });

  it('honours a session enabled for all personalities', async () => {
    await enable('incognito', 'all');
    await expect(resolve()).resolves.toMatchObject({
      turnMode: { usesPast: true, leavesTrace: false },
    });
  });

  it('reads only the four global keys when personalityId is all', async () => {
    await enable('fresh', 'all');

    await expect(resolveTurnModeWithEnded(redis, USER_ID, 'all')).resolves.toEqual({
      turnMode: { usesPast: false, leavesTrace: true, knowsYou: true },
    });
    expect(fake.mget).toHaveBeenCalledTimes(1);
    expect(fake.mget).toHaveBeenCalledWith([
      `${REDIS_KEY_PREFIXES.FRESH}${USER_ID}:all`,
      `${REDIS_KEY_PREFIXES.INCOGNITO}${USER_ID}:all`,
      `${REDIS_KEY_PREFIXES.MODE_ENDED}${USER_ID}:all:fresh`,
      `${REDIS_KEY_PREFIXES.MODE_ENDED}${USER_ID}:all:incognito`,
    ]);
  });

  it('retries once after a failed read and returns the stored mode', async () => {
    await enable('fresh');
    fake.mget.mockRejectedValueOnce(new Error('connection reset'));

    await expect(resolve()).resolves.toMatchObject({
      turnMode: { usesPast: false, leavesTrace: true },
    });

    // Each attempt is one MGET of the eight keys (live switches + ended markers, specific and global)
    expect(fake.mget).toHaveBeenCalledTimes(2);
    expect(fake.get).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('throws the typed error, with its cause, when both attempts fail', async () => {
    const failure = new Error('store down');
    fake.mget.mockRejectedValue(failure);

    const error = await resolve().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(TurnModeUnavailableError);
    expect((error as Error).cause).toBe(failure);
    expect(fake.mget).toHaveBeenCalledTimes(2);
  });

  it('logs only the ids and the error', async () => {
    const failure = new Error('store down');
    fake.mget.mockRejectedValue(failure);

    await expect(resolve()).rejects.toThrow(TurnModeUnavailableError);

    const fields = { err: failure, discordUserId: USER_ID, personalityId: PERSONALITY_ID };
    expect(mockLogger.warn).toHaveBeenCalledWith(fields, expect.any(String));
    expect(mockLogger.error).toHaveBeenCalledWith(fields, expect.any(String));
  });
});

describe('resolveTurnModeWithEnded over the stateful Redis double', () => {
  let double: MemoryModeRedisDouble;

  beforeEach(() => {
    vi.clearAllMocks();
    double = createMemoryModeRedisDouble();
  });

  it('returns the ended notice with scope all when a global timed mode expired', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-15T12:00:00.000Z'));
      await new MemoryModeSessionManager(double.redis, 'incognito').enable(USER_ID, 'all', '1h');
      vi.advanceTimersByTime(60 * 60 * 1000 + 1000);

      const resolved = await resolveTurnModeWithEnded(double.redis, USER_ID, 'all');
      expect(double.calls.mget).toBe(1);
      expect(resolved.turnMode).toEqual({
        usesPast: true,
        leavesTrace: true,
        knowsYou: true,
      });
      expect(resolved.endedMode).toMatchObject({
        endedMode: 'offRecord',
        remainingMode: 'normal',
        scope: 'all',
        endedAt: '2026-01-15T13:00:00.000Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never answers a private turn as unprotected while Off the record becomes Fresh', async () => {
    const freshKey = `${REDIS_KEY_PREFIXES.FRESH}${USER_ID}:${PERSONALITY_ID}`;
    const incognitoKey = `${REDIS_KEY_PREFIXES.INCOGNITO}${USER_ID}:${PERSONALITY_ID}`;
    // The stored Fresh value, taken from the real writer on a scratch double
    const scratch = createMemoryModeRedisDouble();
    await setSessionMode(scratch.redis, USER_ID, PERSONALITY_ID, 'fresh', '1h');
    const freshValue = scratch.peek(freshKey);
    expect(freshValue).not.toBeNull();
    const expiryMs = Date.now() + 3_600_000;

    // Sweep the tick at which the MULTI that switches Off the record to Fresh
    // lands between the resolver's reads. The write is one exec(), so it is
    // atomic in the double; only its position relative to the reads varies.
    for (let delay = 0; delay <= 12; delay += 1) {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'offRecord', '1h');

      const pending = resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
      const write = double.redis.multi();
      write.del(incognitoKey);
      write.set(freshKey, freshValue ?? '', 'PXAT', expiryMs);
      for (let tick = 0; tick < delay; tick += 1) {
        await Promise.resolve();
      }
      await write.exec();

      const { turnMode: mode } = await pending;
      expect(mode.usesPast && mode.leavesTrace).toBe(false);
    }
  });

  it('counts an unreadable value under either prefix as on, and deletes nothing', async () => {
    const freshKey = `${REDIS_KEY_PREFIXES.FRESH}${USER_ID}:${PERSONALITY_ID}`;
    const incognitoKey = `${REDIS_KEY_PREFIXES.INCOGNITO}${USER_ID}:all`;
    double.seed(freshKey, 'not json');
    double.seed(incognitoKey, '{"truncated"');

    await expect(resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID)).resolves.toEqual({
      turnMode: {
        usesPast: false,
        leavesTrace: false,
        knowsYou: true,
      },
    });
    expect(double.peek(freshKey)).toBe('not json');
    expect(double.peek(incognitoKey)).toBe('{"truncated"');
  });
});
