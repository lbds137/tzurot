/**
 * Tests for POST /api/internal/mode-ended/ack
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { handleAckModeEndedNotices } from './modeEndedAck.js';
import { buildModeEndedKey, serializeModeEndedValue } from '../../services/modeEndedStore.js';
import {
  createMemoryModeRedisDouble,
  type MemoryModeRedisDouble,
} from '../../test/memoryModeRedisDouble.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

const USER_ID = '278863839632818186';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';
const ENDS_AT = '2026-12-27T15:00:00.000Z';

function buildApp(redis: Redis | undefined): express.Express {
  const app = express();
  app.use(express.json());
  app.post(
    '/internal/mode-ended/ack',
    handleAckModeEndedNotices({
      prisma: {} as unknown as PrismaClient,
      ...stubRouteResolvers(),
      redis,
    })
  );
  return app;
}

describe('POST /api/internal/mode-ended/ack', () => {
  let double: MemoryModeRedisDouble;

  beforeEach(() => {
    vi.clearAllMocks();
    double = createMemoryModeRedisDouble();
  });

  it('compare-and-deletes matching markers and returns deleted count', async () => {
    const key = buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh');
    double.seed(key, serializeModeEndedValue(ENDS_AT));

    const res = await request(buildApp(double.redis))
      .post('/internal/mode-ended/ack')
      .send({
        discordId: USER_ID,
        markers: [{ target: PERSONALITY_ID, switchName: 'fresh', endsAt: ENDS_AT }],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: 1 });
    expect(double.peek(key)).toBeNull();
  });

  it('leaves a newer marker untouched when ack carries an older endsAt', async () => {
    const key = buildModeEndedKey(USER_ID, PERSONALITY_ID, 'fresh');
    const newer = '2026-12-27T16:00:00.000Z';
    double.seed(key, serializeModeEndedValue(newer));

    const res = await request(buildApp(double.redis))
      .post('/internal/mode-ended/ack')
      .send({
        discordId: USER_ID,
        markers: [{ target: PERSONALITY_ID, switchName: 'fresh', endsAt: ENDS_AT }],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: 0 });
    expect(double.peek(key)).toBe(serializeModeEndedValue(newer));
  });

  it('returns 400 on invalid request body', async () => {
    const res = await request(buildApp(double.redis))
      .post('/internal/mode-ended/ack')
      .send({ discordId: 'bad', markers: [] });

    expect(res.status).toBe(400);
  });

  it('returns 503 when Redis is unavailable', async () => {
    const res = await request(buildApp(undefined))
      .post('/internal/mode-ended/ack')
      .send({
        discordId: USER_ID,
        markers: [{ target: PERSONALITY_ID, switchName: 'fresh', endsAt: ENDS_AT }],
      });

    expect(res.status).toBe(503);
  });
});
