import { describe, it, expect } from 'vitest';
import { RECENT_DAYS_DIGEST_SWEEP_PATTERN } from './recentDaysDigest.js';
import {
  SCHEDULED_JOBS,
  REPEATABLE_JOB_SCHEDULE,
  RETENTION_RUN_JOB,
  WATCHED_JOBS,
} from './scheduledJobs.js';

const CRON_FIELD_COUNT = 5;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Expand a cron minute field (`*`, `N`, `a,b,c`, or a step field) to the
 *  set of minutes it fires on. A bare `*` has no finite expansion — the
 *  caller asserts no row in this schedule uses one instead of expanding it. */
function expandMinuteField(field: string): number[] {
  if (field === '*') {
    throw new Error('bare * minute field has no finite expansion');
  }
  if (field.startsWith('*/')) {
    const step = Number(field.slice(2));
    const minutes: number[] = [];
    for (let m = 0; m < 60; m += step) {
      minutes.push(m);
    }
    return minutes;
  }
  return field.split(',').map(Number);
}

/** Largest gap between consecutive minute marks, wrapping round the hour. */
function largestMinuteGap(minutes: number[]): number {
  const sorted = [...minutes].sort((a, b) => a - b);
  const gaps = sorted.map((mark, i) =>
    i === sorted.length - 1 ? 60 - mark + sorted[0] : sorted[i + 1] - mark
  );
  return Math.max(...gaps);
}

describe('REPEATABLE_JOB_SCHEDULE', () => {
  it('every pattern parses as a 5-field cron expression', () => {
    for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
      expect(pattern.split(' '), `pattern for ${name}`).toHaveLength(CRON_FIELD_COUNT);
    }
  });

  it('gives each row an intervalMs equal to the largest gap between its ticks', () => {
    for (const { name, pattern, intervalMs } of REPEATABLE_JOB_SCHEDULE) {
      const [minuteField, hourField, domField, monthField, dowField] = pattern.split(' ');
      expect([domField, monthField, dowField], `date fields for ${name}`).toEqual(['*', '*', '*']);
      if (hourField === '*') {
        expect(intervalMs, `interval for ${name}`).toBe(
          largestMinuteGap(expandMinuteField(minuteField)) * MINUTE_MS
        );
      } else {
        expect(hourField, `hour field for ${name}`).toMatch(/^\d+$/);
        expect(minuteField, `minute field for ${name}`).toMatch(/^\d+$/);
        expect(intervalMs, `interval for ${name}`).toBe(DAY_MS);
      }
    }
  });

  it('carries the digest sweep row at RECENT_DAYS_DIGEST_SWEEP_PATTERN', () => {
    const digestRow = REPEATABLE_JOB_SCHEDULE.find(
      job => job.name === SCHEDULED_JOBS.RECENT_DAYS_DIGEST_SWEEP
    );
    expect(digestRow?.pattern).toBe(RECENT_DAYS_DIGEST_SWEEP_PATTERN);
  });

  it('runs the job-result cleanup hourly on a minute no other row uses', () => {
    const cleanupRow = REPEATABLE_JOB_SCHEDULE.find(
      job => job.name === SCHEDULED_JOBS.CLEANUP_JOB_RESULTS
    );
    expect(cleanupRow?.pattern).toBe('18 * * * *');

    const sharing = REPEATABLE_JOB_SCHEDULE.filter(job =>
      job.pattern.split(' ')[0].split(',').includes('18')
    ).map(job => job.name);
    expect(sharing).toEqual([SCHEDULED_JOBS.CLEANUP_JOB_RESULTS]);
  });

  it('shares no minute mark with the roster-blurb sweep', () => {
    const digestRow = REPEATABLE_JOB_SCHEDULE.find(
      job => job.name === SCHEDULED_JOBS.RECENT_DAYS_DIGEST_SWEEP
    );
    const blurbRow = REPEATABLE_JOB_SCHEDULE.find(
      job => job.name === SCHEDULED_JOBS.ROSTER_BLURB_SWEEP
    );
    const digestMinutes = new Set(digestRow?.pattern.split(' ')[0].split(','));
    const blurbMinutes = new Set(blurbRow?.pattern.split(' ')[0].split(','));
    const overlap = [...digestMinutes].filter(m => blurbMinutes.has(m));
    expect(overlap).toEqual([]);
  });

  it('the retention row is daily, and its minute mark is unique across the schedule', () => {
    const retentionRow = REPEATABLE_JOB_SCHEDULE.find(
      job => job.name === SCHEDULED_JOBS.RECENT_DAYS_DIGEST_RETENTION
    );
    expect(retentionRow).toBeDefined();

    const [minuteField, hourField, domField, monthField, dowField] =
      retentionRow!.pattern.split(' ');
    // Daily: hour is a fixed value, day-of-month/month/day-of-week are `*`.
    expect(hourField).not.toBe('*');
    expect(domField).toBe('*');
    expect(monthField).toBe('*');
    expect(dowField).toBe('*');

    for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
      const otherMinuteField = pattern.split(' ')[0];
      expect(otherMinuteField, `minute field for ${name}`).not.toBe('*');
    }

    const retentionMinutes = new Set(expandMinuteField(minuteField));
    for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
      if (name === SCHEDULED_JOBS.RECENT_DAYS_DIGEST_RETENTION) {
        continue;
      }
      const otherMinutes = expandMinuteField(pattern.split(' ')[0]);
      const overlap = otherMinutes.filter(m => retentionMinutes.has(m));
      expect(overlap, `overlap between retention and ${name}`).toEqual([]);
    }
  });
  it('runs the deferred-repost settlement sweep hourly on a minute no other row uses', () => {
    const settleRow = REPEATABLE_JOB_SCHEDULE.find(
      job => job.name === SCHEDULED_JOBS.SETTLE_DEFERRED_REPOSTS
    );
    expect(settleRow?.pattern).toBe('53 * * * *');

    const settleMinutes = new Set(expandMinuteField(settleRow!.pattern.split(' ')[0]));
    for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
      if (name === SCHEDULED_JOBS.SETTLE_DEFERRED_REPOSTS) {
        continue;
      }
      const otherMinutes = expandMinuteField(pattern.split(' ')[0]);
      const overlap = otherMinutes.filter(m => settleMinutes.has(m));
      expect(overlap, `overlap between settle-deferred-reposts and ${name}`).toEqual([]);
    }
  });
});

describe('WATCHED_JOBS', () => {
  it('lists every schedule row plus the retention run, as name and interval', () => {
    expect(WATCHED_JOBS).toEqual([
      ...REPEATABLE_JOB_SCHEDULE.map(({ name, intervalMs }) => ({ name, intervalMs })),
      { name: 'retention-run', intervalMs: DAY_MS },
    ]);
    expect(RETENTION_RUN_JOB).toEqual({ name: 'retention-run', intervalMs: DAY_MS });
  });
});
