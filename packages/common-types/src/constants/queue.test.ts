/**
 * Tests for queue constants.
 */

import { describe, it, expect } from 'vitest';
import {
  AI_REPLY_COMPLETED_RETENTION,
  AI_REPLY_FAILED_RETENTION,
  JOB_RESULTS_STREAM,
  QUEUE_CONFIG,
} from './queue.js';

describe('AI_REPLY_COMPLETED_RETENTION', () => {
  it('bounds completed reply jobs by both count and a 24h age above recovery TTLs', () => {
    expect(AI_REPLY_COMPLETED_RETENTION).toEqual({
      count: QUEUE_CONFIG.COMPLETED_HISTORY_LIMIT,
      age: 86_400,
    });
    expect(AI_REPLY_COMPLETED_RETENTION.age).toBeGreaterThan(2 * 3600);
  });
});

describe('AI_REPLY_FAILED_RETENTION', () => {
  it('bounds failed reply jobs by both count and a 24h age above recovery TTLs', () => {
    expect(AI_REPLY_FAILED_RETENTION).toEqual({
      count: QUEUE_CONFIG.FAILED_HISTORY_LIMIT,
      age: 86_400,
    });
    expect(AI_REPLY_FAILED_RETENTION.age).toBeGreaterThan(2 * 3600);
  });
});

describe('JOB_RESULTS_STREAM', () => {
  it('bounds the job-results stream by both length and a 24h age above recovery TTLs', () => {
    expect(JOB_RESULTS_STREAM).toEqual({
      NAME: 'job-results',
      MAX_LEN: 10_000,
      MAX_AGE_MS: 86_400_000,
    });
    expect(JOB_RESULTS_STREAM.MAX_AGE_MS).toBeGreaterThan(2 * 3600 * 1000);
  });
});
