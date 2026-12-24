/**
 * Tests for the named-mode store over the stateful Redis double: the one-MGET
 * read, the one-MULTI write, entry expiry rules, and unreadable values.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Redis } from 'ioredis';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import { MemoryModeSessionSchema, sessionModeFor } from '@tzurot/common-types/types/memory-modes';
import { resolveTurnMode } from './turnModeResolver.js';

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
  listSessionModes,
  readSessionModes,
  readSwitches,
  setSessionMode,
  effectiveSwitches,
} from './sessionModeStore.js';
import {
  createMemoryModeRedisDouble,
  type MemoryModeRedisDouble,
} from '../test/memoryModeRedisDouble.js';

const USER_ID = '278863839632818186';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';
const NOW = '2026-01-15T12:00:00.000Z';

/**
 * Wrap the double's MULTI so each queued SET or DEL is recorded in the order the
 * store queued it; the double itself keeps no command log.
 */
function recordQueuedOrder(redis: Redis): string[] {
  const order: string[] = [];
  const realMulti = redis.multi.bind(redis);
  vi.spyOn(redis, 'multi').mockImplementation((() => {
    const tx = realMulti();
    const set = tx.set as (...args: unknown[]) => unknown;
    const del = tx.del as (...args: unknown[]) => unknown;
    return {
      set: (...args: unknown[]) => {
        order.push('SET');
        set.apply(tx, args);
        return tx;
      },
      del: (...args: unknown[]) => {
        order.push('DEL');
        del.apply(tx, args);
        return tx;
      },
      exec: () => tx.exec(),
    };
  }) as never);
  return order;
}

const freshKey = (personalityId: string) =>
  `${REDIS_KEY_PREFIXES.FRESH}${USER_ID}:${personalityId}`;
const incognitoKey = (personalityId: string) =>
  `${REDIS_KEY_PREFIXES.INCOGNITO}${USER_ID}:${personalityId}`;

describe('memory mode store', () => {
  let double: MemoryModeRedisDouble;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    double = createMemoryModeRedisDouble();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('readSwitches', () => {
    it('reads the character and all keys in one MGET and no separate GETs', async () => {
      await readSwitches(double.redis, USER_ID, PERSONALITY_ID);

      expect(double.calls.mget).toBe(1);
      expect(double.calls.get).toBe(0);
    });

    it('reads only the two all keys when the character is all', async () => {
      await setSessionMode(double.redis, USER_ID, 'all', 'fresh', 'forever');

      const reads = await readSwitches(double.redis, USER_ID, 'all');

      expect(reads.character).toEqual(reads.all);
      expect(reads.all.fresh).not.toBeNull();
      expect(double.calls.mget).toBeGreaterThan(0);
    });

    it('treats a switch on when the character or the all session is present', async () => {
      await setSessionMode(double.redis, USER_ID, 'all', 'incognito', '1h');

      const reads = await readSwitches(double.redis, USER_ID, PERSONALITY_ID);

      expect(effectiveSwitches(reads)).toEqual({ fresh: true, incognito: true });
    });
  });

  describe('setSessionMode', () => {
    it('sets only the fresh key for fresh and deletes the incognito key', async () => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');

      expect(double.peek(freshKey(PERSONALITY_ID))).not.toBeNull();
      expect(double.peek(incognitoKey(PERSONALITY_ID))).toBeNull();
    });

    it('sets only the incognito key for offRecord', async () => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'offRecord', 'forever');

      expect(double.peek(freshKey(PERSONALITY_ID))).toBeNull();
      expect(double.peek(incognitoKey(PERSONALITY_ID))).not.toBeNull();
    });

    it('sets both keys for incognito, with the same value and end time', async () => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '4h');

      expect(double.peek(freshKey(PERSONALITY_ID))).toBe(double.peek(incognitoKey(PERSONALITY_ID)));
      expect(double.peek(freshKey(PERSONALITY_ID))).not.toBeNull();
    });

    it('clears both keys for normal and reports the mode it replaced', async () => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '1h');

      const result = await setSessionMode(
        double.redis,
        USER_ID,
        PERSONALITY_ID,
        'normal',
        undefined
      );

      expect(double.peek(freshKey(PERSONALITY_ID))).toBeNull();
      expect(double.peek(incognitoKey(PERSONALITY_ID))).toBeNull();
      expect(result).toEqual({
        previousMode: 'incognito',
        entry: { personalityId: PERSONALITY_ID, mode: 'normal', expiresAt: null, nextMode: null },
        effectiveMode: 'normal',
      });
    });

    it('returns the end time and the mode left after it for a timed session', async () => {
      const result = await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');

      expect(result).toEqual({
        previousMode: 'normal',
        entry: {
          personalityId: PERSONALITY_ID,
          mode: 'fresh',
          expiresAt: '2026-01-15T12:30:00.000Z',
          nextMode: 'normal',
        },
        effectiveMode: 'fresh',
      });
    });

    it('ends a timed session at its absolute end time', async () => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');

      vi.setSystemTime(new Date('2026-01-15T12:30:01.000Z'));

      const reads = await readSwitches(double.redis, USER_ID, PERSONALITY_ID);
      expect(effectiveSwitches(reads)).toEqual({ fresh: false, incognito: false });
    });

    it('reports the effective mode including a global all session', async () => {
      await setSessionMode(double.redis, USER_ID, 'all', 'incognito', 'forever');

      const result = await setSessionMode(
        double.redis,
        USER_ID,
        PERSONALITY_ID,
        'fresh',
        'forever'
      );

      expect(result.effectiveMode).toBe('incognito');
    });

    it.each([
      { from: 'offRecord' as const, to: 'fresh' as const },
      { from: 'fresh' as const, to: 'offRecord' as const },
    ])('queues the SET before the DEL going $from to $to', async ({ from, to }) => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, from, 'forever');
      const order = recordQueuedOrder(double.redis);

      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, to, 'forever');

      expect(order).toEqual(['SET', 'DEL']);
    });

    it('deletes both keys and queues no SET for normal with a duration', async () => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '1h');
      const order = recordQueuedOrder(double.redis);

      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'normal', '1h');

      expect(double.peek(freshKey(PERSONALITY_ID))).toBeNull();
      expect(double.peek(incognitoKey(PERSONALITY_ID))).toBeNull();
      expect(order).toEqual(['DEL', 'DEL']);
    });

    it('throws when exec() resolves with a per-command error', async () => {
      double.failNextExec('error');

      await expect(
        setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '1h')
      ).rejects.toThrow('injected per-command failure');
    });

    it('throws when exec() resolves null', async () => {
      double.failNextExec('null');

      await expect(
        setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', '1h')
      ).rejects.toThrow('not applied');
    });
  });

  describe('stored value compatibility', () => {
    it.each([
      ['a timed session', '1h' as const],
      ['a forever session', 'forever' as const],
    ])('writes %s that parses under the unchanged MemoryModeSessionSchema', async (_, duration) => {
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'incognito', duration);

      for (const key of [freshKey(PERSONALITY_ID), incognitoKey(PERSONALITY_ID)]) {
        const stored = double.peek(key);
        expect(stored).not.toBeNull();
        expect(MemoryModeSessionSchema.parse(JSON.parse(stored ?? 'null'))).toMatchObject({
          userId: USER_ID,
          personalityId: PERSONALITY_ID,
          duration,
        });
      }
    });
  });

  describe('listSessionModes entries', () => {
    it('ends at the fresh end and falls back to offRecord for a 30m fresh with a forever incognito', async () => {
      await new MemoryModeSessionManager(double.redis, 'fresh').enable(
        USER_ID,
        PERSONALITY_ID,
        '30m'
      );
      await new MemoryModeSessionManager(double.redis, 'incognito').enable(
        USER_ID,
        PERSONALITY_ID,
        'forever'
      );

      await expect(listSessionModes(double.redis, USER_ID)).resolves.toEqual([
        {
          personalityId: PERSONALITY_ID,
          mode: 'incognito',
          expiresAt: '2026-01-15T12:30:00.000Z',
          nextMode: 'offRecord',
        },
      ]);
    });

    it('ends at the incognito end and falls back to fresh for a forever fresh with a 30m incognito', async () => {
      await new MemoryModeSessionManager(double.redis, 'fresh').enable(
        USER_ID,
        PERSONALITY_ID,
        'forever'
      );
      await new MemoryModeSessionManager(double.redis, 'incognito').enable(
        USER_ID,
        PERSONALITY_ID,
        '30m'
      );

      await expect(listSessionModes(double.redis, USER_ID)).resolves.toEqual([
        {
          personalityId: PERSONALITY_ID,
          mode: 'incognito',
          expiresAt: '2026-01-15T12:30:00.000Z',
          nextMode: 'fresh',
        },
      ]);
    });
  });

  describe('listSessionModes with two timed ends', () => {
    it.each([
      {
        label: 'fresh ends first',
        freshDuration: '30m' as const,
        incognitoDuration: '1h' as const,
        nextMode: 'offRecord',
      },
      {
        label: 'incognito ends first',
        freshDuration: '1h' as const,
        incognitoDuration: '30m' as const,
        nextMode: 'fresh',
      },
    ])(
      'ends at the earliest end when $label',
      async ({ freshDuration, incognitoDuration, nextMode }) => {
        await new MemoryModeSessionManager(double.redis, 'fresh').enable(
          USER_ID,
          PERSONALITY_ID,
          freshDuration
        );
        await new MemoryModeSessionManager(double.redis, 'incognito').enable(
          USER_ID,
          PERSONALITY_ID,
          incognitoDuration
        );

        await expect(listSessionModes(double.redis, USER_ID)).resolves.toEqual([
          {
            personalityId: PERSONALITY_ID,
            mode: 'incognito',
            expiresAt: '2026-01-15T12:30:00.000Z',
            nextMode,
          },
        ]);
      }
    );
  });

  describe('readSessionModes', () => {
    /** A stored value as the writer produces it: ids, times and a duration only. */
    const storedSession = (personalityId: string): string =>
      JSON.stringify({
        userId: USER_ID,
        personalityId,
        enabledAt: NOW,
        expiresAt: null,
        duration: 'forever',
      });

    it('finds the asked character past the scan bound and reports it correctly', async () => {
      for (let i = 0; i < 101; i += 1) {
        const other = `other-${i}`;
        double.seed(freshKey(other), storedSession(other));
      }
      // Inserted last, so the double's scan returns it after the first 100 keys
      double.seed(freshKey(PERSONALITY_ID), storedSession(PERSONALITY_ID));

      const result = await readSessionModes(double.redis, USER_ID, PERSONALITY_ID);

      expect(result).toEqual({
        sessions: [
          { personalityId: PERSONALITY_ID, mode: 'fresh', expiresAt: null, nextMode: null },
        ],
        effectiveMode: 'fresh',
      });
      // Positive control: the bounded listing does drop the asked character here
      const listed = await listSessionModes(double.redis, USER_ID);
      expect(listed.map(entry => entry.personalityId)).not.toContain(PERSONALITY_ID);
    });

    it('returns only the global entry when the asked character is all', async () => {
      await setSessionMode(double.redis, USER_ID, 'all', 'offRecord', 'forever');
      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'fresh', '30m');

      const result = await readSessionModes(double.redis, USER_ID, 'all');

      expect(result.sessions.map(entry => entry.personalityId)).toEqual(['all']);
      expect(result.sessions[0]?.mode).toBe('offRecord');
      expect(result.effectiveMode).toBe('offRecord');
    });

    it.each(['normal', 'fresh', 'offRecord', 'incognito'] as const)(
      'agrees with the arrival read for %s',
      async mode => {
        if (mode !== 'normal') {
          await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, mode, '1h');
        }

        const result = await readSessionModes(double.redis, USER_ID, PERSONALITY_ID);
        const turn = await resolveTurnMode(double.redis, USER_ID, PERSONALITY_ID);

        expect(result.effectiveMode).toBe(mode);
        expect(sessionModeFor({ fresh: !turn.usesPast, incognito: !turn.leavesTrace })).toBe(mode);
        expect(result.sessions.length).toBe(mode === 'normal' ? 0 : 1);
      }
    );
  });

  describe('unreadable values', () => {
    it('lists an unreadable value as on, deletes nothing, and clears on normal', async () => {
      double.seed(freshKey(PERSONALITY_ID), 'not json');
      double.seed(incognitoKey('all'), '{"truncated"');

      await expect(listSessionModes(double.redis, USER_ID)).resolves.toEqual([
        {
          personalityId: PERSONALITY_ID,
          mode: 'fresh',
          expiresAt: null,
          nextMode: null,
        },
        {
          personalityId: 'all',
          mode: 'offRecord',
          expiresAt: null,
          nextMode: null,
        },
      ]);
      expect(double.peek(freshKey(PERSONALITY_ID))).toBe('not json');
      expect(double.peek(incognitoKey('all'))).toBe('{"truncated"');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ key: freshKey(PERSONALITY_ID) }),
        expect.any(String)
      );

      await setSessionMode(double.redis, USER_ID, PERSONALITY_ID, 'normal', undefined);

      expect(double.peek(freshKey(PERSONALITY_ID))).toBeNull();
      expect(double.peek(incognitoKey('all'))).toBe('{"truncated"');
    });
  });
});
