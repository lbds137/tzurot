/**
 * Tests for timed privacy-mode ended markers over the stateful Redis double.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import { MODE_ENDED_RETENTION_MS } from '@tzurot/common-types/types/memory-modes';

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
import {
  ackModeEndedMarkers,
  buildModeEndedKey,
  clearAllModeEndedMarkers,
  parseModeEndedValue,
  serializeModeEndedValue,
} from './modeEndedStore.js';
import { setSessionMode } from './sessionModeStore.js';
import { resolveTurnModeWithEnded } from './turnModeResolver.js';
import {
  createMemoryModeRedisDouble,
  type MemoryModeRedisDouble,
} from '../test/memoryModeRedisDouble.js';

const USER_ID = '278863839632818186';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';
const START = '2026-12-27T12:00:00.000Z';

describe('modeEndedStore', () => {
  let double: MemoryModeRedisDouble;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(START));
    double = createMemoryModeRedisDouble();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes markers on timed setSessionMode and returns no endedMode while active', async () => {
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '30m');

    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh'))).toBe(
      serializeModeEndedValue('2026-12-27T12:30:00.000Z')
    );
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'incognito'))).toBe(
      serializeModeEndedValue('2026-12-27T12:30:00.000Z')
    );

    const resolved = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
    expect(resolved.turnMode).toEqual({ usesPast: false, leavesTrace: false, knowsYou: true });
    expect(resolved.endedMode).toBeUndefined();
  });

  it.each([
    ['fresh', 'normal'],
    ['offRecord', 'normal'],
    ['incognito', 'normal'],
  ] as const)(
    'emits %s -> %s once after expiry and clears marker on ack',
    async (mode, remainingMode) => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, mode, '30m');

      vi.setSystemTime(new Date('2026-12-27T12:30:01.000Z'));
      const first = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);

      expect(first.endedMode).toMatchObject({
        endedMode: mode,
        remainingMode,
        scope: 'character',
        endedAt: '2026-12-27T12:30:00.000Z',
      });
      expect(first.endedMode?.ackMarkers.length).toBeGreaterThanOrEqual(1);

      const deleted = await ackModeEndedMarkers(
        double.redis,
        USER_ID,
        first.endedMode?.ackMarkers ?? []
      );
      expect(deleted).toBe(first.endedMode?.ackMarkers.length);

      const afterAck = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
      expect(afterAck.endedMode).toBeUndefined();
    }
  );

  it('emits two separate ends when fresh and incognito expire at different times', async () => {
    await new MemoryModeSessionManager(double.redis, 'fresh').enable(
      USER_ID,
      PERSONALITY_ID,
      '30m'
    );
    await new MemoryModeSessionManager(double.redis, 'incognito').enable(
      USER_ID,
      PERSONALITY_ID,
      '1h'
    );

    vi.setSystemTime(new Date('2026-12-27T12:30:01.000Z'));
    const first = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
    expect(first.endedMode).toEqual({
      endedMode: 'incognito',
      remainingMode: 'offRecord',
      scope: 'character',
      endedAt: '2026-12-27T12:30:00.000Z',
      ackMarkers: [
        { target: PERSONALITY_ID, switchName: 'fresh', endsAt: '2026-12-27T12:30:00.000Z' },
      ],
    });
    await ackModeEndedMarkers(double.redis, USER_ID, first.endedMode?.ackMarkers ?? []);

    vi.setSystemTime(new Date('2026-12-27T13:00:01.000Z'));
    const second = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
    expect(second.endedMode).toEqual({
      endedMode: 'offRecord',
      remainingMode: 'normal',
      scope: 'character',
      endedAt: '2026-12-27T13:00:00.000Z',
      ackMarkers: [
        { target: PERSONALITY_ID, switchName: 'incognito', endsAt: '2026-12-27T13:00:00.000Z' },
      ],
    });
  });

  it('emits incognito -> fresh when incognito expires before fresh', async () => {
    await new MemoryModeSessionManager(double.redis, 'fresh').enable(USER_ID, PERSONALITY_ID, '1h');
    await new MemoryModeSessionManager(double.redis, 'incognito').enable(
      USER_ID,
      PERSONALITY_ID,
      '30m'
    );

    vi.setSystemTime(new Date('2026-12-27T12:30:01.000Z'));
    const first = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
    expect(first.endedMode).toEqual({
      endedMode: 'incognito',
      remainingMode: 'fresh',
      scope: 'character',
      endedAt: '2026-12-27T12:30:00.000Z',
      ackMarkers: [
        { target: PERSONALITY_ID, switchName: 'incognito', endsAt: '2026-12-27T12:30:00.000Z' },
      ],
    });
  });

  it('combines both expired ends into one incognito -> normal notice when no reply occurred between them', async () => {
    await new MemoryModeSessionManager(double.redis, 'fresh').enable(
      USER_ID,
      PERSONALITY_ID,
      '30m'
    );
    await new MemoryModeSessionManager(double.redis, 'incognito').enable(
      USER_ID,
      PERSONALITY_ID,
      '1h'
    );

    vi.setSystemTime(new Date('2026-12-27T13:00:01.000Z'));
    const resolved = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
    expect(resolved.endedMode).toMatchObject({
      endedMode: 'incognito',
      remainingMode: 'normal',
      scope: 'character',
      endedAt: '2026-12-27T13:00:00.000Z',
    });
    expect(resolved.endedMode?.ackMarkers).toHaveLength(2);
  });

  it('handles character + all overlap: suppresses while all keeps switch on and reports scope all when all expires', async () => {
    await setSessionMode(double.redis, USER_ID, 'all', 'fresh', '1h');
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');

    vi.setSystemTime(new Date('2026-12-27T12:30:01.000Z'));
    const suppressed = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
    expect(suppressed.endedMode).toBeUndefined();

    vi.setSystemTime(new Date('2026-12-27T13:00:01.000Z'));
    const resolved = await resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID);
    expect(resolved.endedMode).toMatchObject({
      endedMode: 'fresh',
      remainingMode: 'normal',
      scope: 'all',
      endedAt: '2026-12-27T13:00:00.000Z',
    });
    expect(resolved.endedMode?.ackMarkers).toHaveLength(2);
  });

  it('uses compare-and-delete so an older ack never deletes a newer marker', async () => {
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');
    const oldMarker = {
      target: PERSONALITY_ID,
      switchName: 'fresh' as const,
      endsAt: '2026-12-27T12:30:00.000Z',
    };

    vi.setSystemTime(new Date('2026-12-27T12:40:00.000Z'));
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '1h');

    const deleted = await ackModeEndedMarkers(double.redis, USER_ID, [oldMarker]);
    expect(deleted).toBe(0);
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh'))).toBe(
      serializeModeEndedValue('2026-12-27T13:40:00.000Z')
    );
  });

  it('clears markers on manual normal, forever replacement, and disable', async () => {
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '30m');
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'normal', undefined);
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh'))).toBeNull();
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'incognito'))).toBeNull();

    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', 'forever');
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh'))).toBeNull();

    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'offRecord', '30m');
    await new MemoryModeSessionManager(double.redis, 'incognito').disable(USER_ID, PERSONALITY_ID);
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'incognito'))).toBeNull();
  });

  it('expires ended markers 24h after the session end', async () => {
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');
    const endMs = Date.parse('2026-12-27T12:30:00.000Z');
    vi.setSystemTime(new Date(endMs + MODE_ENDED_RETENTION_MS - 1000));
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh'))).not.toBeNull();

    vi.setSystemTime(new Date(endMs + MODE_ENDED_RETENTION_MS + 1000));
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh'))).toBeNull();
  });

  it('logs and ignores corrupt ended-marker values', () => {
    const key = `${REDIS_KEY_PREFIXES.MODE_ENDED}${USER_ID}:${PERSONALITY_ID}:fresh`;
    expect(parseModeEndedValue(key, 'not-json')).toBeNull();
    expect(parseModeEndedValue(key, JSON.stringify({ endsAt: 'invalid' }))).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledTimes(2);
  });

  it('clears all markers for a user with clearAllModeEndedMarkers', async () => {
    await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '30m');
    await setSessionMode(double.redis, USER_ID, 'all', 'fresh', '1h');

    const cleared = await clearAllModeEndedMarkers(double.redis, USER_ID);
    expect(cleared).toBe(3);
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh'))).toBeNull();
    expect(double.peek(buildModeEndedKey(USER_ID, PERSONALITY_ID, 'incognito'))).toBeNull();
    expect(double.peek(buildModeEndedKey(USER_ID, 'all', 'fresh'))).toBeNull();
  });
});
