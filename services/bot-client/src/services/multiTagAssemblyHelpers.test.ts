/**
 * Colocated unit tests for multiTagAssemblyHelpers.ts — early-result buffering,
 * slot registration / rollback, submit-error synthesis, and shutdown pending-job
 * collection across live and still-assembling groups.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Message } from 'discord.js';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { RuntimeEntry, RuntimeSlot } from './multiTagCoordinatorHelpers.js';
import {
  applyEarlyResults,
  bufferEarlyResult,
  buildDuplicateSlotOutcome,
  buildSlotSubmissionErrorOutcome,
  cleanupUnpromotedAssembly,
  collectPendingJobIdsForShutdown,
  registerSubmittedSlot,
  type AssemblingGroup,
} from './multiTagAssemblyHelpers.js';

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => loggerMock,
}));

function buildPersonality(name: string): LoadedPersonality {
  return {
    id: `pid-${name}`,
    name,
    displayName: name,
    slug: name.toLowerCase(),
  } as unknown as LoadedPersonality;
}

function buildSlot(name: string, overrides: Partial<RuntimeSlot> = {}): RuntimeSlot {
  return {
    slotIndex: 0,
    personality: buildPersonality(name),
    personaId: `persona-${name}`,
    source: 'mention',
    isAutoResponse: false,
    jobId: `job-${name}`,
    status: 'pending',
    ...overrides,
  };
}

function buildEntry(overrides: Partial<RuntimeEntry> = {}): RuntimeEntry {
  return {
    groupId: 'group-1',
    sourceMessageId: 'msg-1',
    message: { id: 'msg-1', author: { id: 'user-1' } } as unknown as Message,
    channel: { id: 'channel-1' } as unknown as TypingChannel,
    guildId: 'guild-1',
    clientId: 'bot-1',
    userId: 'user-1',
    userMessageTime: new Date('2026-05-15T10:00:00Z'),
    userMessageContent: 'hi everyone',
    slots: [buildSlot('Alice')],
    createdAt: 1737900000000,
    timeoutHandle: setTimeout(() => undefined, 0),
    truncated: false,
    maxTags: 5,
    ...overrides,
  };
}

describe('multiTagAssemblyHelpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('applyEarlyResults transitions only pending slots and returns count applied', () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, status: 'completed' }),
        buildSlot('Bob', { slotIndex: 1, status: 'pending' }),
        buildSlot('Carol', { slotIndex: 2, status: 'pending' }),
      ],
    });
    const earlyResults = new Map([
      ['job-Alice', { requestId: 'ra', success: true, content: 'ignored' }],
      ['job-Bob', { requestId: 'rb', success: true, content: 'Bob OK' }],
      ['job-Carol', { requestId: 'rc', success: false, error: 'boom' }],
    ]);

    const applied = applyEarlyResults(entry, earlyResults);

    expect(applied).toBe(2);
    expect(entry.slots[0].result).toBeUndefined();
    expect(entry.slots[1].status).toBe('completed');
    expect(entry.slots[1].result?.content).toBe('Bob OK');
    expect(entry.slots[2].status).toBe('errored');
    expect(entry.slots[2].result?.success).toBe(false);
    clearTimeout(entry.timeoutHandle);
  });

  it('bufferEarlyResult records first arrival, completes typing, and ignores duplicates', () => {
    const assembling: AssemblingGroup = {
      submittedJobIds: new Set(['job-A']),
      earlyResults: new Map(),
    };
    const jobTracker = { completeJob: vi.fn() };

    bufferEarlyResult(
      assembling,
      'job-A',
      'group-1',
      { requestId: 'r1', success: true, content: 'first' },
      jobTracker
    );
    bufferEarlyResult(
      assembling,
      'job-A',
      'group-1',
      { requestId: 'r2', success: true, content: 'dup' },
      jobTracker
    );

    expect(assembling.earlyResults.get('job-A')?.content).toBe('first');
    expect(jobTracker.completeJob).toHaveBeenCalledTimes(1);
    expect(jobTracker.completeJob).toHaveBeenCalledWith('job-A');
    expect(loggerMock.warn).toHaveBeenCalledOnce();
  });

  it('collectPendingJobIdsForShutdown collects pending live slots and unbuffered assembling jobs', () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, status: 'pending' }),
        buildSlot('Bob', { slotIndex: 1, status: 'completed' }),
      ],
    });
    const assembling: AssemblingGroup = {
      submittedJobIds: new Set(['job-C', 'job-D']),
      earlyResults: new Map([['job-D', { requestId: 'rd', success: true, content: 'done' }]]),
    };

    const pending = collectPendingJobIdsForShutdown([entry], [assembling]);

    expect(pending).toEqual(['job-Alice', 'job-C']);
  });

  it('registerSubmittedSlot tracks a coordinator-owned slot with sweepSilently', () => {
    const trackJob = vi.fn();

    registerSubmittedSlot({
      submitted: {
        kind: 'submitted' as const,
        jobId: 'job-A',
        trackingContext: { kind: 'message' as const, personaId: 'p1' } as never,
      },
      groupId: 'g1',
      assembling: { submittedJobIds: new Set(), earlyResults: new Map() },
      shuttingDown: false,
      jobToGroup: new Map(),
      jobTracker: { trackJob, isTracking: () => false },
      persistence: { markStale: vi.fn().mockResolvedValue(undefined) },
      onMarkedStale: vi.fn(),
    });

    expect(trackJob).toHaveBeenCalledWith('job-A', expect.any(Object), {
      skipOrderingRegistration: true,
      skipRecoveryPersistence: true,
      sweepSilently: true,
    });
  });

  it('registerSubmittedSlot registers ownership before trackJob, rolls back on throw, and marks stale when shuttingDown', () => {
    const jobToGroup = new Map<string, string>();
    const assembling: AssemblingGroup = { submittedJobIds: new Set(), earlyResults: new Map() };
    const markStale = vi.fn().mockResolvedValue(undefined);
    const onMarkedStale = vi.fn();
    const submitted = {
      kind: 'submitted' as const,
      jobId: 'job-A',
      trackingContext: {
        kind: 'message' as const,
        personaId: 'p1',
      } as never,
    };

    // Normal registration: owns job BEFORE trackJob runs.
    let ownedDuringTrack = false;
    const registered = registerSubmittedSlot({
      submitted,
      groupId: 'g1',
      assembling,
      shuttingDown: false,
      jobToGroup,
      jobTracker: {
        trackJob: () => {
          ownedDuringTrack = jobToGroup.get('job-A') === 'g1';
        },
        isTracking: () => false,
      },
      persistence: { markStale },
      onMarkedStale,
    });
    expect(registered).toBe('registered');
    expect(ownedDuringTrack).toBe(true);
    expect(assembling.submittedJobIds.has('job-A')).toBe(true);

    // Duplicate jobId already owned in jobToGroup: refuses overwrite and skips trackJob.
    const dupTrackJob = vi.fn();
    const duplicateAssembling: AssemblingGroup = {
      submittedJobIds: new Set(),
      earlyResults: new Map(),
    };
    const dupRegistered = registerSubmittedSlot({
      submitted,
      groupId: 'g2',
      assembling: duplicateAssembling,
      shuttingDown: false,
      jobToGroup,
      jobTracker: { trackJob: dupTrackJob, isTracking: () => true },
      persistence: { markStale },
      onMarkedStale,
    });
    expect(dupRegistered).toBe('duplicate');
    expect(jobToGroup.get('job-A')).toBe('g1');
    expect(duplicateAssembling.submittedJobIds.has('job-A')).toBe(false);
    expect(dupTrackJob).not.toHaveBeenCalled();
    expect(loggerMock.error).toHaveBeenCalledOnce();

    // Duplicate jobId already tracked in JobTracker (single-job path): refuses overwrite too.
    const trackedElsewhere = registerSubmittedSlot({
      submitted: { ...submitted, jobId: 'job-single' },
      groupId: 'g2',
      assembling: duplicateAssembling,
      shuttingDown: false,
      jobToGroup,
      jobTracker: { trackJob: dupTrackJob, isTracking: id => id === 'job-single' },
      persistence: { markStale },
      onMarkedStale,
    });
    expect(trackedElsewhere).toBe('duplicate');
    expect(jobToGroup.has('job-single')).toBe(false);
    expect(dupTrackJob).not.toHaveBeenCalled();

    // Rollback on trackJob throw.
    expect(() =>
      registerSubmittedSlot({
        submitted: { ...submitted, jobId: 'job-Err' },
        groupId: 'g1',
        assembling,
        shuttingDown: false,
        jobToGroup,
        jobTracker: {
          trackJob: () => {
            throw new Error('boom');
          },
        },
        persistence: { markStale },
        onMarkedStale,
      })
    ).toThrow('boom');
    expect(jobToGroup.has('job-Err')).toBe(false);
    expect(assembling.submittedJobIds.has('job-Err')).toBe(false);

    // Shutdown path: skips tracker/ownership and marks stale.
    const trackJob = vi.fn();
    const shutdownResult = registerSubmittedSlot({
      submitted: { ...submitted, jobId: 'job-B' },
      groupId: 'g1',
      assembling,
      shuttingDown: true,
      jobToGroup,
      jobTracker: { trackJob },
      persistence: { markStale },
      onMarkedStale,
    });
    expect(shutdownResult).toBe('shutting-down');
    expect(trackJob).not.toHaveBeenCalled();
    expect(jobToGroup.has('job-B')).toBe(false);
    expect(onMarkedStale).toHaveBeenCalledOnce();
    expect(markStale).toHaveBeenCalledWith('job-B');
  });

  it('buildSlotSubmissionErrorOutcome synthesizes a safe-literal UNKNOWN error outcome', () => {
    const personality = buildPersonality('Alice');
    const outcome = buildSlotSubmissionErrorOutcome(
      'msg-9',
      { personality, source: 'mention', isAutoResponse: false },
      new Error('sensitive internal message')
    );

    expect(outcome.kind).toBe('errored');
    expect(outcome.spec.success).toBe(false);
    expect(outcome.spec.error).toBe('Slot submission failed');
    expect(outcome.spec.errorInfo?.technicalMessage).toBe('Slot submission failed');
    expect(loggerMock.error).toHaveBeenCalledOnce();
  });

  it('buildDuplicateSlotOutcome builds a duplicate SlotOutcome and logs info', () => {
    const personality = buildPersonality('Alice');
    const outcome = buildDuplicateSlotOutcome(
      'msg-10',
      { personality, source: 'mention', isAutoResponse: false },
      'job-existing'
    );

    expect(outcome).toEqual({
      kind: 'duplicate',
      jobId: 'job-existing',
      personality,
    });
    expect(loggerMock.info).toHaveBeenCalledOnce();
  });

  it('cleanupUnpromotedAssembly clears assemblingGroups and owned jobToGroup entries, preserving other groups', () => {
    const assembling: AssemblingGroup = {
      submittedJobIds: new Set(['job-owned', 'job-other']),
      earlyResults: new Map(),
    };
    const assemblingGroups = new Map<string, AssemblingGroup>([['g1', assembling]]);
    const jobToGroup = new Map<string, string>([
      ['job-owned', 'g1'],
      ['job-other', 'g2'],
    ]);

    cleanupUnpromotedAssembly('g1', assembling, assemblingGroups, jobToGroup);

    expect(assemblingGroups.has('g1')).toBe(false);
    expect(jobToGroup.has('job-owned')).toBe(false);
    expect(jobToGroup.get('job-other')).toBe('g2');

    // Second call (already removed / promoted) is a no-op.
    jobToGroup.set('job-owned', 'g1');
    cleanupUnpromotedAssembly('g1', assembling, assemblingGroups, jobToGroup);
    expect(jobToGroup.get('job-owned')).toBe('g1');
  });
});
