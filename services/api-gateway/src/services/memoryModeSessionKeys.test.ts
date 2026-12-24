/**
 * Tests for the memory-mode session key helpers: key building, cursor-bounded
 * scanning, and the parse that counts an unreadable value as on.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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

import { buildSessionKey, parseSessionValue, scanSessionKeys } from './memoryModeSessionKeys.js';

const USER_ID = '278863839632818186';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';
const NOW = '2026-01-15T12:00:00.000Z';
const PREFIX = 'incognito:';

describe('buildSessionKey', () => {
  it('joins the prefix, user id, colon and target', () => {
    expect(buildSessionKey(PREFIX, USER_ID, PERSONALITY_ID)).toBe(
      `incognito:${USER_ID}:${PERSONALITY_ID}`
    );
  });

  it('uses the literal target for a global session', () => {
    expect(buildSessionKey('fresh:', USER_ID, 'all')).toBe(`fresh:${USER_ID}:all`);
  });
});

describe('scanSessionKeys', () => {
  it('follows the cursor across pages, including an empty middle page', async () => {
    const scan = vi
      .fn()
      .mockResolvedValueOnce(['5', ['incognito:a:x', 'incognito:a:y']])
      .mockResolvedValueOnce(['9', []])
      .mockResolvedValueOnce(['0', ['incognito:b:z']]);
    const redis = { scan } as unknown as Redis;

    const keys = await scanSessionKeys(redis, 'incognito:*');

    expect(keys).toEqual(['incognito:a:x', 'incognito:a:y', 'incognito:b:z']);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(scan).toHaveBeenNthCalledWith(1, '0', 'MATCH', 'incognito:*', 'COUNT', 100);
    expect(scan).toHaveBeenNthCalledWith(2, '5', 'MATCH', 'incognito:*', 'COUNT', 100);
    expect(scan).toHaveBeenNthCalledWith(3, '9', 'MATCH', 'incognito:*', 'COUNT', 100);
  });

  it('returns an empty list when the first page reports cursor 0 with no keys', async () => {
    const scan = vi.fn().mockResolvedValueOnce(['0', []]);
    const redis = { scan } as unknown as Redis;

    expect(await scanSessionKeys(redis, 'fresh:*')).toEqual([]);
    expect(scan).toHaveBeenCalledWith('0', 'MATCH', 'fresh:*', 'COUNT', 100);
  });
});

describe('parseSessionValue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns a valid stored value unchanged', () => {
    const session = {
      userId: USER_ID,
      personalityId: PERSONALITY_ID,
      enabledAt: NOW,
      expiresAt: '2026-01-15T13:00:00.000Z',
      duration: '1h' as const,
    };

    const result = parseSessionValue(
      'incognito:key',
      JSON.stringify(session),
      USER_ID,
      PERSONALITY_ID
    );

    expect(result).toEqual(session);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['text that is not JSON', 'not-json{'],
    ['JSON of the wrong shape', JSON.stringify({ unexpected: true })],
    [
      'JSON with an unknown duration',
      JSON.stringify({
        userId: USER_ID,
        personalityId: PERSONALITY_ID,
        enabledAt: NOW,
        expiresAt: null,
        duration: '2w',
      }),
    ],
  ])('treats %s as an open-ended session and logs one warning', (_label, value) => {
    const key = `incognito:${USER_ID}:${PERSONALITY_ID}`;

    const result = parseSessionValue(key, value, USER_ID, PERSONALITY_ID);

    expect(result).toEqual({
      userId: USER_ID,
      personalityId: PERSONALITY_ID,
      enabledAt: NOW,
      expiresAt: null,
      duration: 'forever',
    });
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    const [fields] = mockLogger.warn.mock.calls[0] as [{ key: string; err: unknown }];
    expect(fields.key).toBe(key);
    expect(fields.err).toBeInstanceOf(Error);
  });
});
