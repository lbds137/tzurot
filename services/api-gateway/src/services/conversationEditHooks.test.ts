/**
 * Unit tests for `buildConversationSyncEditHooks`: memory write delegation
 * (`clearFactsExtractedAt: true`) and fact re-extraction enqueue branches.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Queue } from 'bullmq';
import { FACT_EXTRACTION_RETENTION, JobType } from '@tzurot/common-types/constants/queue';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  SystemSettingsService,
  registerSystemSettings,
  resetSystemSettingsRegistration,
} from '@tzurot/common-types/services/SystemSettingsService';
import { buildConversationSyncEditHooks } from './conversationEditHooks.js';

const { mockWriteMemoryContentIfUnlocked } = vi.hoisted(() => ({
  mockWriteMemoryContentIfUnlocked: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('../routes/user/memorySingle.js', () => ({
  writeMemoryContentIfUnlocked: mockWriteMemoryContentIfUnlocked,
}));

const CHANNEL_ID = '123456789012345678';
const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440000';
const MEMORY_ID = '550e8400-e29b-41d4-a716-446655440099';

async function primeExtractionSetting(enabled: boolean): Promise<void> {
  const settingsPrisma = {
    adminSettings: {
      findUnique: vi.fn().mockResolvedValue({ systemSettings: { extractionEnabled: enabled } }),
    },
  } as unknown as PrismaClient;
  const settings = new SystemSettingsService(settingsPrisma);
  await settings.prime();
  registerSystemSettings(settings);
}

describe('buildConversationSyncEditHooks', () => {
  const prisma = {} as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockWriteMemoryContentIfUnlocked.mockResolvedValue(true);
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
  });

  it('delegates writeMemoryContent to writeMemoryContentIfUnlocked with clearFactsExtractedAt: true', async () => {
    const hooks = buildConversationSyncEditHooks(prisma);

    const wrote = await hooks.writeMemoryContent(MEMORY_ID, 'rewritten memory');

    expect(wrote).toBe(true);
    expect(mockWriteMemoryContentIfUnlocked).toHaveBeenCalledWith(
      prisma,
      MEMORY_ID,
      'rewritten memory',
      { clearFactsExtractedAt: true }
    );
  });

  it('skips enqueueFactExtraction when sourceMemoryIds is empty', async () => {
    await primeExtractionSetting(true);
    const queueAdd = vi.fn().mockResolvedValue({ id: 'job-1' });
    const hooks = buildConversationSyncEditHooks(prisma, { add: queueAdd } as unknown as Queue);

    await hooks.enqueueFactExtraction?.({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [],
    });

    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('skips enqueueFactExtraction when factExtractionQueue is undefined', async () => {
    await primeExtractionSetting(true);
    const hooks = buildConversationSyncEditHooks(prisma, undefined);

    await expect(
      hooks.enqueueFactExtraction?.({
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        sourceMemoryIds: [MEMORY_ID],
      })
    ).resolves.toBeUndefined();
  });

  it('skips enqueueFactExtraction when extractionEnabled is false', async () => {
    await primeExtractionSetting(false);
    const queueAdd = vi.fn().mockResolvedValue({ id: 'job-1' });
    const hooks = buildConversationSyncEditHooks(prisma, { add: queueAdd } as unknown as Queue);

    await hooks.enqueueFactExtraction?.({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEMORY_ID],
    });

    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('enqueues validated FactExtraction job when enabled and configured', async () => {
    await primeExtractionSetting(true);
    const queueAdd = vi.fn().mockResolvedValue({ id: 'job-1' });
    const hooks = buildConversationSyncEditHooks(prisma, { add: queueAdd } as unknown as Queue);

    await hooks.enqueueFactExtraction?.({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEMORY_ID],
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    const [jobType, jobData, jobOpts] = queueAdd.mock.calls[0] as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(jobType).toBe(JobType.FactExtraction);
    expect(jobOpts.jobId).toMatch(/^fact-extract-edit-[0-9a-f-]+$/);
    expect(jobOpts).toMatchObject({
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
      removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
    });
    expect(jobData).toEqual({
      requestId: jobOpts.jobId,
      jobType: JobType.FactExtraction,
      responseDestination: { type: 'api' },
      version: 1,
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEMORY_ID],
      windowStart: MEMORY_ID,
    });
  });
});
