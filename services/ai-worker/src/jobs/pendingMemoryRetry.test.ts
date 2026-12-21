import { describe, it, expect } from 'vitest';
import {
  PENDING_MEMORY_RETRY,
  buildExpiredWhere,
  buildRetryEligibleWhere,
  buildStuckWhere,
} from './pendingMemoryRetry.js';

const NOW = new Date('2030-06-15T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

describe('pendingMemoryRetry', () => {
  it('pins the retry policy constants', () => {
    expect(PENDING_MEMORY_RETRY).toEqual({
      RETRY_WINDOW_DAYS: 7,
      FAST_ATTEMPTS: 3,
      SLOW_RETRY_COOLDOWN_MS: 6 * 60 * 60 * 1000,
      DELETE_AFTER_DAYS: 30,
      INVALID_METADATA_ATTEMPTS: 999,
      FETCH_BATCH: 100,
      DELETE_BATCH: 500,
    });
  });

  it('builds the retry-eligible where from the clock', () => {
    expect(buildRetryEligibleWhere(NOW)).toEqual({
      createdAt: { gte: new Date(NOW.getTime() - 7 * DAY) },
      attempts: { lt: 999 },
      OR: [
        { attempts: { lt: 3 } },
        { lastAttemptAt: { lte: new Date(NOW.getTime() - 6 * 3600000) } },
      ],
    });
  });

  it('builds the stuck where from the clock', () => {
    expect(buildStuckWhere(NOW)).toEqual({
      OR: [{ attempts: { gte: 999 } }, { createdAt: { lt: new Date(NOW.getTime() - 7 * DAY) } }],
    });
  });

  it('builds the expired where from the clock', () => {
    expect(buildExpiredWhere(NOW)).toEqual({
      createdAt: { lt: new Date(NOW.getTime() - 30 * DAY) },
    });
  });
});
