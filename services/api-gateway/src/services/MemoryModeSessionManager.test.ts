/**
 * Tests for MemoryModeSessionManager
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';
import { MemoryModeSessionManager } from './MemoryModeSessionManager.js';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import {
  MODE_ENDED_RETENTION_SECONDS,
  type MemoryModeSession,
} from '@tzurot/common-types/types/memory-modes';

/**
 * Create a mock Redis client with a chainable MULTI transaction double.
 */
function createMockRedis(): {
  redis: Redis;
  tx: {
    setex: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    exec: ReturnType<typeof vi.fn>;
  };
} {
  const tx = {
    setex: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    del: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([
      [null, 'OK'],
      [null, 'OK'],
    ]),
  };
  const redis = {
    setex: vi.fn().mockResolvedValue('OK'),
    set: vi.fn().mockResolvedValue('OK'),
    get: vi.fn().mockResolvedValue(null),
    del: vi.fn().mockResolvedValue(1),
    // SCAN returns [cursor, keys[]] - cursor '0' means done
    scan: vi.fn().mockResolvedValue(['0', []]),
    mget: vi.fn().mockResolvedValue([]),
    multi: vi.fn(() => tx),
  } as unknown as Redis;
  return { redis, tx };
}

describe('MemoryModeSessionManager', () => {
  let redis: Redis;
  let tx: ReturnType<typeof createMockRedis>['tx'];
  let manager: MemoryModeSessionManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00.000Z'));
    ({ redis, tx } = createMockRedis());
    manager = new MemoryModeSessionManager(redis, 'incognito');
  });

  describe('enable', () => {
    it('creates session and ended marker atomically in one MULTI for timed durations', async () => {
      const session = await manager.enable('user123', 'personality456', '1h');

      expect(redis.multi).toHaveBeenCalledTimes(1);
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.INCOGNITO}user123:personality456`,
        3600, // 1 hour in seconds
        expect.any(String)
      );
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.MODE_ENDED}user123:personality456:incognito`,
        3600 + MODE_ENDED_RETENTION_SECONDS,
        JSON.stringify({ endsAt: '2026-01-15T13:00:00.000Z' })
      );
      expect(tx.exec).toHaveBeenCalledTimes(1);
      expect(redis.setex).not.toHaveBeenCalled();

      expect(session).toEqual({
        userId: 'user123',
        personalityId: 'personality456',
        enabledAt: '2026-01-15T12:00:00.000Z',
        expiresAt: '2026-01-15T13:00:00.000Z',
        duration: '1h',
      });
    });

    it('creates session without TTL and clears ended marker in one MULTI for forever duration', async () => {
      const session = await manager.enable('user123', 'all', 'forever');

      expect(redis.multi).toHaveBeenCalledTimes(1);
      expect(tx.set).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.INCOGNITO}user123:all`,
        expect.any(String)
      );
      expect(tx.del).toHaveBeenCalledWith(`${REDIS_KEY_PREFIXES.MODE_ENDED}user123:all:incognito`);
      expect(tx.exec).toHaveBeenCalledTimes(1);
      expect(tx.setex).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      expect(redis.del).not.toHaveBeenCalled();

      expect(session.expiresAt).toBeNull();
      expect(session.duration).toBe('forever');
    });

    it('throws when MULTI exec returns null', async () => {
      tx.exec.mockResolvedValueOnce(null);

      await expect(manager.enable('user123', 'personality456', '1h')).rejects.toThrow(
        'Memory mode session write was not applied'
      );
    });

    it('throws the per-command error when MULTI exec reports a failure', async () => {
      const commandError = new Error('ERR write failed');
      tx.exec.mockResolvedValueOnce([
        [null, 'OK'],
        [commandError, null],
      ]);

      await expect(manager.enable('user123', 'personality456', '1h')).rejects.toBe(commandError);
    });

    it('calculates correct TTL for each duration', async () => {
      // 30 minutes
      await manager.enable('user1', 'p1', '30m');
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.INCOGNITO}user1:p1`,
        1800, // 30 * 60
        expect.any(String)
      );
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.MODE_ENDED}user1:p1:incognito`,
        1800 + MODE_ENDED_RETENTION_SECONDS,
        expect.any(String)
      );

      // 4 hours
      await manager.enable('user2', 'p2', '4h');
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.INCOGNITO}user2:p2`,
        14400, // 4 * 60 * 60
        expect.any(String)
      );
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.MODE_ENDED}user2:p2:incognito`,
        14400 + MODE_ENDED_RETENTION_SECONDS,
        expect.any(String)
      );
    });
  });

  describe('disable', () => {
    it('deletes session and returns true if existed', async () => {
      vi.mocked(redis.del).mockResolvedValue(1);

      const result = await manager.disable('user123', 'personality456');

      expect(redis.del).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.INCOGNITO}user123:personality456`
      );
      expect(redis.del).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.MODE_ENDED}user123:personality456:incognito`
      );
      expect(result).toBe(true);
    });

    it('returns false if session did not exist', async () => {
      vi.mocked(redis.del).mockResolvedValue(0);

      const result = await manager.disable('user123', 'nonexistent');

      expect(result).toBe(false);
    });
  });

  describe('getSession', () => {
    it('returns parsed session if exists and not expired', async () => {
      const storedSession: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'personality456',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T13:00:00.000Z', // 1 hour after current time (12:00)
        duration: '1h',
      };
      vi.mocked(redis.get).mockResolvedValue(JSON.stringify(storedSession));

      const session = await manager.getSession('user123', 'personality456');

      expect(session).toEqual(storedSession);
    });

    it('returns null if session does not exist', async () => {
      vi.mocked(redis.get).mockResolvedValue(null);

      const session = await manager.getSession('user123', 'nonexistent');

      expect(session).toBeNull();
    });

    it('reads an unparseable session as on and does not delete it', async () => {
      vi.mocked(redis.get).mockResolvedValue('invalid json{');

      const session = await manager.getSession('user123', 'corrupted');

      expect(session).toEqual({
        userId: 'user123',
        personalityId: 'corrupted',
        enabledAt: expect.any(String),
        expiresAt: null,
        duration: 'forever',
      });
      expect(redis.del).not.toHaveBeenCalled();
    });

    it('reads a session with the wrong schema as on and does not delete it', async () => {
      vi.mocked(redis.get).mockResolvedValue(JSON.stringify({ foo: 'bar' }));

      const session = await manager.getSession('user123', 'wrong-schema');

      expect(session).toMatchObject({
        userId: 'user123',
        personalityId: 'wrong-schema',
        expiresAt: null,
        duration: 'forever',
      });
      expect(redis.del).not.toHaveBeenCalled();
    });

    it('trusts Redis TTL for expiration - returns session if key exists', async () => {
      // Even if expiresAt is in the past, if Redis still has the key, return it
      // This trusts Redis TTL to handle actual expiration atomically
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'personality456',
        enabledAt: '2026-01-15T10:00:00.000Z',
        expiresAt: '2026-01-15T11:00:00.000Z', // In the past, but key still exists
        duration: '1h',
      };
      vi.mocked(redis.get).mockResolvedValue(JSON.stringify(session));

      const result = await manager.getSession('user123', 'personality456');

      // We trust Redis TTL - if the key exists, the session is valid
      expect(result).toEqual(session);
      expect(redis.del).not.toHaveBeenCalled();
    });
  });

  describe('isActive', () => {
    it('returns true if specific personality session exists', async () => {
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'personality456',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T13:00:00.000Z',
        duration: '1h',
      };

      vi.mocked(redis.get).mockImplementation(async (key: unknown) => {
        const keyStr = key as string;
        if (keyStr.endsWith(':personality456')) {
          return JSON.stringify(session);
        }
        return null;
      });

      const result = await manager.isActive('user123', 'personality456');

      expect(result).toBe(true);
    });

    it('returns true if global "all" session exists', async () => {
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'all',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: null,
        duration: 'forever',
      };

      vi.mocked(redis.get).mockImplementation(async (key: unknown) => {
        const keyStr = key as string;
        if (keyStr.endsWith(':all')) {
          return JSON.stringify(session);
        }
        return null;
      });

      // Check any personality - global should apply
      const result = await manager.isActive('user123', 'anyPersonality');

      expect(result).toBe(true);
    });

    it('returns false if no sessions exist', async () => {
      vi.mocked(redis.get).mockResolvedValue(null);

      const result = await manager.isActive('user123', 'personality456');

      expect(result).toBe(false);
    });
  });

  describe('getActiveSession', () => {
    it('returns specific session over global when both exist', async () => {
      const specificSession: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'personality456',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T13:00:00.000Z',
        duration: '1h',
      };

      const globalSession: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'all',
        enabledAt: '2026-01-15T10:00:00.000Z',
        expiresAt: null,
        duration: 'forever',
      };

      vi.mocked(redis.get).mockImplementation(async (key: unknown) => {
        const keyStr = key as string;
        if (keyStr.endsWith(':personality456')) {
          return JSON.stringify(specificSession);
        }
        if (keyStr.endsWith(':all')) {
          return JSON.stringify(globalSession);
        }
        return null;
      });

      const session = await manager.getActiveSession('user123', 'personality456');

      expect(session).toEqual(specificSession);
    });

    it('returns global session when specific does not exist', async () => {
      const globalSession: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'all',
        enabledAt: '2026-01-15T10:00:00.000Z',
        expiresAt: null,
        duration: 'forever',
      };

      vi.mocked(redis.get).mockImplementation(async (key: unknown) => {
        const keyStr = key as string;
        if (keyStr.endsWith(':all')) {
          return JSON.stringify(globalSession);
        }
        return null;
      });

      const session = await manager.getActiveSession('user123', 'anyPersonality');

      expect(session).toEqual(globalSession);
    });
  });

  describe('getStatus', () => {
    it('returns all active sessions for a user', async () => {
      const session1: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p1',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T12:00:00.000Z',
        duration: '1h',
      };

      const session2: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p2',
        enabledAt: '2026-01-15T11:30:00.000Z',
        expiresAt: '2026-01-15T15:30:00.000Z',
        duration: '4h',
      };

      // SCAN returns [cursor, keys[]] - cursor '0' means done
      vi.mocked(redis.scan).mockResolvedValue([
        '0',
        [`${REDIS_KEY_PREFIXES.INCOGNITO}user123:p1`, `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p2`],
      ]);

      vi.mocked(redis.mget).mockResolvedValue([JSON.stringify(session1), JSON.stringify(session2)]);

      const status = await manager.getStatus('user123');

      expect(status.active).toBe(true);
      expect(status.sessions).toHaveLength(2);
      expect(status.sessions).toContainEqual(session1);
      expect(status.sessions).toContainEqual(session2);
    });

    it('returns inactive status when no sessions exist', async () => {
      vi.mocked(redis.scan).mockResolvedValue(['0', []]);

      const status = await manager.getStatus('user123');

      expect(status.active).toBe(false);
      expect(status.sessions).toHaveLength(0);
    });

    it('lists an unparseable session as on and does not delete it', async () => {
      vi.mocked(redis.scan).mockResolvedValue([
        '0',
        [`${REDIS_KEY_PREFIXES.INCOGNITO}user123:p1`, `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p2`],
      ]);

      vi.mocked(redis.mget).mockResolvedValue([
        'invalid json',
        JSON.stringify({
          userId: 'user123',
          personalityId: 'p2',
          enabledAt: '2026-01-15T11:30:00.000Z',
          expiresAt: null,
          duration: 'forever',
        }),
      ]);

      const status = await manager.getStatus('user123');

      expect(status.active).toBe(true);
      expect(status.sessions.map(session => session.personalityId)).toEqual(['p1', 'p2']);
      expect(status.sessions[0]).toMatchObject({ expiresAt: null, duration: 'forever' });
      expect(redis.del).not.toHaveBeenCalled();
    });

    it('iterates through multiple SCAN batches', async () => {
      const session1: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p1',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T12:00:00.000Z',
        duration: '1h',
      };

      const session2: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p2',
        enabledAt: '2026-01-15T11:30:00.000Z',
        expiresAt: null,
        duration: 'forever',
      };

      // Simulate SCAN returning results across multiple iterations
      vi.mocked(redis.scan)
        .mockResolvedValueOnce(['42', [`${REDIS_KEY_PREFIXES.INCOGNITO}user123:p1`]])
        .mockResolvedValueOnce(['0', [`${REDIS_KEY_PREFIXES.INCOGNITO}user123:p2`]]);

      vi.mocked(redis.mget).mockResolvedValue([JSON.stringify(session1), JSON.stringify(session2)]);

      const status = await manager.getStatus('user123');

      expect(redis.scan).toHaveBeenCalledTimes(2);
      expect(status.active).toBe(true);
      expect(status.sessions).toHaveLength(2);
    });

    it('limits keys to MAX_SESSIONS_PER_USER to prevent memory issues', async () => {
      // Create 150 fake keys (exceeds the 100 limit)
      const manyKeys = Array.from(
        { length: 150 },
        (_, i) => `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p${i}`
      );
      vi.mocked(redis.scan).mockResolvedValue(['0', manyKeys]);

      // Create matching session data for first 100
      const sessions = Array.from({ length: 100 }, (_, i) =>
        JSON.stringify({
          userId: 'user123',
          personalityId: `p${i}`,
          enabledAt: '2026-01-15T11:00:00.000Z',
          expiresAt: null,
          duration: 'forever',
        })
      );
      vi.mocked(redis.mget).mockResolvedValue(sessions);

      const status = await manager.getStatus('user123');

      // Should only fetch first 100 keys
      expect(redis.mget).toHaveBeenCalledWith(manyKeys.slice(0, 100));
      expect(status.sessions).toHaveLength(100);
    });
  });

  describe('disableAll', () => {
    it('deletes all sessions for a user', async () => {
      vi.mocked(redis.scan).mockResolvedValue([
        '0',
        [
          `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p1`,
          `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p2`,
          `${REDIS_KEY_PREFIXES.INCOGNITO}user123:all`,
        ],
      ]);
      vi.mocked(redis.del).mockResolvedValue(3);

      const count = await manager.disableAll('user123');

      expect(redis.del).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p1`,
        `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p2`,
        `${REDIS_KEY_PREFIXES.INCOGNITO}user123:all`
      );
      expect(count).toBe(3);
    });

    it('returns 0 when no sessions exist', async () => {
      vi.mocked(redis.scan).mockResolvedValue(['0', []]);

      const count = await manager.disableAll('user123');

      expect(count).toBe(0);
      expect(redis.del).not.toHaveBeenCalled();
    });

    it('limits deletion to MAX_SESSIONS_PER_USER to prevent issues', async () => {
      // Create 150 fake keys (exceeds the 100 limit)
      const manyKeys = Array.from(
        { length: 150 },
        (_, i) => `${REDIS_KEY_PREFIXES.INCOGNITO}user123:p${i}`
      );
      vi.mocked(redis.scan).mockResolvedValue(['0', manyKeys]);
      vi.mocked(redis.del).mockResolvedValue(100);

      const count = await manager.disableAll('user123');

      // Should only delete first 100 keys
      expect(redis.del).toHaveBeenCalledWith(...manyKeys.slice(0, 100));
      expect(count).toBe(100);
    });
  });

  describe('getTimeRemaining', () => {
    it('returns human-readable time for hours remaining', () => {
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p1',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T14:30:00.000Z', // 2h 30m from now (12:00)
        duration: '4h',
      };

      const remaining = manager.getTimeRemaining(session);

      expect(remaining).toBe('2h 30m remaining');
    });

    it('returns just hours when no extra minutes', () => {
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p1',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T14:00:00.000Z', // Exactly 2h from now
        duration: '4h',
      };

      const remaining = manager.getTimeRemaining(session);

      expect(remaining).toBe('2h remaining');
    });

    it('returns minutes when less than an hour', () => {
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p1',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T12:45:00.000Z', // 45m from now
        duration: '1h',
      };

      const remaining = manager.getTimeRemaining(session);

      expect(remaining).toBe('45m remaining');
    });

    it('returns special message for forever duration', () => {
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p1',
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: null,
        duration: 'forever',
      };

      const remaining = manager.getTimeRemaining(session);

      expect(remaining).toBe('Until manually disabled');
    });

    it('returns Expired for past expiration', () => {
      const session: MemoryModeSession = {
        userId: 'user123',
        personalityId: 'p1',
        enabledAt: '2026-01-15T10:00:00.000Z',
        expiresAt: '2026-01-15T11:00:00.000Z', // Already expired (it's 12:00)
        duration: '1h',
      };

      const remaining = manager.getTimeRemaining(session);

      expect(remaining).toBe('Expired');
    });
  });

  describe('fresh mode prefix', () => {
    it('keys fresh sessions under the fresh: prefix', async () => {
      const freshManager = new MemoryModeSessionManager(redis, 'fresh');
      await freshManager.enable('user123', 'personality456', '1h');
      expect(redis.multi).toHaveBeenCalledTimes(1);
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.FRESH}user123:personality456`,
        3600,
        expect.any(String)
      );
      expect(tx.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.MODE_ENDED}user123:personality456:fresh`,
        3600 + MODE_ENDED_RETENTION_SECONDS,
        JSON.stringify({ endsAt: '2026-01-15T13:00:00.000Z' })
      );
      expect(tx.exec).toHaveBeenCalledTimes(1);
      expect(redis.setex).not.toHaveBeenCalled();
    });

    it('scans fresh keys for status (modes never see each other)', async () => {
      const freshManager = new MemoryModeSessionManager(redis, 'fresh');
      vi.mocked(redis.scan).mockResolvedValue(['0', []]);
      await freshManager.getStatus('user123');
      expect(redis.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        `${REDIS_KEY_PREFIXES.FRESH}user123:*`,
        'COUNT',
        100
      );
    });
  });
});
