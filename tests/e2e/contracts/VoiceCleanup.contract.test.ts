/**
 * Contract test: voice-cleanup job (api-gateway producer → ai-worker consumer).
 *
 * Reads the COMMITTED fixture written by the producer half
 * (`services/api-gateway/src/utils/VoiceCleanupContract.producer.test.ts`,
 * which runs the REAL `enqueueVoiceCleanup`) and validates the captured
 * payload against the job's schema, the same gate `addValidatedJob` applies
 * before enqueueing and the shape `processVoiceCleanupJob` consumes.
 *
 * Non-circular by construction: the payload is REAL producer output, so a
 * drift in the producer that breaks the consumer schema fails HERE.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { loadContractFixture } from '@tzurot/test-utils';
import { JobType, JOB_PREFIXES } from '@tzurot/common-types/constants/queue';
import { voiceCleanupJobDataSchema } from '@tzurot/common-types/types/jobs';

interface CapturedJob {
  name: string;
  data: unknown;
  opts?: { jobId?: string };
}

describe('Contract: voice-cleanup job (real producer fixture → consumer schema)', () => {
  let job: CapturedJob;

  beforeAll(() => {
    job = loadContractFixture<CapturedJob>('voice-cleanup/batch.json');
  });

  it('is enqueued under the VoiceCleanup job type with a prefixed, colon-free jobId', () => {
    expect(job.name).toBe(JobType.VoiceCleanup);
    expect(job.opts?.jobId?.startsWith(JOB_PREFIXES.VOICE_CLEANUP)).toBe(true);
    expect(job.opts?.jobId).not.toContain(':');
  });

  it("validates against the job's payload schema (the enqueue-side safeParse gate)", () => {
    const parsed = voiceCleanupJobDataSchema.safeParse(job.data);
    expect(parsed.success).toBe(true);
  });

  it('carries the slugs the worker needs and no key or user data', () => {
    const data = voiceCleanupJobDataSchema.parse(job.data);
    expect(data.slugs.length).toBeGreaterThan(0);
    expect(Object.keys(data)).not.toContain('userId');
    expect(Object.keys(data)).not.toContain('apiKey');
  });
});
