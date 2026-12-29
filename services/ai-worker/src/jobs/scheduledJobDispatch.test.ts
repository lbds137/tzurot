/**
 * Tests for the scheduled-job dispatch table.
 *
 * Pins two invariants the module docstring claims: every `SCHEDULED_JOBS`
 * registry name has a handler (registry-vs-handler-keys parity), and each
 * handler calls exactly the mocked sweep it's supposed to — no other.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { JOB_SCHEDULE, SCHEDULED_JOBS } from '@tzurot/common-types/constants/scheduledJobs';
import {
  buildScheduledJobHandlers,
  dispatchScheduledJob,
  type ScheduledJobDeps,
} from './scheduledJobDispatch.js';
import { FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY } from './forgottenMemoryEraseGuard.js';
import type { PendingMemoryProcessor } from './PendingMemoryProcessor.js';
import type { NullVectorReembedder } from './NullVectorReembedder.js';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const mockCleanupDiagnosticLogs = vi.hoisted(() => vi.fn());
vi.mock('./CleanupDiagnosticLogs.js', () => ({
  cleanupDiagnosticLogs: mockCleanupDiagnosticLogs,
}));

const mockCleanupCommandEvents = vi.hoisted(() => vi.fn());
vi.mock('./CleanupCommandEvents.js', () => ({
  cleanupCommandEvents: mockCleanupCommandEvents,
}));

const mockCleanupJobResults = vi.hoisted(() => vi.fn());
vi.mock('./CleanupJobResults.js', () => ({
  cleanupJobResults: mockCleanupJobResults,
}));

const mockCleanupRedisJobResults = vi.hoisted(() => vi.fn());
vi.mock('./cleanupRedisJobResults.js', () => ({
  cleanupRedisJobResults: mockCleanupRedisJobResults,
}));

const mockCleanupStuckExportJobs = vi.hoisted(() => vi.fn());
vi.mock('./cleanupStuckExportJobs.js', () => ({
  cleanupStuckExportJobs: mockCleanupStuckExportJobs,
}));

const mockCleanupExpiredExports = vi.hoisted(() => vi.fn());
vi.mock('./cleanupExpiredExports.js', () => ({
  cleanupExpiredExports: mockCleanupExpiredExports,
}));

const mockCleanupNotificationsRetention = vi.hoisted(() => vi.fn());
vi.mock('./cleanupNotificationsRetention.js', () => ({
  cleanupNotificationsRetention: mockCleanupNotificationsRetention,
}));

const mockTriggerReleaseReconcile = vi.hoisted(() => vi.fn());
vi.mock('./releaseReconcile.js', () => ({
  triggerReleaseReconcile: mockTriggerReleaseReconcile,
}));

const mockTriggerSettleDeferredReposts = vi.hoisted(() => vi.fn());
vi.mock('./settleDeferredReposts.js', () => ({
  triggerSettleDeferredReposts: mockTriggerSettleDeferredReposts,
}));

const mockSweepRosterBlurbs = vi.hoisted(() => vi.fn());
vi.mock('./rosterBlurbSweep.js', () => ({
  sweepRosterBlurbs: mockSweepRosterBlurbs,
}));

const mockSweepRecentDaysDigests = vi.hoisted(() => vi.fn());
vi.mock('../services/recentDaysDigest/recentDaysDigestSweep.js', () => ({
  sweepRecentDaysDigests: mockSweepRecentDaysDigests,
}));

const mockSweepStaleRecentDaysDigests = vi.hoisted(() => vi.fn());
vi.mock('../services/recentDaysDigest/recentDaysDigestRetention.js', () => ({
  sweepStaleRecentDaysDigests: mockSweepStaleRecentDaysDigests,
}));

const mockCleanupOldHistory = vi.hoisted(() => vi.fn());
const mockCleanupSoftDeletedMessages = vi.hoisted(() => vi.fn());
const mockEraseForgottenMemories = vi.hoisted(() => vi.fn());
const mockCleanupExpiredErasedEntitySuppressions = vi.hoisted(() => vi.fn());
vi.mock('../services/extraction/erasedEntitySuppression.js', () => ({
  cleanupExpiredErasedEntitySuppressions: mockCleanupExpiredErasedEntitySuppressions,
}));
vi.mock('@tzurot/conversation-history', () => ({
  // A regular `function` (not an arrow) so it can be invoked with `new` —
  // returning an object from a constructor call overrides the bound `this`.
  ConversationRetentionService: vi.fn().mockImplementation(function () {
    return {
      cleanupOldHistory: mockCleanupOldHistory,
      cleanupSoftDeletedMessages: mockCleanupSoftDeletedMessages,
    };
  }),
  eraseForgottenMemories: mockEraseForgottenMemories,
}));

/** Every mocked sweep function, keyed by a readable label for iteration/reset. */
const ALL_SWEEP_MOCKS = {
  cleanupDiagnosticLogs: mockCleanupDiagnosticLogs,
  cleanupCommandEvents: mockCleanupCommandEvents,
  cleanupJobResults: mockCleanupJobResults,
  cleanupRedisJobResults: mockCleanupRedisJobResults,
  cleanupStuckExportJobs: mockCleanupStuckExportJobs,
  cleanupExpiredExports: mockCleanupExpiredExports,
  cleanupNotificationsRetention: mockCleanupNotificationsRetention,
  triggerReleaseReconcile: mockTriggerReleaseReconcile,
  triggerSettleDeferredReposts: mockTriggerSettleDeferredReposts,
  sweepRosterBlurbs: mockSweepRosterBlurbs,
  sweepRecentDaysDigests: mockSweepRecentDaysDigests,
  sweepStaleRecentDaysDigests: mockSweepStaleRecentDaysDigests,
  cleanupOldHistory: mockCleanupOldHistory,
  cleanupSoftDeletedMessages: mockCleanupSoftDeletedMessages,
} as const;

function buildDeps(overrides?: Partial<Pick<ScheduledJobDeps, 'forgottenMemoryEraseConfig'>>): {
  deps: ScheduledJobDeps;
  processPendingMemories: ReturnType<typeof vi.fn>;
  getStats: ReturnType<typeof vi.fn>;
  sweep: ReturnType<typeof vi.fn>;
  publishAlert: ReturnType<typeof vi.fn>;
} {
  const processPendingMemories = vi.fn();
  const getStats = vi.fn();
  const sweep = vi.fn();
  const publishAlert = vi.fn().mockResolvedValue(true);
  const deps: ScheduledJobDeps = {
    pendingMemoryProcessor: {
      processPendingMemories,
      getStats,
      deleteExpired: vi.fn().mockResolvedValue(0),
      getStuckStats: vi.fn().mockResolvedValue({ stuckCount: 0, oldestStuckCreatedAt: null }),
    } as unknown as PendingMemoryProcessor,
    prisma: {} as PrismaClient,
    aiQueue: { clean: vi.fn() },
    redis: { xtrim: vi.fn() },
    nullVectorReembedder: { sweep } as unknown as NullVectorReembedder,
    ownerAlerts: { publish: publishAlert },
    forgottenMemoryEraseConfig: overrides?.forgottenMemoryEraseConfig ?? {
      NODE_ENV: 'test',
      RAILWAY_ENVIRONMENT_NAME: undefined,
      FORGOTTEN_MEMORY_ERASE_ENABLED: false,
    },
  };
  return { deps, processPendingMemories, getStats, sweep, publishAlert };
}

describe('scheduledJobDispatch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const mock of Object.values(ALL_SWEEP_MOCKS)) {
      mock.mockReset();
    }
    mockEraseForgottenMemories.mockReset();
    mockCleanupExpiredErasedEntitySuppressions.mockReset();
    mockCleanupExpiredErasedEntitySuppressions.mockResolvedValue({ deletedCount: 0 });
    mockLogger.warn.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers exactly one handler per SCHEDULED_JOBS entry', () => {
    const { deps } = buildDeps();
    const handlers = buildScheduledJobHandlers(deps);
    expect(Object.keys(handlers).sort()).toEqual(Object.values(SCHEDULED_JOBS).sort());
    for (const { name } of JOB_SCHEDULE) {
      expect(handlers, `handler for ${name}`).toHaveProperty([name]);
    }
  });

  const wiringCases: {
    jobName: string;
    calledMock: keyof typeof ALL_SWEEP_MOCKS;
  }[] = [
    {
      jobName: SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS,
      calledMock: 'cleanupDiagnosticLogs',
    },
    {
      jobName: SCHEDULED_JOBS.CLEANUP_COMMAND_EVENTS,
      calledMock: 'cleanupCommandEvents',
    },
    {
      jobName: SCHEDULED_JOBS.CLEANUP_STUCK_EXPORTS,
      calledMock: 'cleanupStuckExportJobs',
    },
    {
      jobName: SCHEDULED_JOBS.CLEANUP_EXPIRED_EXPORTS,
      calledMock: 'cleanupExpiredExports',
    },
    {
      jobName: SCHEDULED_JOBS.CLEANUP_NOTIFICATIONS_RETENTION,
      calledMock: 'cleanupNotificationsRetention',
    },
    {
      jobName: SCHEDULED_JOBS.RELEASE_RECONCILE,
      calledMock: 'triggerReleaseReconcile',
    },
    {
      jobName: SCHEDULED_JOBS.ROSTER_BLURB_SWEEP,
      calledMock: 'sweepRosterBlurbs',
    },
    {
      jobName: SCHEDULED_JOBS.RECENT_DAYS_DIGEST_SWEEP,
      calledMock: 'sweepRecentDaysDigests',
    },
    {
      jobName: SCHEDULED_JOBS.RECENT_DAYS_DIGEST_RETENTION,
      calledMock: 'sweepStaleRecentDaysDigests',
    },
    {
      jobName: SCHEDULED_JOBS.SETTLE_DEFERRED_REPOSTS,
      calledMock: 'triggerSettleDeferredReposts',
    },
  ];

  it.each(wiringCases)(
    'dispatching $jobName calls only its own sweep',
    async ({ jobName, calledMock }) => {
      const built = buildDeps();
      const handlers = buildScheduledJobHandlers(built.deps);

      await dispatchScheduledJob(handlers, jobName);

      for (const [label, mock] of Object.entries(ALL_SWEEP_MOCKS)) {
        if (label === calledMock) {
          expect(mock).toHaveBeenCalledTimes(1);
          if (
            calledMock === 'triggerReleaseReconcile' ||
            calledMock === 'triggerSettleDeferredReposts'
          ) {
            expect(mock).toHaveBeenCalledWith();
          } else {
            expect(mock).toHaveBeenCalledWith(built.deps.prisma);
          }
        } else {
          expect(mock).not.toHaveBeenCalled();
        }
      }
      expect(built.processPendingMemories).not.toHaveBeenCalled();
      expect(built.getStats).not.toHaveBeenCalled();
      expect(built.sweep).not.toHaveBeenCalled();
    }
  );

  it('cleanup-job-results handler runs both Postgres and Redis sweeps and merges the result', async () => {
    const built = buildDeps();
    const dbResult = { deletedCount: 2, undeliveredCount: 1, durationMs: 5 };
    const redisResult = {
      streamTrimmed: 3,
      completedCleaned: 1,
      failedCleaned: 4,
      completedHitPassCap: false,
      failedHitPassCap: false,
    };
    mockCleanupJobResults.mockResolvedValue(dbResult);
    mockCleanupRedisJobResults.mockResolvedValue(redisResult);
    const handlers = buildScheduledJobHandlers(built.deps);

    const result = await dispatchScheduledJob(handlers, SCHEDULED_JOBS.CLEANUP_JOB_RESULTS);

    expect(mockCleanupJobResults).toHaveBeenCalledTimes(1);
    expect(mockCleanupJobResults).toHaveBeenCalledWith(built.deps.prisma);
    expect(mockCleanupRedisJobResults).toHaveBeenCalledTimes(1);
    expect(mockCleanupRedisJobResults).toHaveBeenCalledWith(built.deps.aiQueue, built.deps.redis);
    expect(result).toEqual({ ...dbResult, redis: redisResult });
    for (const [label, mock] of Object.entries(ALL_SWEEP_MOCKS)) {
      if (label === 'cleanupJobResults' || label === 'cleanupRedisJobResults') {
        continue;
      }
      expect(mock).not.toHaveBeenCalled();
    }
    expect(built.processPendingMemories).not.toHaveBeenCalled();
    expect(built.getStats).not.toHaveBeenCalled();
    expect(built.sweep).not.toHaveBeenCalled();
  });

  it('pending-memories handler runs the sweep (delete, retry, backlog, stuck) and merges the result', async () => {
    const built = buildDeps();
    built.processPendingMemories.mockResolvedValue({ processed: 3, succeeded: 2 });
    built.getStats.mockResolvedValue({ total: 5 });
    const handlers = buildScheduledJobHandlers(built.deps);

    const result = await dispatchScheduledJob(handlers, SCHEDULED_JOBS.PROCESS_PENDING_MEMORIES);

    expect(built.processPendingMemories).toHaveBeenCalledTimes(1);
    expect(built.getStats).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      processed: 3,
      succeeded: 2,
      backlog: { total: 5 },
      deleted: 0,
      stuckCount: 0,
    });
    for (const mock of Object.values(ALL_SWEEP_MOCKS)) {
      expect(mock).not.toHaveBeenCalled();
    }
    expect(built.sweep).not.toHaveBeenCalled();
  });

  it('reembed-null-vectors handler calls nullVectorReembedder.sweep and only that seam', async () => {
    const built = buildDeps();
    built.sweep.mockResolvedValue({ reembedded: 1 });
    const handlers = buildScheduledJobHandlers(built.deps);

    const result = await dispatchScheduledJob(handlers, SCHEDULED_JOBS.REEMBED_NULL_VECTORS);

    expect(built.sweep).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ reembedded: 1 });
    expect(built.processPendingMemories).not.toHaveBeenCalled();
    expect(built.getStats).not.toHaveBeenCalled();
    for (const mock of Object.values(ALL_SWEEP_MOCKS)) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('conversation-retention handler calls both retention methods and merges the result', async () => {
    const built = buildDeps();
    mockCleanupOldHistory.mockResolvedValue(7);
    mockCleanupSoftDeletedMessages.mockResolvedValue(2);
    mockEraseForgottenMemories.mockResolvedValue({ enabled: false, due: 3, erased: 0 });
    const handlers = buildScheduledJobHandlers(built.deps);

    const result = await dispatchScheduledJob(
      handlers,
      SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION
    );

    expect(mockCleanupOldHistory).toHaveBeenCalledTimes(1);
    expect(mockCleanupSoftDeletedMessages).toHaveBeenCalledTimes(1);
    expect(mockCleanupExpiredErasedEntitySuppressions).toHaveBeenCalledWith(built.deps.prisma);
    expect(result).toEqual({
      oldHistory: 7,
      softDeleted: 2,
      forgottenMemories: { enabled: false, due: 3, erased: 0 },
      erasedEntitySuppressions: { deletedCount: 0 },
    });
    for (const [label, mock] of Object.entries(ALL_SWEEP_MOCKS)) {
      if (label === 'cleanupOldHistory' || label === 'cleanupSoftDeletedMessages') {
        continue;
      }
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('passes the forgotten-memory switch from config to the erase, with the 30-day window', async () => {
    const built = buildDeps({
      forgottenMemoryEraseConfig: {
        NODE_ENV: 'test',
        RAILWAY_ENVIRONMENT_NAME: undefined,
        FORGOTTEN_MEMORY_ERASE_ENABLED: true,
      },
    });
    mockCleanupOldHistory.mockResolvedValue(0);
    mockCleanupSoftDeletedMessages.mockResolvedValue(0);
    mockEraseForgottenMemories.mockResolvedValue({ enabled: true, due: 5, erased: 5 });
    const handlers = buildScheduledJobHandlers(built.deps);

    const result = await dispatchScheduledJob(
      handlers,
      SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION
    );

    expect(mockEraseForgottenMemories).toHaveBeenCalledWith(built.deps.prisma, {
      enabled: true,
      daysToKeep: 30,
    });
    expect(result).toMatchObject({ forgottenMemories: { enabled: true, due: 5, erased: 5 } });
  });

  it('alerts the owner during conversation retention when production has forgotten-memory erasure off', async () => {
    const built = buildDeps({
      forgottenMemoryEraseConfig: {
        NODE_ENV: 'production',
        RAILWAY_ENVIRONMENT_NAME: 'production',
        FORGOTTEN_MEMORY_ERASE_ENABLED: false,
      },
    });
    mockCleanupOldHistory.mockResolvedValue(0);
    mockCleanupSoftDeletedMessages.mockResolvedValue(0);
    mockEraseForgottenMemories.mockResolvedValue({ enabled: false, due: 2, erased: 0 });
    const handlers = buildScheduledJobHandlers(built.deps);

    await dispatchScheduledJob(handlers, SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION);

    expect(built.publishAlert).toHaveBeenCalledTimes(1);
    expect(built.publishAlert).toHaveBeenCalledWith(
      expect.objectContaining({ alertKey: FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY })
    );
    expect(mockEraseForgottenMemories).toHaveBeenCalledWith(built.deps.prisma, {
      enabled: false,
      daysToKeep: 30,
    });
  });

  it('stays quiet during conversation retention in development when forgotten-memory erasure is off', async () => {
    const built = buildDeps({
      forgottenMemoryEraseConfig: {
        NODE_ENV: 'development',
        RAILWAY_ENVIRONMENT_NAME: 'development',
        FORGOTTEN_MEMORY_ERASE_ENABLED: false,
      },
    });
    mockCleanupOldHistory.mockResolvedValue(0);
    mockCleanupSoftDeletedMessages.mockResolvedValue(0);
    mockEraseForgottenMemories.mockResolvedValue({ enabled: false, due: 0, erased: 0 });
    const handlers = buildScheduledJobHandlers(built.deps);

    await dispatchScheduledJob(handlers, SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION);

    expect(built.publishAlert).not.toHaveBeenCalled();
  });

  it('stays quiet during conversation retention in production when forgotten-memory erasure is on', async () => {
    const built = buildDeps({
      forgottenMemoryEraseConfig: {
        NODE_ENV: 'production',
        RAILWAY_ENVIRONMENT_NAME: 'production',
        FORGOTTEN_MEMORY_ERASE_ENABLED: true,
      },
    });
    mockCleanupOldHistory.mockResolvedValue(0);
    mockCleanupSoftDeletedMessages.mockResolvedValue(0);
    mockEraseForgottenMemories.mockResolvedValue({ enabled: true, due: 1, erased: 1 });
    const handlers = buildScheduledJobHandlers(built.deps);

    await dispatchScheduledJob(handlers, SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION);

    expect(built.publishAlert).not.toHaveBeenCalled();
  });

  it('rejects the job when the erase fails', async () => {
    const built = buildDeps();
    mockCleanupOldHistory.mockResolvedValue(0);
    mockCleanupSoftDeletedMessages.mockResolvedValue(0);
    mockEraseForgottenMemories.mockRejectedValue(new Error('db down'));
    const handlers = buildScheduledJobHandlers(built.deps);

    await expect(
      dispatchScheduledJob(handlers, SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION)
    ).rejects.toThrow('db down');
  });

  it('resolves null and logs a warning for an unknown job name', async () => {
    const { deps } = buildDeps();
    const handlers = buildScheduledJobHandlers(deps);

    const result = await dispatchScheduledJob(handlers, 'no-such-job');

    expect(result).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { jobName: 'no-such-job' },
      'Scheduled job has no handler'
    );
  });

  it('dispatch resolves the handler-returned value for a known job (name -> handler -> sweep seam)', async () => {
    const built = buildDeps();
    mockCleanupCommandEvents.mockResolvedValue({ deleted: 42 });
    const handlers = buildScheduledJobHandlers(built.deps);

    const result = await dispatchScheduledJob(handlers, SCHEDULED_JOBS.CLEANUP_COMMAND_EVENTS);

    expect(result).toEqual({ deleted: 42 });
  });
});
