/**
 * VoiceCleanupJob unit tests. The engine client, version lookup and provider
 * registry are mocked at their module boundaries. VoiceCleanupJob.seam.test.ts
 * runs the real chain.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { VoiceCleanupJobData } from '@tzurot/common-types/types/jobs';
import { JobType } from '@tzurot/common-types/constants/queue';
import { buildVoiceKey } from '@tzurot/common-types/utils/ttsVoiceKey';

const mocks = vi.hoisted(() => ({
  getVoiceEngineClient: vi.fn(),
  findVoiceVersion: vi.fn(),
  forgetRegisteredVoices: vi.fn(),
  deleteVoices: vi.fn(),
}));

vi.mock('../../services/voice/VoiceEngineClient.js', () => ({
  getVoiceEngineClient: () => mocks.getVoiceEngineClient(),
}));
vi.mock('../../services/voice/voiceReferenceHelper.js', () => ({
  findVoiceVersion: (slug: string) => mocks.findVoiceVersion(slug),
}));
vi.mock('../../services/voice/ttsProviderRegistry.js', () => ({
  forgetRegisteredVoices: (slug: string) => mocks.forgetRegisteredVoices(slug),
}));

import { processVoiceCleanupJob } from './VoiceCleanupJob.js';

function makeJob(slugs: string[]): Job<VoiceCleanupJobData> {
  return {
    id: 'voice-cleanup-job-1',
    data: {
      requestId: 'req-1',
      jobType: JobType.VoiceCleanup,
      responseDestination: { type: 'api' },
      version: 1,
      slugs,
    },
  } as unknown as Job<VoiceCleanupJobData>;
}

describe('processVoiceCleanupJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getVoiceEngineClient.mockReturnValue({ deleteVoices: mocks.deleteVoices });
    mocks.deleteVoices.mockResolvedValue(true);
    mocks.findVoiceVersion.mockResolvedValue('abcdef12');
  });

  it('throws for a payload that fails the schema', async () => {
    await expect(processVoiceCleanupJob(makeJob([]))).rejects.toThrow();
    expect(mocks.deleteVoices).not.toHaveBeenCalled();
  });

  it('completes without touching the engine when no voice engine is configured', async () => {
    mocks.getVoiceEngineClient.mockReturnValue(null);

    const result = await processVoiceCleanupJob(makeJob(['alpha']));

    expect(result).toEqual({
      requestId: 'req-1',
      success: true,
      status: 'no-engine',
      slugCount: 1,
    });
    expect(mocks.findVoiceVersion).not.toHaveBeenCalled();
  });

  it('keeps the version the slug uses now and deletes every other copy', async () => {
    const result = await processVoiceCleanupJob(makeJob(['alpha']));

    expect(mocks.deleteVoices).toHaveBeenCalledWith('alpha', buildVoiceKey('alpha', 'abcdef12'));
    expect(result).toEqual({ requestId: 'req-1', success: true, status: 'cleaned', slugCount: 1 });
  });

  it('deletes every copy when the slug has no sample (404 from the gateway)', async () => {
    mocks.findVoiceVersion.mockResolvedValue(null);

    await processVoiceCleanupJob(makeJob(['alpha']));

    expect(mocks.deleteVoices).toHaveBeenCalledWith('alpha', undefined);
  });

  it('deletes nothing and throws when the gateway fails with a server error', async () => {
    mocks.findVoiceVersion.mockRejectedValue(new Error('gateway 500'));

    await expect(processVoiceCleanupJob(makeJob(['alpha']))).rejects.toThrow('gateway 500');
    expect(mocks.deleteVoices).not.toHaveBeenCalled();
    expect(mocks.forgetRegisteredVoices).not.toHaveBeenCalled();
  });

  it('throws when the engine answers 503 so BullMQ retries the job', async () => {
    mocks.deleteVoices.mockRejectedValue(new Error('engine 503'));

    await expect(processVoiceCleanupJob(makeJob(['alpha']))).rejects.toThrow('engine 503');
  });

  it('completes as endpoint-missing when the engine has no delete endpoint', async () => {
    mocks.deleteVoices.mockResolvedValue(false);

    const result = await processVoiceCleanupJob(makeJob(['alpha', 'beta']));

    expect(result).toEqual({
      requestId: 'req-1',
      success: true,
      status: 'endpoint-missing',
      slugCount: 2,
    });
    expect(mocks.deleteVoices).toHaveBeenCalledTimes(1);
  });

  it('handles two slugs in sequence', async () => {
    await processVoiceCleanupJob(makeJob(['alpha', 'beta']));

    expect(mocks.deleteVoices.mock.calls.map(call => call[0])).toEqual(['alpha', 'beta']);
    expect(mocks.findVoiceVersion.mock.calls.map(call => call[0])).toEqual(['alpha', 'beta']);
  });

  it('forgets the slug cache after the delete, never before', async () => {
    await processVoiceCleanupJob(makeJob(['alpha']));

    expect(mocks.forgetRegisteredVoices).toHaveBeenCalledWith('alpha');
    expect(mocks.deleteVoices.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.forgetRegisteredVoices.mock.invocationCallOrder[0] ?? Infinity
    );
  });
});
