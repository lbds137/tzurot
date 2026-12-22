/**
 * Contract test: tts-regenerate job (api-gateway producer → ai-worker consumer).
 *
 * Reads the COMMITTED fixture written by the producer half
 * (`services/api-gateway/src/routes/user/TtsRegenerateContract.producer.test.ts`,
 * which runs the REAL `handleTtsRegenerate` route) and validates the captured
 * payload against the job's schema — the same gate `addValidatedJob` applies
 * before enqueueing and the shape `TtsRegenerateJob` consumes.
 *
 * Non-circular by construction: the payload is REAL producer output, so a
 * drift in the route that breaks the consumer schema (renamed field, missing
 * key) fails HERE.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { loadContractFixture } from '@tzurot/test-utils';
import { JobType, JOB_PREFIXES } from '@tzurot/common-types/constants/queue';
import { ttsRegenerateJobDataSchema } from '@tzurot/common-types/types/jobs';

interface CapturedJob {
  name: string;
  data: unknown;
  opts?: { jobId?: string };
}

describe('Contract: tts-regenerate job (real producer fixture → consumer schema)', () => {
  let job: CapturedJob;

  beforeAll(() => {
    job = loadContractFixture<CapturedJob>('tts-regenerate/batch.json');
  });

  it('is enqueued under the TtsRegenerate job type with a prefixed, colon-free jobId', () => {
    expect(job.name).toBe(JobType.TtsRegenerate);
    expect(job.opts?.jobId?.startsWith(JOB_PREFIXES.TTS_REGENERATE)).toBe(true);
    expect(job.opts?.jobId).not.toContain(':');
  });

  it("validates against the job's payload schema (the enqueue-side safeParse gate)", () => {
    const parsed = ttsRegenerateJobDataSchema.safeParse(job.data);
    expect(parsed.success).toBe(true);
  });

  it('carries the fields the worker needs: stored text, caller, personality, channel', () => {
    const data = ttsRegenerateJobDataSchema.parse(job.data);
    expect(data.text.length).toBeGreaterThan(0);
    expect(data.userId.length).toBeGreaterThan(0);
    expect(data.payerUserId.length).toBeGreaterThan(0);
    expect(data.personalityId.length).toBeGreaterThan(0);
    expect(data.channelId.length).toBeGreaterThan(0);
  });
});
