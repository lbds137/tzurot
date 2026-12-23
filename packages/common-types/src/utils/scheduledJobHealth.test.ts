import { describe, it, expect, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { ownerAlertJobDataSchema } from '../types/jobs.js';
import { JobType } from '../constants/queue.js';
import {
  buildJobFailingAlert,
  buildJobOverdueAlert,
  isJobOverdue,
  overdueAfterMs,
  readJobHealth,
  recordJobFailure,
  recordJobSuccess,
  scheduledJobAlertKey,
  type ScheduledJobAlert,
} from './scheduledJobHealth.js';

const NOW = new Date('2030-06-15T12:34:56.000Z');
const HOUR = 60 * 60 * 1000;

function createFakeRedis() {
  const hashes = new Map<string, Record<string, string>>();
  const hashAt = (key: string): Record<string, string> => {
    const hash = hashes.get(key) ?? {};
    hashes.set(key, hash);
    return hash;
  };
  const redis = {
    hset: vi.fn((key: string, values: Record<string, string>) => {
      Object.assign(hashAt(key), values);
      return Promise.resolve(Object.keys(values).length);
    }),
    hsetnx: vi.fn((key: string, field: string, value: string) => {
      const hash = hashAt(key);
      if (field in hash) {
        return Promise.resolve(0);
      }
      hash[field] = value;
      return Promise.resolve(1);
    }),
    hincrby: vi.fn((key: string, field: string, by: number) => {
      const hash = hashAt(key);
      const next = Number(hash[field] ?? 0) + by;
      hash[field] = String(next);
      return Promise.resolve(next);
    }),
    hgetall: vi.fn((key: string) => Promise.resolve({ ...hashAt(key) })),
  };
  return { redis: redis as unknown as Redis, hashes };
}

/** What the owner-alert queue schema would reject, the publisher silently drops. */
function parses(alert: ScheduledJobAlert): boolean {
  return ownerAlertJobDataSchema.safeParse({
    requestId: 'r',
    jobType: JobType.OwnerAlert,
    responseDestination: { type: 'api' },
    ...alert,
  }).success;
}

describe('job health records', () => {
  it('counts a failure streak and resets it on success', async () => {
    const { redis, hashes } = createFakeRedis();

    expect(await recordJobFailure(redis, 'a-job')).toBe(1);
    expect(await recordJobFailure(redis, 'a-job')).toBe(2);
    await recordJobSuccess(redis, 'a-job', NOW);
    expect(hashes.get('scheduled-job:health:a-job')).toEqual({
      failStreak: '0',
      lastSuccessAt: String(NOW.getTime()),
    });
    expect(await recordJobFailure(redis, 'a-job')).toBe(1);
  });

  it('stamps firstSeenAt once and reports no success until one is recorded', async () => {
    const { redis } = createFakeRedis();
    const later = new Date(NOW.getTime() + HOUR);

    expect(await readJobHealth(redis, 'a-job', NOW)).toEqual({
      firstSeenAt: NOW,
      lastSuccessAt: null,
      failStreak: 0,
    });
    await recordJobSuccess(redis, 'a-job', later);
    expect(await readJobHealth(redis, 'a-job', later)).toEqual({
      firstSeenAt: NOW,
      lastSuccessAt: later,
      failStreak: 0,
    });
  });
});

describe('overdue rule', () => {
  it('allows two intervals, with a one-hour floor', () => {
    expect(overdueAfterMs(10 * 60 * 1000)).toBe(HOUR);
    expect(overdueAfterMs(24 * HOUR)).toBe(48 * HOUR);
  });

  it('measures from the last success, else from first sight', () => {
    const health = { firstSeenAt: NOW, lastSuccessAt: null, failStreak: 0 };
    const at = (ms: number): Date => new Date(NOW.getTime() + ms);

    expect(isJobOverdue(health, HOUR, at(2 * HOUR))).toBe(false);
    expect(isJobOverdue(health, HOUR, at(2 * HOUR + 1))).toBe(true);
    expect(isJobOverdue({ ...health, lastSuccessAt: at(HOUR) }, HOUR, at(2 * HOUR + 1))).toBe(
      false
    );
  });
});

describe('alert text', () => {
  it('names the job, the streak and the error name', () => {
    const alert = buildJobFailingAlert('a-job', 3, 'TypeError');

    expect(alert.alertKey).toBe('scheduled-job:a-job');
    expect(alert.alertKey).toBe(scheduledJobAlertKey('a-job'));
    expect(alert.description).toContain('a-job has failed 3 times in a row');
    expect(alert.fields).toContainEqual({ name: 'Error', value: 'TypeError' });
    expect(parses(alert)).toBe(true);
    expect(parses(buildJobFailingAlert('a-job', 2, ''))).toBe(true);
  });

  it('says when the job last succeeded, or since when it has been watched', () => {
    const later = new Date(NOW.getTime() + 5 * HOUR);
    const health = { firstSeenAt: NOW, lastSuccessAt: null, failStreak: 0 };

    const never = buildJobOverdueAlert('a-job', health, later);
    expect(never.description).toContain('never been seen to succeed since 2030-06-15 12:34 UTC');
    expect(never.alertKey).toBe('scheduled-job:a-job');
    expect(parses(never)).toBe(true);

    const stale = buildJobOverdueAlert(
      'a-job',
      { ...health, lastSuccessAt: new Date(NOW.getTime() + HOUR) },
      later
    );
    expect(stale.description).toContain('last succeeded at 2030-06-15 13:34 UTC');
    expect(stale.fields).toEqual([{ name: 'Hours without success', value: '4' }]);
    expect(parses(stale)).toBe(true);
  });
});
