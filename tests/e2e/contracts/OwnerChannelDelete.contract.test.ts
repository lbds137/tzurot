/**
 * Contract test: owner-channel-delete job (api-gateway producer → bot-client consumer).
 *
 * Reads the COMMITTED fixture written by the producer half
 * (`services/api-gateway/src/utils/OwnerChannelDeleteContract.producer.test.ts`,
 * which runs the REAL `enqueueOwnerChannelDelete`) and validates the captured
 * payload against the job's schema, the same gate `addValidatedJob` applies
 * before enqueueing and the shape `createOwnerChannelDeleteProcessor` consumes.
 *
 * Non-circular by construction: the payload is REAL producer output, so a
 * drift in the producer that breaks the consumer schema fails HERE.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { loadContractFixture } from '@tzurot/test-utils';
import { JobType, JOB_PREFIXES } from '@tzurot/common-types/constants/queue';
import { ownerChannelDeleteJobDataSchema } from '@tzurot/common-types/types/jobs';

interface CapturedJob {
  name: string;
  data: unknown;
  opts?: { jobId?: string };
}

describe('Contract: owner-channel-delete job (real producer fixture → consumer schema)', () => {
  let job: CapturedJob;

  beforeAll(() => {
    job = loadContractFixture<CapturedJob>('owner-channel-delete/batch.json');
  });

  it('is enqueued under the OwnerChannelDelete job type with a prefixed, colon-free jobId', () => {
    expect(job.name).toBe(JobType.OwnerChannelDelete);
    expect(job.opts?.jobId?.startsWith(JOB_PREFIXES.OWNER_CHANNEL_DELETE)).toBe(true);
    expect(job.opts?.jobId).not.toContain(':');
  });

  it("validates against the job's payload schema (the enqueue-side safeParse gate)", () => {
    const parsed = ownerChannelDeleteJobDataSchema.safeParse(job.data);
    expect(parsed.success).toBe(true);
  });

  it('carries only message snowflakes and no user content or PII', () => {
    const data = ownerChannelDeleteJobDataSchema.parse(job.data);
    expect(data.messageIds.length).toBeGreaterThan(0);
    expect(Object.keys(data)).not.toContain('userId');
    expect(Object.keys(data)).not.toContain('content');
  });
});
