import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateFactExtractionJobUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { FACT_EXTRACTION_QUEUE_NAME, JobType } from '@tzurot/common-types/constants/queue';

const { queueAddMock, queueCleanMock, queueGetJobMock, queueCloseMock, queryMock } = vi.hoisted(
  () => ({
    queueAddMock: vi.fn().mockResolvedValue({}),
    queueCleanMock: vi.fn().mockResolvedValue([]),
    queueGetJobMock: vi.fn().mockResolvedValue(undefined),
    queueCloseMock: vi.fn().mockResolvedValue(undefined),
    queryMock: vi.fn(),
  })
);

vi.mock('../utils/env-runner.js', () => ({
  validateEnvironment: vi.fn(),
  showEnvironmentBanner: vi.fn(),
  requireProductionConfirmation: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./prisma-env.js', () => ({
  getPrismaForEnv: vi.fn().mockResolvedValue({
    prisma: { $queryRawUnsafe: queryMock },
    disconnect: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('../inspect/bullmqConnection.js', () => ({
  getRailwayRedisUrl: vi.fn().mockResolvedValue('redis://proxy.example:1234'),
  createInspectorQueue: vi.fn().mockImplementation((_url: string, name: string) => ({
    name,
    add: queueAddMock,
    clean: queueCleanMock,
    getJob: queueGetJobMock,
    close: queueCloseMock,
  })),
}));

import { buildWindows, buildJobData, backfillFacts } from './backfill-facts.js';
import { createInspectorQueue } from '../inspect/bullmqConnection.js';
import { requireProductionConfirmation } from '../utils/env-runner.js';

const P1 = '4f9b0f66-0000-4000-8000-0000000000a1';
const P2 = '4f9b0f66-0000-4000-8000-0000000000a2';
const PERSONA_X = '4f9b0f66-0000-4000-8000-0000000000b1';
const PERSONA_Y = '4f9b0f66-0000-4000-8000-0000000000b2';
const MEM = (n: number): string =>
  `4f9b0f66-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

const row = (id: string, personality: string, persona: string) => ({
  id,
  personality_id: personality,
  persona_id: persona,
});

describe('buildWindows', () => {
  it('groups by (personality, persona) and chunks preserving incoming order', () => {
    const rows = [
      row(MEM(1), P1, PERSONA_X),
      row(MEM(2), P1, PERSONA_X),
      row(MEM(3), P1, PERSONA_X),
      row(MEM(4), P1, PERSONA_Y), // different persona → own group
      row(MEM(5), P2, PERSONA_X), // different personality → own group
    ];

    const windows = buildWindows(rows, 2);

    expect(windows).toEqual([
      {
        personalityId: P1,
        personaId: PERSONA_X,
        sourceMemoryIds: [MEM(1), MEM(2)],
        windowStart: MEM(1),
      },
      { personalityId: P1, personaId: PERSONA_X, sourceMemoryIds: [MEM(3)], windowStart: MEM(3) },
      { personalityId: P1, personaId: PERSONA_Y, sourceMemoryIds: [MEM(4)], windowStart: MEM(4) },
      { personalityId: P2, personaId: PERSONA_X, sourceMemoryIds: [MEM(5)], windowStart: MEM(5) },
    ]);
  });

  it('interleaved group rows still window within their own group in order', () => {
    const rows = [
      row(MEM(1), P1, PERSONA_X),
      row(MEM(2), P1, PERSONA_Y),
      row(MEM(3), P1, PERSONA_X),
    ];

    const windows = buildWindows(rows, 6);

    expect(windows).toContainEqual(
      expect.objectContaining({ personaId: PERSONA_X, sourceMemoryIds: [MEM(1), MEM(3)] })
    );
    expect(windows).toContainEqual(
      expect.objectContaining({ personaId: PERSONA_Y, sourceMemoryIds: [MEM(2)] })
    );
  });

  it.each([0, Number.NaN, 2.5, 101])(
    'rejects invalid window size %s (NaN would silently truncate chunks; >100 exceeds the worker take cap)',
    bad => {
      expect(() => buildWindows([], bad)).toThrow('windowSize must be an integer in 1..100');
    }
  );
});

describe('buildJobData', () => {
  it('produces the exact worker payload: backfill sentinel, budget exemption, full-list deterministic jobId', () => {
    const { jobId, jobData } = buildJobData({
      personalityId: P1,
      personaId: PERSONA_X,
      sourceMemoryIds: [MEM(1), MEM(2)],
      windowStart: MEM(1),
    });

    const expectedId = generateFactExtractionJobUuid('backfill', P1, [MEM(1), MEM(2)]);
    expect(jobId).toBe(expectedId);
    expect(jobData).toEqual({
      requestId: `fact-backfill-${expectedId}`,
      jobType: JobType.FactExtraction,
      responseDestination: { type: 'api' },
      version: 1,
      channelId: 'backfill',
      personalityId: P1,
      sourceMemoryIds: [MEM(1), MEM(2)],
      windowStart: MEM(1),
      budgetExempt: true,
    });
  });

  it('sets forceReextract and salts jobId when forceReextract is true', () => {
    const normal = buildJobData({
      personalityId: P1,
      personaId: PERSONA_X,
      sourceMemoryIds: [MEM(1), MEM(2)],
      windowStart: MEM(1),
    });
    const reextract = buildJobData(
      {
        personalityId: P1,
        personaId: PERSONA_X,
        sourceMemoryIds: [MEM(1), MEM(2)],
        windowStart: MEM(1),
      },
      { forceReextract: true }
    );

    expect(reextract.jobId).not.toBe(normal.jobId);
    expect(reextract.jobData.forceReextract).toBe(true);
  });
});

describe('backfillFacts (the queue.add seam)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queueCleanMock.mockResolvedValue([]);
    queueGetJobMock.mockResolvedValue(undefined);
    queryMock.mockResolvedValueOnce([row(MEM(1), P1, PERSONA_X), row(MEM(2), P1, PERSONA_X)]);
  });

  it('AC #6: queries memories.facts_extracted_at IS NULL and enqueues windows with live-parity options', async () => {
    await backfillFacts({ env: 'dev', windowSize: 2 });

    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('AND facts_extracted_at IS NULL')
    );
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('AND chunk_group_id IS NULL'));
    expect(createInspectorQueue).toHaveBeenCalledWith(
      'redis://proxy.example:1234',
      FACT_EXTRACTION_QUEUE_NAME
    );
    expect(queueAddMock).toHaveBeenCalledTimes(1);
    expect(queueAddMock).toHaveBeenCalledWith(
      JobType.FactExtraction,
      expect.objectContaining({
        channelId: 'backfill',
        budgetExempt: true,
        sourceMemoryIds: [MEM(1), MEM(2)],
      }),
      expect.objectContaining({
        jobId: generateFactExtractionJobUuid('backfill', P1, [MEM(1), MEM(2)]),
        priority: 10, // live (unprioritized) extraction always jumps the backfill
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      })
    );
    expect(queueCloseMock).toHaveBeenCalled();
  });

  it('dry-run reports scope without touching Redis', async () => {
    await backfillFacts({ env: 'dev', dryRun: true });

    expect(createInspectorQueue).not.toHaveBeenCalled();
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('--limit caps the enqueued windows (canary)', async () => {
    await backfillFacts({ env: 'dev', windowSize: 1, limit: 1 });

    expect(queueAddMock).toHaveBeenCalledTimes(1);
  });

  it('a declined prod confirmation ABORTS the run (the gate is real, not decorative)', async () => {
    // The real gate exits the process on decline (it never returns declined);
    // the mock simulates that non-return by rejecting with a sentinel.
    vi.mocked(requireProductionConfirmation).mockRejectedValueOnce(new Error('exit: declined'));

    await expect(backfillFacts({ env: 'prod' })).rejects.toThrow('exit: declined');

    expect(createInspectorQueue).not.toHaveBeenCalled();
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('a NaN --limit fails LOUDLY instead of silently uncapping the canary', async () => {
    // NaN < windows.length is false — without the guard, a mistyped
    // `--limit 5o` would enqueue the FULL budget-exempt run instead of 5.
    await expect(backfillFacts({ env: 'dev', limit: Number('5o') })).rejects.toThrow(
      '--limit must be a positive integer'
    );
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('--personality-id threads the parameterized filter into the eligible query', async () => {
    await backfillFacts({ env: 'dev', windowSize: 3, personalityId: P1, dryRun: true });

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('AND personality_id = $1::uuid'),
      P1
    );
  });

  it('--include-covered omits facts_extracted_at IS NULL and sets forceReextract: true', async () => {
    queryMock.mockReset();
    queryMock.mockResolvedValueOnce([
      row(MEM(1), P1, PERSONA_X),
      row(MEM(2), P1, PERSONA_X),
      row(MEM(3), P1, PERSONA_X),
    ]);

    await backfillFacts({ env: 'dev', windowSize: 3, includeCovered: true });

    expect(queryMock).toHaveBeenCalledTimes(1);
    const sql = queryMock.mock.calls[0][0] as string;
    expect(sql).not.toContain('facts_extracted_at IS NULL');
    expect(queueAddMock).toHaveBeenCalledWith(
      JobType.FactExtraction,
      expect.objectContaining({
        sourceMemoryIds: [MEM(1), MEM(2), MEM(3)],
        forceReextract: true,
      }),
      expect.objectContaining({
        jobId: generateFactExtractionJobUuid('backfill', P1, [MEM(1), MEM(2), MEM(3)], {
          forceReextract: true,
        }),
      })
    );
  });

  it('--include-covered names destructive replacement in the prod confirmation prompt', async () => {
    vi.mocked(requireProductionConfirmation).mockRejectedValueOnce(new Error('exit: declined'));

    await expect(backfillFacts({ env: 'prod', includeCovered: true })).rejects.toThrow(
      'exit: declined'
    );

    expect(requireProductionConfirmation).toHaveBeenCalledWith(
      expect.stringContaining('REPLACE prior unlocked observed facts')
    );
  });

  it('cleans expired completed (24h) and failed (7d) job records before checking or adding jobs', async () => {
    await backfillFacts({ env: 'dev', windowSize: 2 });

    expect(queueCleanMock).toHaveBeenNthCalledWith(1, 24 * 3600 * 1000, 1000, 'completed');
    expect(queueCleanMock).toHaveBeenNthCalledWith(2, 7 * 24 * 3600 * 1000, 1000, 'failed');
    expect(queueCleanMock.mock.invocationCallOrder[0]).toBeLessThan(
      queueGetJobMock.mock.invocationCallOrder[0]
    );
    expect(queueCleanMock.mock.invocationCallOrder[1]).toBeLessThan(
      queueGetJobMock.mock.invocationCallOrder[0]
    );
    expect(queueGetJobMock.mock.invocationCallOrder[0]).toBeLessThan(
      queueAddMock.mock.invocationCallOrder[0]
    );
  });

  it('loops queue.clean until a partial batch returns and caps runaway passes', async () => {
    const fullBatch = Array.from({ length: 1000 }, (_, i) => `job-${i}`);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // Completed takes 2 passes (1000 + 3); failed hits the 50-pass safety cap.
      queueCleanMock.mockImplementation((_grace: number, _limit: number, type: string) => {
        if (type === 'completed') {
          const completedCalls = queueCleanMock.mock.calls.filter(c => c[2] === 'completed').length;
          return Promise.resolve(completedCalls === 1 ? fullBatch : ['c1', 'c2', 'c3']);
        }
        return Promise.resolve(fullBatch);
      });

      await backfillFacts({ env: 'dev', windowSize: 2 });

      const completedCalls = queueCleanMock.mock.calls.filter(c => c[2] === 'completed').length;
      const failedCalls = queueCleanMock.mock.calls.filter(c => c[2] === 'failed').length;
      expect(completedCalls).toBe(2);
      expect(failedCalls).toBe(50);

      const output = logSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(output).toContain('completed=1003, failed=50000');
      expect(output).toContain('reached 50-pass clean cap for failed');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('skips already-present jobIds and reports counts by state (including prioritized) instead of counting them as enqueued', async () => {
    queryMock.mockReset();
    queryMock.mockResolvedValueOnce([
      row(MEM(1), P1, PERSONA_X),
      row(MEM(2), P1, PERSONA_X),
      row(MEM(3), P1, PERSONA_X),
    ]);

    const job1 = generateFactExtractionJobUuid('backfill', P1, [MEM(1)]);
    const job2 = generateFactExtractionJobUuid('backfill', P1, [MEM(2)]);
    const job3 = generateFactExtractionJobUuid('backfill', P1, [MEM(3)]);
    queueGetJobMock.mockImplementation((id: string) => {
      if (id === job1) {
        return Promise.resolve({ getState: vi.fn().mockResolvedValue('completed') });
      }
      if (id === job2) {
        return Promise.resolve({ getState: vi.fn().mockResolvedValue('prioritized') });
      }
      return Promise.resolve(undefined);
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await backfillFacts({ env: 'dev', windowSize: 1 });

      expect(queueAddMock).toHaveBeenCalledTimes(1);
      expect(queueAddMock).toHaveBeenCalledWith(
        JobType.FactExtraction,
        expect.objectContaining({ sourceMemoryIds: [MEM(3)] }),
        expect.objectContaining({ jobId: job3 })
      );

      const output = logSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(output).toContain('Enqueued 1 backfill windows');
      expect(output).toContain('Skipped 2 already-present jobId(s) (completed=1, prioritized=1)');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('warns with 0 enqueued when every window already exists on the queue', async () => {
    queueGetJobMock.mockResolvedValue({ getState: vi.fn().mockResolvedValue('waiting') });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await backfillFacts({ env: 'dev', windowSize: 2 });

      expect(queueAddMock).not.toHaveBeenCalled();
      const output = logSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(output).toContain('Enqueued 0 backfill windows');
      expect(output).toContain('Skipped 1 already-present jobId(s) (waiting=1)');
    } finally {
      logSpy.mockRestore();
    }
  });
});
