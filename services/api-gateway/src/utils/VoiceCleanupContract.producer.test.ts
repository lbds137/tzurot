/**
 * Producer half of the api-gateway → ai-worker voice-cleanup contract.
 *
 * Runs the REAL `enqueueVoiceCleanup` (real `addValidatedJob`, real payload
 * assembly) against a fake queue and snapshots the captured `queue.add`
 * payload to a committed JSON fixture under `@tzurot/test-utils`
 * (`fixtures/contracts/voice-cleanup/`). CI compares (strict); drift in the
 * producer's job payload fails here.
 *
 * The consumer half (`tests/e2e/contracts/VoiceCleanup.contract.test.ts`)
 * reads the SAME fixture and validates it against `voiceCleanupJobDataSchema`.
 */

import { describe, it, expect, vi } from 'vitest';
import { contractFixtureFile, stableFixtureJson } from '@tzurot/test-utils';
import type { Queue } from 'bullmq';

// The requestId (and the jobId derived from it) is a random UUID; pin it so
// the committed fixture is byte-stable.
vi.mock('crypto', async () => {
  const actual = await vi.importActual<typeof import('crypto')>('crypto');
  return { ...actual, randomUUID: () => '00000000-0000-4000-8000-000000000001' };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { enqueueVoiceCleanup } from './voiceCleanupQueue.js';

describe('Contract producer: voice-cleanup job (real enqueue output)', () => {
  it('captures the enqueued job payload as the committed contract fixture', async () => {
    const added: unknown[] = [];
    const aiQueue = {
      add: (name: string, data: unknown, opts?: unknown) => {
        added.push({ name, data, opts });
        return Promise.resolve({ id: 'contract-job' });
      },
    } as unknown as Queue;

    const enqueued = await enqueueVoiceCleanup(aiQueue, ['contract-slug']);

    expect(enqueued).toBe(true);
    expect(added).toHaveLength(1);
    await expect(stableFixtureJson(added[0])).toMatchFileSnapshot(
      contractFixtureFile('voice-cleanup/batch.json')
    );
  });
});
