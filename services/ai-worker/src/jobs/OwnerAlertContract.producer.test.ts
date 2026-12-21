/**
 * Producer half of the ai-worker -> bot-client owner-alert contract.
 *
 * Runs the REAL `createOwnerAlertPublisher().publish()` (fake Redis and queue
 * at the external boundary, fixed clock) built from the REAL pending-memory
 * stuck-alert builder, and snapshots the captured `queue.add` call to a
 * committed JSON fixture under `@tzurot/test-utils`
 * (`fixtures/contracts/owner-alert/`). `--update` regenerates; CI COMPARES.
 *
 * The consumer half (`tests/e2e/contracts/OwnerAlert.contract.test.ts`) reads
 * the SAME fixture and validates it against `ownerAlertJobDataSchema`, the
 * owner-alert worker's safeParse gate.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { contractFixtureFile, stableFixtureJson } from '@tzurot/test-utils';
import { createOwnerAlertPublisher } from './ownerAlertPublisher.js';
import { buildStuckAlert } from './pendingMemorySweep.js';
import {
  createFakeOwnerAlertQueue,
  createFakeOwnerAlertRedis,
} from '../test/mocks/OwnerAlertFakes.mock.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

describe('Contract producer: owner alert (real publisher output)', () => {
  it('captures the enqueued stuck-memories alert as the committed contract fixture', async () => {
    const now = new Date('2030-06-15T12:00:00.000Z');
    const { redis } = createFakeOwnerAlertRedis();
    const { queue, added } = createFakeOwnerAlertQueue();
    const publisher = createOwnerAlertPublisher({
      redis: redis as unknown as Redis,
      queue: queue as unknown as Queue,
      now: () => now,
    });

    const published = await publisher.publish(
      buildStuckAlert(2, new Date('2030-06-05T12:00:00.000Z'), now)
    );

    expect(published).toBe(true);
    expect(added).toHaveLength(1);
    await expect(stableFixtureJson(added[0])).toMatchFileSnapshot(
      contractFixtureFile('owner-alert/stuck.json')
    );
  });
});
