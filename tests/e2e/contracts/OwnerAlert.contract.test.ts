/**
 * Contract test: owner alert (ai-worker producer -> bot-client consumer).
 *
 * Reads the COMMITTED fixture written by the producer half
 * (`services/ai-worker/src/jobs/OwnerAlertContract.producer.test.ts`, which
 * runs the REAL `createOwnerAlertPublisher`) and validates the captured job
 * against the owner-alert worker's entry schema, the same `safeParse` gate
 * `createOwnerAlertProcessor` applies before posting anything.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { loadContractFixture } from '@tzurot/test-utils';
import { JobType } from '@tzurot/common-types/constants/queue';
import { ownerAlertJobDataSchema } from '@tzurot/common-types/types/jobs';

interface CapturedAlert {
  name: string;
  data: unknown;
  opts?: { jobId?: string };
}

describe('Contract: owner alert (real producer fixture -> consumer schema)', () => {
  let alert: CapturedAlert;

  beforeAll(() => {
    alert = loadContractFixture<CapturedAlert>('owner-alert/stuck.json');
  });

  it('is enqueued under the OwnerAlert job type with a colon-free jobId', () => {
    expect(alert.name).toBe(JobType.OwnerAlert);
    expect(alert.opts?.jobId).toMatch(/^owner-alert-/);
    expect(alert.opts?.jobId).not.toContain(':');
  });

  it("validates against the owner-alert worker's entry schema (its safeParse gate)", () => {
    expect(ownerAlertJobDataSchema.safeParse(alert.data).success).toBe(true);
  });

  it('carries the fields the worker renders: key, title, description and fields', () => {
    const data = ownerAlertJobDataSchema.parse(alert.data);
    expect(data.alertKey.length).toBeGreaterThan(0);
    expect(data.title.length).toBeGreaterThan(0);
    expect(data.description.length).toBeGreaterThan(0);
    expect(data.fields.length).toBeGreaterThan(0);
  });
});
