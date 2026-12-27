/**
 * JobTracker Unit Tests
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import { JobTracker, type PendingJobContext, type TrackedJobRecorder } from './JobTracker.js';

const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => loggerMock };
});

// Helper to create mock context. `trackJob` reads the channel from
// `context.channel`, so tests passing a channel mock with `sendTyping` need
// to inject it here.
function createMockContext(channel?: TypingChannel): PendingJobContext {
  return {
    kind: 'message',
    channel: channel ?? ({ id: 'channel-123' } as TypingChannel),
    guildId: 'guild-123',
    clientId: 'bot-client-id',
    userMessageTime: new Date(),
    message: { id: 'msg-123' } as any,
    personality: { id: 'pers-123', displayName: 'Test' } as any,
    personaId: 'persona-123',
    userMessageContent: 'test message',
  };
}

// Minimal channel that satisfies the typing-indicator loop `trackJob` arms.
// Tests that don't assert on typing still need it, since `trackJob` sends an
// initial indicator synchronously.
function createTypingChannel(id = 'channel-123'): TypingChannel {
  return { id, sendTyping: vi.fn().mockResolvedValue(undefined) } as unknown as TypingChannel;
}

describe('JobTracker', () => {
  let jobTracker: JobTracker;

  beforeEach(() => {
    vi.useFakeTimers();
    jobTracker = new JobTracker();
  });

  afterEach(() => {
    jobTracker.cleanup();
    vi.restoreAllMocks();
  });

  describe('trackJob', () => {
    it('should track a new job and start typing indicator', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Initial typing should be sent immediately
      await vi.advanceTimersByTimeAsync(0);
      expect(mockChannel.sendTyping).toHaveBeenCalledTimes(1);

      // Typing should refresh every 8 seconds
      await vi.advanceTimersByTimeAsync(8000);
      expect(mockChannel.sendTyping).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(8000);
      expect(mockChannel.sendTyping).toHaveBeenCalledTimes(3);
    });

    it('should handle sendTyping errors gracefully', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockRejectedValue(new Error('Channel deleted')),
      } as any;

      // Should not throw
      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Wait for initial typing
      await vi.advanceTimersByTimeAsync(0);

      // Should still be tracking
      const channel = jobTracker.completeJob('job-123');
      expect(channel).toBe(mockChannel);
    });
  });

  describe('completeJob', () => {
    it('should return channel and stop typing indicator', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Initial typing sent
      await vi.advanceTimersByTimeAsync(0);
      expect(mockChannel.sendTyping).toHaveBeenCalledTimes(1);

      // Complete the job
      const channel = jobTracker.completeJob('job-123');
      expect(channel).toBe(mockChannel);

      // Typing should stop
      await vi.advanceTimersByTimeAsync(8000);
      expect(mockChannel.sendTyping).toHaveBeenCalledTimes(1); // No more calls
    });

    it('should return null for unknown job', () => {
      const channel = jobTracker.completeJob('unknown-job');
      expect(channel).toBeNull();
    });

    it('should allow completing same job multiple times (idempotent)', () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      const channel1 = jobTracker.completeJob('job-123');
      expect(channel1).toBe(mockChannel);

      const channel2 = jobTracker.completeJob('job-123');
      expect(channel2).toBeNull(); // Already completed
    });
  });

  describe('cleanup', () => {
    it('should clear all typing intervals', async () => {
      const mockChannel1 = {
        id: 'channel-1',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const mockChannel2 = {
        id: 'channel-2',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-1', createMockContext(mockChannel1));
      jobTracker.trackJob('job-2', createMockContext(mockChannel2));

      // Initial typing for both
      await vi.advanceTimersByTimeAsync(0);
      expect(mockChannel1.sendTyping).toHaveBeenCalledTimes(1);
      expect(mockChannel2.sendTyping).toHaveBeenCalledTimes(1);

      // Cleanup
      jobTracker.cleanup();

      // No more typing after cleanup
      await vi.advanceTimersByTimeAsync(8000);
      expect(mockChannel1.sendTyping).toHaveBeenCalledTimes(1);
      expect(mockChannel2.sendTyping).toHaveBeenCalledTimes(1);
    });
  });

  describe('Taking-longer notification (5 min)', () => {
    it('should send notification once the job exceeds TAKING_LONGER_NOTIFY_MS (5 min)', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue({ id: 'notif-1', delete: vi.fn() }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));
      await vi.advanceTimersByTimeAsync(0);

      // Before 5 min: no notification yet
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000 + 56 * 1000); // 4:56
      expect(mockChannel.send).not.toHaveBeenCalled();

      // Past 5 min: notification fires on next interval tick
      await vi.advanceTimersByTimeAsync(16 * 1000); // -> ~5:12
      expect(mockChannel.send).toHaveBeenCalledWith(
        expect.stringContaining('⏱️ This is taking longer than expected')
      );

      // Typing should STILL be firing (typing cutoff is 10 min, decoupled now)
      const typingCallsAfterNotify = mockChannel.sendTyping.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(mockChannel.sendTyping.mock.calls.length).toBeGreaterThan(typingCallsAfterNotify);

      // Job still tracked
      expect(jobTracker.isTracking('job-123')).toBe(true);
    });

    it('should not re-send the notification on subsequent interval ticks', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue({ id: 'notif-1', delete: vi.fn() }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Advance past 5 min plus several additional ticks
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

      expect(mockChannel.send).toHaveBeenCalledTimes(1);
    });

    it('should handle notification send failures gracefully', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockRejectedValue(new Error('Channel deleted')),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 16 * 1000);

      expect(mockChannel.send).toHaveBeenCalled();
      expect(jobTracker.isTracking('job-123')).toBe(true); // not unregistered
    });

    it('should delete the notification message on job completion', async () => {
      const deleteMock = vi.fn().mockResolvedValue(undefined);
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue({ id: 'notif-1', delete: deleteMock }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Trigger notification
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 16 * 1000);
      expect(mockChannel.send).toHaveBeenCalledTimes(1);

      // Complete the job — the "taking longer" message should be deleted
      jobTracker.completeJob('job-123');
      expect(deleteMock).toHaveBeenCalledTimes(1);
    });

    it('should swallow delete failures on completion (Discord 404/429 safe)', async () => {
      const deleteMock = vi.fn().mockRejectedValue(new Error('Unknown Message'));
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue({ id: 'notif-1', delete: deleteMock }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 16 * 1000);

      // Must not throw — delete failure is silent-swallow per design
      expect(() => jobTracker.completeJob('job-123')).not.toThrow();
      expect(deleteMock).toHaveBeenCalled();
    });

    it('should not attempt delete when notification was never sent', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn(),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));
      // Complete quickly — no notification should have fired
      await vi.advanceTimersByTimeAsync(30 * 1000);

      jobTracker.completeJob('job-123');
      expect(mockChannel.send).not.toHaveBeenCalled();
    });

    it('should delete the notification immediately if job completes during the send', async () => {
      // Race-condition guard: between `tracked.notificationSent = true` and
      // `tracked.takingLongerMessage = notification` there's an `await` on
      // `channel.send()`. If completeJob fires during that window, the job
      // is removed from activeJobs but takingLongerMessage is still
      // undefined, so completeJob skips the delete. Without the race guard
      // in trackJob, the notification would leak.
      const deleteMock = vi.fn().mockResolvedValue(undefined);
      let resolveSend: (msg: unknown) => void = () => {};
      const pendingSend = new Promise(resolve => {
        resolveSend = resolve;
      });
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockReturnValue(pendingSend),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Advance past 5 min — notification send is fired but still pending.
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 16 * 1000);
      expect(mockChannel.send).toHaveBeenCalledTimes(1);

      // While the send is in flight, complete the job. completeJob reads
      // takingLongerMessage === undefined and does not delete anything.
      jobTracker.completeJob('job-123');
      expect(deleteMock).not.toHaveBeenCalled();

      // Now resolve the pending send. The interval callback detects that the
      // job is no longer tracked and must delete the now-orphaned notification
      // directly.
      resolveSend({ id: 'notif-1', delete: deleteMock });
      await vi.advanceTimersByTimeAsync(0); // flush microtasks

      expect(deleteMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('Typing indicator cutoff (10 min)', () => {
    it('should stop typing after TYPING_INDICATOR_TIMEOUT_MS, keep job tracked', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue({ id: 'notif-1', delete: vi.fn() }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Advance past 10 min typing cutoff
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 16 * 1000);

      const typingCallsAfterCutoff = mockChannel.sendTyping.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * 1000);

      // Typing stopped — no new calls
      expect(mockChannel.sendTyping).toHaveBeenCalledTimes(typingCallsAfterCutoff);
      // Job still tracked for result delivery
      expect(jobTracker.isTracking('job-123')).toBe(true);
    });
  });

  describe('Orphan sweep (grace period past typing cutoff)', () => {
    it('should release the tracker if the result never arrives past grace period', async () => {
      // Capture the notification-delete mock so we can assert that the full
      // cleanup chain fires when the orphan sweep closes the tracker:
      // 5 min → taking-longer notification sent
      // 10 min + 16s → typing cutoff, orphan sweep armed
      // 40 min + 16s → sweep fires → completeJob → notification.delete()
      const deleteMock = vi.fn().mockResolvedValue(undefined);
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue({ id: 'notif-1', delete: deleteMock }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Advance just past the typing cutoff — orphan sweep is armed here.
      // +16s = 2 typing-interval (8s) ticks past the 10-min cutoff so the
      // interval callback actually fires and runs the cutoff branch.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 16 * 1000);
      expect(jobTracker.isTracking('job-123')).toBe(true);
      // Taking-longer notification sent at the 5-min tick (before cutoff)
      expect(mockChannel.send).toHaveBeenCalledTimes(1);

      // Advance another 29 min — still inside grace period, job still tracked.
      await vi.advanceTimersByTimeAsync(29 * 60 * 1000);
      expect(jobTracker.isTracking('job-123')).toBe(true);

      // Advance past the 30-min grace period — sweep fires, tracker released,
      // and the taking-longer notification is cleaned up as part of completeJob.
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      expect(jobTracker.isTracking('job-123')).toBe(false);
      expect(deleteMock).toHaveBeenCalledTimes(1);
    });

    it('hands a swept reroll slot to the orphan handler so its guard can be released', async () => {
      const onRerollOrphaned = vi.fn();
      const tracker = new JobTracker(undefined, undefined, onRerollOrphaned);
      const rerollContext = {
        ...createMockContext(createTypingChannel()),
        kind: 'reroll',
        rowId: 'row-1',
        attemptId: 'attempt-1',
      } as unknown as PendingJobContext;

      tracker.trackJob('job-reroll', rerollContext);
      await vi.advanceTimersByTimeAsync(41 * 60 * 1000);

      expect(tracker.isTracking('job-reroll')).toBe(false);
      expect(onRerollOrphaned).toHaveBeenCalledWith(rerollContext);
      tracker.cleanup();
    });

    it('does not call the reroll orphan handler for other kinds', async () => {
      const onRerollOrphaned = vi.fn();
      const tracker = new JobTracker(undefined, undefined, onRerollOrphaned);

      tracker.trackJob('job-msg', createMockContext(createTypingChannel()));
      await vi.advanceTimersByTimeAsync(41 * 60 * 1000);

      expect(onRerollOrphaned).not.toHaveBeenCalled();
      tracker.cleanup();
    });

    it('should not fire if the job completes normally before grace period', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi
          .fn()
          .mockResolvedValue({ id: 'notif-1', delete: vi.fn().mockResolvedValue(undefined) }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Advance past typing cutoff so the sweep is armed.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 16 * 1000);
      expect(jobTracker.isTracking('job-123')).toBe(true);

      // Result lands 15 min later (inside grace period).
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      const channel = jobTracker.completeJob('job-123');
      expect(channel).toBe(mockChannel);
      expect(jobTracker.isTracking('job-123')).toBe(false);

      // Advance past when the sweep would have fired — must not re-invoke
      // completeJob or warn. Re-completing an unknown job would return null,
      // so this primarily guards against the sweep timer firing with stale
      // closure state.
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(jobTracker.isTracking('job-123')).toBe(false);
    });

    it('bounds a recovered job by its ORIGINAL clock, not a fresh grace period', async () => {
      // A job re-adopted after a restart is already past the typing cutoff,
      // so the cutoff branch runs on its FIRST interval tick and arms the
      // sweep there. A flat 30-min grace period measured from that moment
      // would give a 35-min-old job a ~65-min total slot lifetime, past the
      // 40-min ceiling (TRACKED_JOB_MAX_LIFETIME_MS) the tracker documents.
      // The sweep must instead fire at startTime + 40 min — 5 min from here.
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi
          .fn()
          .mockResolvedValue({ id: 'notif-1', delete: vi.fn().mockResolvedValue(undefined) }),
      } as any;

      jobTracker.trackJob('job-recovered', createMockContext(mockChannel), {
        startTime: Date.now() - 35 * 60 * 1000,
      });

      // One typing-interval tick: age (35 min) already exceeds the 10-min
      // typing cutoff, so this tick arms the sweep.
      await vi.advanceTimersByTimeAsync(8000);
      await vi.advanceTimersByTimeAsync(0); // flush the notification send's microtasks
      expect(jobTracker.isTracking('job-recovered')).toBe(true);

      // Stop just short of the original-clock ceiling — still tracked.
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000 + 30 * 1000);
      expect(jobTracker.isTracking('job-recovered')).toBe(true);

      // Cross it. Under a flat grace period the job would remain tracked
      // here (and for another ~25 min), so this assertion is what pins the
      // delay to the original clock.
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(jobTracker.isTracking('job-recovered')).toBe(false);
    });

    it('should clear pending orphan sweeps on cleanup()', async () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi
          .fn()
          .mockResolvedValue({ id: 'notif-1', delete: vi.fn().mockResolvedValue(undefined) }),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      // Arm the sweep by passing typing cutoff.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 16 * 1000);
      expect(jobTracker.isTracking('job-123')).toBe(true);

      // Shutdown clears everything, including the pending sweep.
      jobTracker.cleanup();
      expect(jobTracker.isTracking('job-123')).toBe(false);

      // Advancing past the sweep's scheduled fire time must not re-invoke
      // any side effects — the timer was cleared.
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(jobTracker.isTracking('job-123')).toBe(false);
    });
  });

  describe('Orphan sweep with an orphan handler', () => {
    const PAST_SWEEP_MS = 41 * 60 * 1000;

    function contextOfKind(kind: 'message' | 'slash' | 'reroll'): PendingJobContext {
      return {
        ...createMockContext(createTypingChannel()),
        kind,
      } as unknown as PendingJobContext;
    }

    beforeEach(() => {
      loggerMock.warn.mockClear();
    });

    it.each(['message', 'slash'] as const)(
      'calls the handler for a swept %s slot while it is still tracked',
      async kind => {
        let trackedAtCall: boolean | undefined;
        const handler = vi.fn(async (jobId: string) => {
          trackedAtCall = jobTracker.isTracking(jobId);
        });
        jobTracker.setOrphanHandler(handler);

        jobTracker.trackJob('job-orphan', contextOfKind(kind));
        await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

        expect(handler).toHaveBeenCalledTimes(1);
        expect(handler).toHaveBeenCalledWith('job-orphan');
        expect(trackedAtCall).toBe(true);
      }
    );

    it('keeps the slot when the handler resolves without completing it', async () => {
      jobTracker.setOrphanHandler(vi.fn().mockResolvedValue(undefined));

      jobTracker.trackJob('job-buffered', contextOfKind('message'));
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

      expect(jobTracker.isTracking('job-buffered')).toBe(true);
    });

    it('releases the slot and logs when the handler rejects', async () => {
      const err = new Error('boom');
      jobTracker.setOrphanHandler(vi.fn().mockRejectedValue(err));

      jobTracker.trackJob('job-reject', contextOfKind('message'));
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

      expect(jobTracker.isTracking('job-reject')).toBe(false);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        { err, jobId: 'job-reject', channelId: 'channel-123' },
        'Orphan handler failed'
      );
    });

    it('releases the slot when the handler throws synchronously', async () => {
      jobTracker.setOrphanHandler(() => {
        throw new Error('sync boom');
      });

      jobTracker.trackJob('job-throw', contextOfKind('slash'));
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

      expect(jobTracker.isTracking('job-throw')).toBe(false);
    });

    it('leaves a newer entry alone when the handler for an earlier one rejects', async () => {
      let rejectHandler: (err: Error) => void = () => undefined;
      jobTracker.setOrphanHandler(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectHandler = reject;
          })
      );

      jobTracker.trackJob('job-again', contextOfKind('message'));
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);
      jobTracker.completeJob('job-again');
      jobTracker.trackJob('job-again', contextOfKind('message'));
      rejectHandler(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(0);

      expect(jobTracker.isTracking('job-again')).toBe(true);
    });

    it('releases a sweepSilently slot without calling the handler', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      jobTracker.setOrphanHandler(handler);

      jobTracker.trackJob('job-silent', contextOfKind('message'), { sweepSilently: true });
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

      expect(jobTracker.isTracking('job-silent')).toBe(false);
      expect(handler).not.toHaveBeenCalled();
    });

    it('sends a reroll slot only to the reroll handler', async () => {
      const onRerollOrphaned = vi.fn();
      const handler = vi.fn().mockResolvedValue(undefined);
      const tracker = new JobTracker(undefined, undefined, onRerollOrphaned);
      tracker.setOrphanHandler(handler);
      const context = contextOfKind('reroll');

      tracker.trackJob('job-reroll', context);
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

      expect(onRerollOrphaned).toHaveBeenCalledWith(context);
      expect(handler).not.toHaveBeenCalled();
      expect(tracker.isTracking('job-reroll')).toBe(false);
      tracker.cleanup();
    });

    it('drainOrphanHandlers returns true immediately when idle', async () => {
      await expect(jobTracker.drainOrphanHandlers(100)).resolves.toBe(true);
    });

    it('drainOrphanHandlers waits for in-flight handlers and returns true when they settle', async () => {
      let resolveHandler: () => void = () => undefined;
      jobTracker.setOrphanHandler(
        () =>
          new Promise<void>(resolve => {
            resolveHandler = resolve;
          })
      );

      jobTracker.trackJob('job-drain-ok', contextOfKind('message'));
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

      let settled: boolean | undefined;
      const drainPromise = jobTracker.drainOrphanHandlers(500).then(result => {
        settled = result;
        return result;
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBeUndefined();

      resolveHandler();
      await expect(drainPromise).resolves.toBe(true);
    });

    it('drainOrphanHandlers returns false on timeout and cleans up after late settlement', async () => {
      let resolveHandler: () => void = () => undefined;
      jobTracker.setOrphanHandler(
        () =>
          new Promise<void>(resolve => {
            resolveHandler = resolve;
          })
      );

      jobTracker.trackJob('job-drain-timeout', contextOfKind('message'));
      await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

      const drainPromise = jobTracker.drainOrphanHandlers(500);
      await vi.advanceTimersByTimeAsync(500);
      await expect(drainPromise).resolves.toBe(false);

      resolveHandler();
      await vi.advanceTimersByTimeAsync(0);
      await expect(jobTracker.drainOrphanHandlers(10)).resolves.toBe(true);
    });
  });

  describe('isTracking', () => {
    it('should return true for tracked jobs', () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      expect(jobTracker.isTracking('job-123')).toBe(false);

      jobTracker.trackJob('job-123', createMockContext(mockChannel));

      expect(jobTracker.isTracking('job-123')).toBe(true);
    });

    it('should return false after job completion', () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));
      expect(jobTracker.isTracking('job-123')).toBe(true);

      jobTracker.completeJob('job-123');
      expect(jobTracker.isTracking('job-123')).toBe(false);
    });
  });

  describe('getContext', () => {
    it('should return context for tracked jobs', () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const context = createMockContext(mockChannel);
      jobTracker.trackJob('job-123', context);

      const retrieved = jobTracker.getContext('job-123');
      expect(retrieved).toBe(context);
      expect(retrieved?.personaId).toBe('persona-123');
    });

    it('should return null for untracked jobs', () => {
      const context = jobTracker.getContext('unknown-job');
      expect(context).toBeNull();
    });

    it('should return null after job completion', () => {
      const mockChannel = {
        id: 'channel-123',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-123', createMockContext(mockChannel));
      jobTracker.completeJob('job-123');

      const context = jobTracker.getContext('job-123');
      expect(context).toBeNull();
    });
  });

  describe('getStats', () => {
    it('should return zero stats when no jobs tracked', () => {
      const stats = jobTracker.getStats();

      expect(stats.activeJobs).toBe(0);
      expect(stats.oldestJobAge).toBeNull();
    });

    it('should return correct active job count', async () => {
      const mockChannel1 = {
        id: 'channel-1',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const mockChannel2 = {
        id: 'channel-2',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-1', createMockContext(mockChannel1));

      await vi.advanceTimersByTimeAsync(100);

      jobTracker.trackJob('job-2', createMockContext(mockChannel2));

      const stats = jobTracker.getStats();
      expect(stats.activeJobs).toBe(2);
    });

    it('should calculate oldest job age correctly', async () => {
      const mockChannel = {
        id: 'channel-1',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-1', createMockContext(mockChannel));

      // Advance 5 minutes
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

      const stats = jobTracker.getStats();
      expect(stats.activeJobs).toBe(1);
      expect(stats.oldestJobAge).toBeGreaterThanOrEqual(5 * 60 * 1000);
      expect(stats.oldestJobAge).toBeLessThan(5 * 60 * 1000 + 1000);
    });

    it('should track oldest job when multiple jobs exist', async () => {
      const mockChannel1 = {
        id: 'channel-1',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const mockChannel2 = {
        id: 'channel-2',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      // Start first job
      jobTracker.trackJob('job-1', createMockContext(mockChannel1));

      // Wait 3 minutes
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000);

      // Start second job
      jobTracker.trackJob('job-2', createMockContext(mockChannel2));

      // Wait another 2 minutes
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

      const stats = jobTracker.getStats();
      expect(stats.activeJobs).toBe(2);
      // Oldest job (job-1) should be ~5 minutes old
      expect(stats.oldestJobAge).toBeGreaterThanOrEqual(5 * 60 * 1000);
      expect(stats.oldestJobAge).toBeLessThan(5 * 60 * 1000 + 1000);
    });

    it('should update stats after job completion', async () => {
      const mockChannel1 = {
        id: 'channel-1',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const mockChannel2 = {
        id: 'channel-2',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      jobTracker.trackJob('job-1', createMockContext(mockChannel1));
      jobTracker.trackJob('job-2', createMockContext(mockChannel2));

      expect(jobTracker.getStats().activeJobs).toBe(2);

      jobTracker.completeJob('job-1');

      expect(jobTracker.getStats().activeJobs).toBe(1);

      jobTracker.completeJob('job-2');

      const stats = jobTracker.getStats();
      expect(stats.activeJobs).toBe(0);
      expect(stats.oldestJobAge).toBeNull();
    });
  });

  describe('Re-tracking same jobId', () => {
    it('logs the refusal at warn', () => {
      loggerMock.warn.mockClear();
      loggerMock.error.mockClear();

      jobTracker.trackJob('job-123', createMockContext(createTypingChannel()));
      jobTracker.trackJob('job-123', createMockContext(createTypingChannel()));

      expect(loggerMock.warn).toHaveBeenCalledWith(
        { jobId: 'job-123', channelId: 'channel-123' },
        'Job already tracked — keeping existing tracker entry'
      );
      expect(loggerMock.error).not.toHaveBeenCalled();
    });

    it('keeps the active tracker intact instead of replacing or clearing it', async () => {
      const mockChannel1 = {
        id: 'channel-1',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const mockChannel2 = {
        id: 'channel-2',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const orderingService = { registerJob: vi.fn() };
      const recorder: TrackedJobRecorder = { record: vi.fn(), forget: vi.fn() };
      const tracker = new JobTracker(orderingService as any, recorder);

      const context1 = createMockContext(mockChannel1);
      const context2 = { ...createMockContext(mockChannel2), personaId: 'different-persona' };

      // Track job first time
      tracker.trackJob('job-123', context1);

      await vi.advanceTimersByTimeAsync(0);
      expect(mockChannel1.sendTyping).toHaveBeenCalledTimes(1);

      // Re-tracking the same jobId must NOT clear or overwrite the active entry
      tracker.trackJob('job-123', context2);

      // Original channel keeps typing; duplicate channel never starts typing
      await vi.advanceTimersByTimeAsync(8000);
      expect(mockChannel1.sendTyping).toHaveBeenCalledTimes(2);
      expect(mockChannel2.sendTyping).not.toHaveBeenCalled();

      // Context, ordering registration, and recovery mirror stay on the first entry
      expect(tracker.getContext('job-123')?.personaId).toBe('persona-123');
      expect(orderingService.registerJob).toHaveBeenCalledTimes(1);
      expect(recorder.record).toHaveBeenCalledTimes(1);
      expect(recorder.forget).not.toHaveBeenCalled();

      tracker.cleanup();
    });
  });

  describe('Concurrent jobs', () => {
    it('should handle multiple concurrent jobs independently', async () => {
      const mockChannel1 = {
        id: 'channel-1',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const mockChannel2 = {
        id: 'channel-2',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      const mockChannel3 = {
        id: 'channel-3',
        sendTyping: vi.fn().mockResolvedValue(undefined),
      } as any;

      // Start three jobs at different times
      jobTracker.trackJob('job-1', createMockContext(mockChannel1));

      await vi.advanceTimersByTimeAsync(1000);
      jobTracker.trackJob('job-2', createMockContext(mockChannel2));

      await vi.advanceTimersByTimeAsync(1000);
      jobTracker.trackJob('job-3', createMockContext(mockChannel3));

      // All should be tracked
      expect(jobTracker.isTracking('job-1')).toBe(true);
      expect(jobTracker.isTracking('job-2')).toBe(true);
      expect(jobTracker.isTracking('job-3')).toBe(true);

      // Complete job-2
      jobTracker.completeJob('job-2');

      // Job-2 should be gone
      expect(jobTracker.isTracking('job-2')).toBe(false);

      // Others should still be active
      expect(jobTracker.isTracking('job-1')).toBe(true);
      expect(jobTracker.isTracking('job-3')).toBe(true);

      // Stats should reflect this
      const stats = jobTracker.getStats();
      expect(stats.activeJobs).toBe(2);
    });
  });

  describe('Recovery mirror (TrackedJobRecorder seam)', () => {
    // Core Principle 7: the recorder is a mocked collaborator, so these
    // assert the ARGUMENTS crossing the seam, not just that tracking worked.
    // A tracker that recorded the wrong jobId or startTime would satisfy any
    // return-value-only assertion while making recovery re-adopt nothing.
    // Typed against the real port so a signature change breaks these tests at
    // compile time rather than leaving them asserting a stale shape.
    function createRecorder(): {
      record: Mock<TrackedJobRecorder['record']>;
      forget: Mock<TrackedJobRecorder['forget']>;
    } {
      return {
        record: vi.fn<TrackedJobRecorder['record']>(),
        forget: vi.fn<TrackedJobRecorder['forget']>(),
      };
    }

    it('records the jobId, context and startTime when a job is tracked', () => {
      const recorder = createRecorder();
      const tracker = new JobTracker(undefined, recorder);
      const context = createMockContext(createTypingChannel());

      tracker.trackJob('job-persist', context);

      expect(recorder.record).toHaveBeenCalledTimes(1);
      expect(recorder.record).toHaveBeenCalledWith('job-persist', context, expect.any(Number));
      tracker.cleanup();
    });

    it('forgets the mirror when a job completes', () => {
      const recorder = createRecorder();
      const tracker = new JobTracker(undefined, recorder);

      tracker.trackJob('job-done', createMockContext(createTypingChannel()));
      tracker.completeJob('job-done');

      expect(recorder.forget).toHaveBeenCalledWith('job-done');
      tracker.cleanup();
    });

    it('keeps the mirror when completeJob is asked to, while untracking the job', () => {
      const recorder = createRecorder();
      const tracker = new JobTracker(undefined, recorder);

      tracker.trackJob('job-kept', createMockContext(createTypingChannel()));
      tracker.completeJob('job-kept', { keepRecoveryRecord: true });

      expect(recorder.forget).not.toHaveBeenCalled();
      expect(tracker.isTracking('job-kept')).toBe(false);
      tracker.cleanup();
    });

    it('forgetRecoveryRecord drops the mirror on demand', () => {
      const recorder = createRecorder();
      const tracker = new JobTracker(undefined, recorder);

      tracker.forgetRecoveryRecord('job-later');

      expect(recorder.forget).toHaveBeenCalledWith('job-later');
      tracker.cleanup();
    });

    it('does NOT record a job whose recovery state another component owns', () => {
      // Multi-tag slots are persisted by MultiTagPersistence. A second entry
      // here would let both recovery paths adopt the same job on the next
      // boot and deliver the reply twice.
      const recorder = createRecorder();
      const tracker = new JobTracker(undefined, recorder);

      tracker.trackJob('job-multitag', createMockContext(createTypingChannel()), {
        skipRecoveryPersistence: true,
      });

      expect(recorder.record).not.toHaveBeenCalled();
      tracker.cleanup();
    });

    it('preserves an explicit startTime so a recovered job keeps its original budget', () => {
      // Without this, every restart would hand a wedged job a fresh
      // typing-indicator window and orphan-sweep grace period.
      const recorder = createRecorder();
      const tracker = new JobTracker(undefined, recorder);
      const originalStart = Date.now() - 5 * 60 * 1000;

      tracker.trackJob('job-recovered', createMockContext(createTypingChannel()), {
        startTime: originalStart,
      });

      expect(recorder.record).toHaveBeenCalledWith(
        'job-recovered',
        expect.anything(),
        originalStart
      );
      // The tracker's own age accounting must agree — a startTime that only
      // reached the recorder would leave the in-memory sweep on a fresh clock.
      const stats = tracker.getStats();
      expect(stats.oldestJobAge).toBeGreaterThanOrEqual(5 * 60 * 1000);
      tracker.cleanup();
    });

    it('leaves the mirror intact on shutdown cleanup so recovery can re-adopt', () => {
      // The inverse of completeJob: `cleanup()` runs at shutdown, and the
      // whole point of the mirror is that those entries SURVIVE it.
      const recorder = createRecorder();
      const tracker = new JobTracker(undefined, recorder);

      tracker.trackJob('job-shutdown', createMockContext(createTypingChannel()));
      tracker.cleanup();

      expect(recorder.forget).not.toHaveBeenCalled();
    });
  });
});
