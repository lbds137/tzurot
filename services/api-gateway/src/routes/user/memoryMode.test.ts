/**
 * Tests for the named-mode routes, plus the real chain from the PUT handler to
 * the arrival read. Only Redis (an in-process double) and Prisma are faked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

import { handleGetSessionModes, handleSetSessionMode } from './memoryMode.js';
import { handleGetFreshStatus } from './memoryFresh.js';
import type { MemoryModeDeps } from './memoryModeShared.js';
import { resolveTurnModeWithEnded } from '../../services/turnModeResolver.js';
import { MemoryModeSessionManager } from '../../services/MemoryModeSessionManager.js';
import {
  createMemoryModeRedisDouble,
  type MemoryModeRedisDouble,
} from '../../test/memoryModeRedisDouble.js';

const USER_ID = '278863839632818186';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';
const OTHER_PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440003';
const UNKNOWN_PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440099';

const mockPrisma = { personality: { findUnique: vi.fn() } };

function createMockReqRes(body: Record<string, unknown> = {}, query: Record<string, unknown> = {}) {
  const req = { body, query, params: {}, userId: USER_ID } as unknown as Request;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
  return { req, res };
}

function bodyOf(res: Response): unknown {
  return vi.mocked(res.json).mock.calls[0]?.[0];
}

function statusOf(res: Response): unknown {
  return vi.mocked(res.status).mock.calls[0]?.[0];
}

describe('named-mode routes', () => {
  let double: MemoryModeRedisDouble;
  let deps: MemoryModeDeps;

  /** Send a PUT through the real handler and return its response. */
  const put = async (body: Record<string, unknown>): Promise<Response> => {
    const { req, res } = createMockReqRes(body);
    await handleSetSessionMode(deps)(req, res, vi.fn());
    return res;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00.000Z'));
    double = createMemoryModeRedisDouble();
    deps = {
      redis: double.redis,
      prisma: mockPrisma as unknown as PrismaClient,
    } as unknown as MemoryModeDeps;
    mockPrisma.personality.findUnique.mockImplementation(({ where }: { where: { id: string } }) => {
      const names: Record<string, string> = {
        [PERSONALITY_ID]: 'Lunar Fox',
        [OTHER_PERSONALITY_ID]: 'Dune Owl',
      };
      const name = names[where.id];
      return Promise.resolve(name === undefined ? null : { id: where.id, name });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('PUT /memory/mode', () => {
    it('answers 503 without Redis', async () => {
      const { req, res } = createMockReqRes({
        personalityId: PERSONALITY_ID,
        mode: 'fresh',
        duration: '30m',
      });

      await handleSetSessionMode({ prisma: deps.prisma } as MemoryModeDeps)(req, res, vi.fn());

      expect(statusOf(res)).toBe(503);
    });

    it('rejects a timed mode without a duration with 400 and writes nothing', async () => {
      const res = await put({ personalityId: PERSONALITY_ID, mode: 'fresh' });

      expect(statusOf(res)).toBe(400);
      expect(double.peek(`${REDIS_KEY_PREFIXES.FRESH}${USER_ID}:${PERSONALITY_ID}`)).toBeNull();
    });

    it('accepts normal without a duration', async () => {
      const res = await put({ personalityId: PERSONALITY_ID, mode: 'normal' });

      expect(statusOf(res)).toBe(200);
    });

    it('answers 404 for an unknown character and writes nothing', async () => {
      const res = await put({
        personalityId: UNKNOWN_PERSONALITY_ID,
        mode: 'fresh',
        duration: '30m',
      });

      expect(statusOf(res)).toBe(404);
      expect(
        double.peek(`${REDIS_KEY_PREFIXES.FRESH}${USER_ID}:${UNKNOWN_PERSONALITY_ID}`)
      ).toBeNull();
    });

    it('returns the entry, previous mode and effective mode with the character name', async () => {
      const res = await put({ personalityId: PERSONALITY_ID, mode: 'fresh', duration: '30m' });

      expect(statusOf(res)).toBe(200);
      expect(bodyOf(res)).toEqual({
        personalityId: PERSONALITY_ID,
        personalityName: 'Lunar Fox',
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

    it('returns a null personality name for all', async () => {
      const res = await put({ personalityId: 'all', mode: 'offRecord', duration: 'forever' });

      expect(bodyOf(res)).toMatchObject({ personalityId: 'all', personalityName: null });
    });
  });

  describe('GET /memory/mode', () => {
    it('answers 503 without Redis', async () => {
      const { req, res } = createMockReqRes();

      await handleGetSessionModes({ prisma: deps.prisma } as MemoryModeDeps)(req, res, vi.fn());

      expect(statusOf(res)).toBe(503);
    });

    it('returns the character and all entries with the character effective mode', async () => {
      await put({ personalityId: 'all', mode: 'offRecord', duration: 'forever' });
      await put({ personalityId: OTHER_PERSONALITY_ID, mode: 'fresh', duration: '1h' });
      const { req, res } = createMockReqRes({}, { personalityId: PERSONALITY_ID });

      await handleGetSessionModes(deps)(req, res, vi.fn());

      await vi.waitFor(() => expect(res.json).toHaveBeenCalled());
      expect(bodyOf(res)).toEqual({
        sessions: [{ personalityId: 'all', mode: 'offRecord', expiresAt: null, nextMode: null }],
        effectiveMode: 'offRecord',
      });
    });

    it('returns every target and a null effective mode when no character is named', async () => {
      await put({ personalityId: PERSONALITY_ID, mode: 'fresh', duration: 'forever' });
      const { req, res } = createMockReqRes();

      await handleGetSessionModes(deps)(req, res, vi.fn());

      await vi.waitFor(() => expect(res.json).toHaveBeenCalled());
      expect(bodyOf(res)).toEqual({
        sessions: [
          { personalityId: PERSONALITY_ID, mode: 'fresh', expiresAt: null, nextMode: null },
        ],
        effectiveMode: null,
      });
    });

    it('answers 400 for an empty personalityId', async () => {
      const { req, res } = createMockReqRes({}, { personalityId: '' });

      await handleGetSessionModes(deps)(req, res, vi.fn());

      await vi.waitFor(() => expect(statusOf(res)).toBe(400));
    });

    it('answers 400 for a malformed personalityId', async () => {
      const { req, res } = createMockReqRes({}, { personalityId: 'not-a-uuid' });

      await handleGetSessionModes(deps)(req, res, vi.fn());

      await vi.waitFor(() => expect(statusOf(res)).toBe(400));
    });
  });

  describe('GET with a character past the scan bound', () => {
    it('reports the asked character and the effective mode the arrival read applies', async () => {
      for (let i = 0; i < 101; i += 1) {
        const other = `other-${i}`;
        double.seed(
          `${REDIS_KEY_PREFIXES.FRESH}${USER_ID}:${other}`,
          JSON.stringify({
            userId: USER_ID,
            personalityId: other,
            enabledAt: '2026-01-15T12:00:00.000Z',
            expiresAt: null,
            duration: 'forever',
          })
        );
      }
      // Written last, so the double's scan returns it after the first 100 keys
      await put({ personalityId: PERSONALITY_ID, mode: 'fresh', duration: '30m' });

      const { req, res } = createMockReqRes({}, { personalityId: PERSONALITY_ID });
      await handleGetSessionModes(deps)(req, res, vi.fn());

      await vi.waitFor(() => expect(res.json).toHaveBeenCalled());
      expect(bodyOf(res)).toEqual({
        sessions: [
          {
            personalityId: PERSONALITY_ID,
            mode: 'fresh',
            expiresAt: '2026-01-15T12:30:00.000Z',
            nextMode: 'normal',
          },
        ],
        effectiveMode: 'fresh',
      });
      await expect(
        resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID)
      ).resolves.toMatchObject({
        turnMode: {
          usesPast: false,
          leavesTrace: true,
        },
      });
    });

    it('answers one entry for all, with the global mode', async () => {
      await put({ personalityId: PERSONALITY_ID, mode: 'fresh', duration: 'forever' });
      await put({ personalityId: 'all', mode: 'offRecord', duration: 'forever' });

      const { req, res } = createMockReqRes({}, { personalityId: 'all' });
      await handleGetSessionModes(deps)(req, res, vi.fn());

      await vi.waitFor(() => expect(res.json).toHaveBeenCalled());
      expect(bodyOf(res)).toEqual({
        sessions: [{ personalityId: 'all', mode: 'offRecord', expiresAt: null, nextMode: null }],
        effectiveMode: 'offRecord',
      });
    });
  });

  describe('real chain: PUT then the arrival read', () => {
    const cases = [
      { mode: 'normal', duration: undefined, expected: { usesPast: true, leavesTrace: true } },
      { mode: 'fresh', duration: '4h', expected: { usesPast: false, leavesTrace: true } },
      { mode: 'offRecord', duration: 'forever', expected: { usesPast: true, leavesTrace: false } },
      { mode: 'incognito', duration: '1h', expected: { usesPast: false, leavesTrace: false } },
    ] as const;

    it.each(cases)(
      '$mode is what the arrival read answers',
      async ({ mode, duration, expected }) => {
        await put({ personalityId: PERSONALITY_ID, mode, duration });

        await expect(
          resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID)
        ).resolves.toMatchObject({ turnMode: expected });
      }
    );

    it('a stricter all session still applies after a looser character is set', async () => {
      await put({ personalityId: 'all', mode: 'incognito', duration: '1h' });
      await put({ personalityId: PERSONALITY_ID, mode: 'normal' });

      await expect(
        resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID)
      ).resolves.toMatchObject({
        turnMode: {
          usesPast: false,
          leavesTrace: false,
        },
      });
    });

    it('a looser all session still applies under a stricter character', async () => {
      await put({ personalityId: 'all', mode: 'offRecord', duration: 'forever' });
      await put({ personalityId: PERSONALITY_ID, mode: 'fresh', duration: '30m' });

      await expect(
        resolveTurnModeWithEnded(double.redis, USER_ID, PERSONALITY_ID)
      ).resolves.toMatchObject({
        turnMode: {
          usesPast: false,
          leavesTrace: false,
        },
      });
    });

    it('incognito written here is reported active by the old fresh and incognito status', async () => {
      await put({ personalityId: PERSONALITY_ID, mode: 'incognito', duration: '1h' });

      const { req, res } = createMockReqRes({}, {});
      await handleGetFreshStatus(deps)(req, res, vi.fn());
      await vi.waitFor(() => expect(res.json).toHaveBeenCalled());
      expect(bodyOf(res)).toMatchObject({ active: true });

      const incognitoStatus = await new MemoryModeSessionManager(
        double.redis,
        'incognito'
      ).getStatus(USER_ID);
      expect(incognitoStatus.active).toBe(true);
    });
  });
});
