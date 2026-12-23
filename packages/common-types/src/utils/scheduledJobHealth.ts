/**
 * Scheduled-job health: one Redis hash per job recording its last success and
 * its current failure streak, the overdue rule, and the owner-alert text.
 *
 * ai-worker records and reports failures; bot-client reports overdue jobs and
 * records its own retention run. The Redis functions may throw — callers
 * decide what a Redis outage means for them.
 */

import type { Redis } from 'ioredis';
import { REDIS_KEY_PREFIXES } from '../constants/queue.js';

/** Consecutive failures at which the owner is told. */
export const FAILURE_STREAK_ALERT_THRESHOLD = 2;

/**
 * Lowest overdue limit. The scheduled worker runs one job at a time and two
 * sweeps can each spend many sequential model calls, so a 10-minute job can
 * run late without being broken.
 */
const MIN_OVERDUE_AFTER_MS = 60 * 60 * 1000;

export interface JobHealth {
  firstSeenAt: Date;
  lastSuccessAt: Date | null;
  failStreak: number;
}

export interface ScheduledJobAlert {
  alertKey: string;
  title: string;
  description: string;
  fields: { name: string; value: string }[];
}

const healthKey = (name: string): string => `${REDIS_KEY_PREFIXES.SCHEDULED_JOB_HEALTH}${name}`;

export async function recordJobSuccess(
  redis: Pick<Redis, 'hset'>,
  name: string,
  now: Date
): Promise<void> {
  await redis.hset(healthKey(name), {
    lastSuccessAt: String(now.getTime()),
    failStreak: '0',
  });
}

/** Returns the failure streak including this failure. */
export async function recordJobFailure(
  redis: Pick<Redis, 'hincrby'>,
  name: string
): Promise<number> {
  return redis.hincrby(healthKey(name), 'failStreak', 1);
}

/** Read a job's health, stamping `firstSeenAt` the first time it is read. */
export async function readJobHealth(
  redis: Pick<Redis, 'hsetnx' | 'hgetall'>,
  name: string,
  now: Date
): Promise<JobHealth> {
  const key = healthKey(name);
  await redis.hsetnx(key, 'firstSeenAt', String(now.getTime()));
  const hash = await redis.hgetall(key);
  return {
    firstSeenAt: new Date(Number(hash.firstSeenAt)),
    lastSuccessAt: hash.lastSuccessAt === undefined ? null : new Date(Number(hash.lastSuccessAt)),
    failStreak: Number(hash.failStreak ?? 0),
  };
}

export function overdueAfterMs(intervalMs: number): number {
  return Math.max(2 * intervalMs, MIN_OVERDUE_AFTER_MS);
}

/** A job never seen to succeed is measured from when it was first watched. */
export function isJobOverdue(health: JobHealth, intervalMs: number, now: Date): boolean {
  const since = health.lastSuccessAt ?? health.firstSeenAt;
  return now.getTime() - since.getTime() > overdueAfterMs(intervalMs);
}

/** One key for both alert kinds, so a job posts at most one of them per dedup window. */
export function scheduledJobAlertKey(name: string): string {
  return `scheduled-job:${name}`;
}

function formatUtcMinute(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** `errorName` is the error's class name only; its message must never reach an alert. */
export function buildJobFailingAlert(
  name: string,
  streak: number,
  errorName: string
): ScheduledJobAlert {
  return {
    alertKey: scheduledJobAlertKey(name),
    title: `Scheduled job failing: ${name}`,
    description:
      `The scheduled job ${name} has failed ${String(streak)} times in a row. ` +
      `The service log has the error.`,
    fields: [
      { name: 'Failures in a row', value: String(streak) },
      { name: 'Error', value: errorName === '' ? 'unknown' : errorName },
    ],
  };
}

export function buildJobOverdueAlert(
  name: string,
  health: JobHealth,
  now: Date
): ScheduledJobAlert {
  const since = health.lastSuccessAt ?? health.firstSeenAt;
  const history =
    health.lastSuccessAt === null
      ? `has never been seen to succeed since ${formatUtcMinute(health.firstSeenAt)}`
      : `last succeeded at ${formatUtcMinute(health.lastSuccessAt)}`;
  const hours = Math.floor((now.getTime() - since.getTime()) / (60 * 60 * 1000));
  return {
    alertKey: scheduledJobAlertKey(name),
    title: `Scheduled job overdue: ${name}`,
    description: `The scheduled job ${name} ${history}. The service log has any error.`,
    fields: [{ name: 'Hours without success', value: String(hours) }],
  };
}
