/**
 * Tests for resolveTurnMode against the real MemoryModeSessionManager over an
 * in-memory Redis double.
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

import { MemoryModeSessionManager } from './MemoryModeSessionManager.js';
import { resolveTurnMode, TurnModeUnavailableError } from './turnModeResolver.js';

const USER_ID = '278863839632818186';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';

function createFakeRedis() {
  const store = new Map<string, string>();
  return {
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: vi.fn((key: string, value: string) => Promise.resolve(store.set(key, value))),
    setex: vi.fn((key: string, _ttl: number, value: string) =>
      Promise.resolve(store.set(key, value))
    ),
    del: vi.fn((key: string) => Promise.resolve(store.delete(key) ? 1 : 0)),
  };
}

describe('resolveTurnMode', () => {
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

  const resolve = () => resolveTurnMode(redis, USER_ID, PERSONALITY_ID);

  it('uses the past and leaves a trace with no session', async () => {
    await expect(resolve()).resolves.toEqual({
      usesPast: true,
      leavesTrace: true,
      knowsYou: true,
    });
  });

  it('stops using the past under a fresh session only', async () => {
    await enable('fresh');
    await expect(resolve()).resolves.toEqual({
      usesPast: false,
      leavesTrace: true,
      knowsYou: true,
    });
  });

  it('stops leaving a trace under an incognito session only', async () => {
    await enable('incognito');
    await expect(resolve()).resolves.toEqual({
      usesPast: true,
      leavesTrace: false,
      knowsYou: true,
    });
  });

  it('closes both under both sessions', async () => {
    await enable('fresh');
    await enable('incognito');
    await expect(resolve()).resolves.toEqual({
      usesPast: false,
      leavesTrace: false,
      knowsYou: true,
    });
  });

  it('honours a session enabled for all personalities', async () => {
    await enable('incognito', 'all');
    await expect(resolve()).resolves.toMatchObject({ usesPast: true, leavesTrace: false });
  });

  it('retries once after a failed read and returns the stored mode', async () => {
    await enable('fresh');
    fake.get.mockRejectedValueOnce(new Error('connection reset'));

    await expect(resolve()).resolves.toMatchObject({ usesPast: false, leavesTrace: true });

    // Each attempt reads four keys (two modes, specific and global)
    expect(fake.get).toHaveBeenCalledTimes(8);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('throws the typed error, with its cause, when both attempts fail', async () => {
    const failure = new Error('store down');
    fake.get.mockRejectedValue(failure);

    const error = await resolve().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(TurnModeUnavailableError);
    expect((error as Error).cause).toBe(failure);
    expect(fake.get).toHaveBeenCalledTimes(8);
  });

  it('logs only the ids and the error', async () => {
    const failure = new Error('store down');
    fake.get.mockRejectedValue(failure);

    await expect(resolve()).rejects.toThrow(TurnModeUnavailableError);

    const fields = { err: failure, discordUserId: USER_ID, personalityId: PERSONALITY_ID };
    expect(mockLogger.warn).toHaveBeenCalledWith(fields, expect.any(String));
    expect(mockLogger.error).toHaveBeenCalledWith(fields, expect.any(String));
  });
});
