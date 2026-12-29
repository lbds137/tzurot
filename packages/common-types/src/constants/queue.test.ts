/**
 * Tests for queue constants.
 */

import { describe, it, expect } from 'vitest';
import { AI_REPLY_FAILED_RETENTION, QUEUE_CONFIG } from './queue.js';

describe('AI_REPLY_FAILED_RETENTION', () => {
  it('bounds failed reply jobs by both count and a 24h age above recovery TTLs', () => {
    expect(AI_REPLY_FAILED_RETENTION).toEqual({
      count: QUEUE_CONFIG.FAILED_HISTORY_LIMIT,
      age: 86_400,
    });
    expect(AI_REPLY_FAILED_RETENTION.age).toBeGreaterThan(40 * 60);
  });
});
