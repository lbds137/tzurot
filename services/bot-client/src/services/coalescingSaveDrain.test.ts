// Unit tests for the bounded pending-save drain. Colocated with
// `coalescingSaveDrain.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection, MessageFlags, type Attachment, type Message } from 'discord.js';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  clearEntryTimers,
  createCoalescingHoldEntry,
  DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
  type CoalescingHoldEntry,
  type HeldTriggerContext,
  type PendingSurvivorRelease,
} from './coalescingHoldability.js';
import { startBoundedPendingSaveDrain, teardownFailedDrainCycle } from './coalescingSaveDrain.js';
import type { StartFanOutInput } from './multiTagCoordinatorHelpers.js';
import type { ResolvedSlot, SlotSource } from './SlotResolver.js';

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => loggerMocks,
  };
});

function buildPersonality(id = 'pers-1', name = 'Alice'): LoadedPersonality {
  return {
    id,
    name,
    displayName: name,
    slug: name.toLowerCase(),
  } as unknown as LoadedPersonality;
}

function buildSlot(
  source: SlotSource = 'activation',
  personality = buildPersonality()
): ResolvedSlot {
  return {
    personality,
    source,
    isAutoResponse: source === 'activation',
  };
}

// Ascending Discord-style createdTimestamp per constructed message (fake timers
// freeze Date.now, hence the counter).
let timestampCounter = 0;
const nextTimestamp = (): number => 1_700_000_000_000 + ++timestampCounter;

function buildMessage(
  id: string,
  authorId = 'user-1',
  attachments: Attachment[] = [],
  snapshotAttachments: Attachment[] = [],
  createdTimestamp: number = nextTimestamp(),
  isVoice = false
): Message {
  const attachmentCollection = new Collection<string, Attachment>();
  for (const att of attachments) {
    attachmentCollection.set(att.id, att);
  }
  const snapshots = new Collection<string, { attachments: Collection<string, Attachment> }>();
  if (snapshotAttachments.length > 0) {
    const snapCol = new Collection<string, Attachment>();
    for (const att of snapshotAttachments) {
      snapCol.set(att.id, att);
    }
    snapshots.set('snap-1', { attachments: snapCol });
  }
  return {
    id,
    author: { id: authorId },
    guildId: 'guild-1',
    client: { user: { id: 'bot-1' } },
    createdTimestamp,
    ...(isVoice
      ? {
          flags: {
            has: (flag: MessageFlags) => flag === MessageFlags.IsVoiceMessage,
          },
        }
      : {}),
    attachments: attachmentCollection,
    messageSnapshots: snapshots,
  } as unknown as Message;
}

function buildChannel(id = 'channel-1'): TypingChannel {
  return { id, sendTyping: vi.fn() } as unknown as TypingChannel;
}

function buildFanOutInput(
  message: Message,
  slot: ResolvedSlot,
  content = `content-${message.id}`,
  channel = buildChannel()
): StartFanOutInput {
  return {
    message,
    channel,
    slots: [slot],
    content,
    truncated: false,
    maxTags: 5,
  };
}

function buildContext(message: Message, slot = buildSlot()): HeldTriggerContext {
  return { input: buildFanOutInput(message, slot), resolved: slot };
}

let cycleCounter = 0;
function buildEntry(cycleId = ++cycleCounter): CoalescingHoldEntry {
  return createCoalescingHoldEntry({
    channelId: 'channel-1',
    personalityId: 'pers-1',
    cycleId,
    deadlineTimer: vi.fn() as unknown as NodeJS.Timeout,
  });
}

/**
 * Add a pending save to `entry` that removes itself from `pendingSaves` when
 * it settles, mirroring how the registry clears its per-save marker in
 * `submitOrHoldSlot`'s finally block.
 */
function addSettlingSave(entry: CoalescingHoldEntry): { settle: () => void } {
  let settle!: () => void;
  const promise = new Promise<void>(resolve => {
    settle = resolve;
  });
  promise.then(() => {
    entry.pendingSaves.delete(promise);
  });
  entry.pendingSaves.add(promise);
  return { settle };
}

const getCurrentFor = (holder: { current?: CoalescingHoldEntry }) => () => holder.current;

describe('startBoundedPendingSaveDrain', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('finalizes once every snapshot save settles', async () => {
    const entry = buildEntry();
    entry.newest = buildContext(buildMessage('m-newest'));
    const holder = { current: entry };
    const { settle } = addSettlingSave(entry);
    const onFinalize = vi.fn();
    const onError = vi.fn();

    startBoundedPendingSaveDrain({
      entry,
      saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
      getCurrent: getCurrentFor(holder),
      onFinalize,
      onError,
    });
    expect(onFinalize).not.toHaveBeenCalled();
    expect(typeof entry.drainCutoffResolve).toBe('function');

    settle();
    await vi.advanceTimersByTimeAsync(0);

    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize).toHaveBeenCalledWith(entry);
    expect(onError).not.toHaveBeenCalled();
    expect(loggerMocks.warn).not.toHaveBeenCalled();
    // The resolver ref must not outlive its drain (finalization cleared it).
    expect(entry.drainCutoffResolve).toBeUndefined();
  });

  it('cutoff finalizes a never-settling save; a late settle or reject neither re-finalizes nor leaks', async () => {
    const entry = buildEntry();
    entry.newest = buildContext(buildMessage('m-newest'));
    const holder = { current: entry };
    let finishA!: () => void;
    const saveA = new Promise<void>(resolve => {
      finishA = resolve;
    });
    let rejectB!: (err: unknown) => void;
    const saveB = new Promise<void>((_resolve, reject) => {
      rejectB = reject;
    });
    entry.pendingSaves.add(saveA);
    entry.pendingSaves.add(saveB);
    const onFinalize = vi.fn();
    const onError = vi.fn();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      startBoundedPendingSaveDrain({
        entry,
        saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
        getCurrent: getCurrentFor(holder),
        onFinalize,
        onError,
      });

      await vi.advanceTimersByTimeAsync(DEFAULT_SAVE_DRAIN_TIMEOUT_MS);

      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(entry.pendingSaves.size).toBe(0);
      expect(entry.drainTimer).toBeUndefined();

      // A late resolve of the never-settling save must not re-finalize.
      finishA();
      await vi.advanceTimersByTimeAsync(0);
      expect(onFinalize).toHaveBeenCalledTimes(1);

      // A save rejecting after the cutoff won must reach neither onError nor
      // the process's unhandled-rejection path.
      rejectB(new Error('late save failure'));
      await vi.advanceTimersByTimeAsync(1);
      // Node emits 'unhandledRejection' only after the tick fully drains, so
      // give it several microtask plus nextTick turns before asserting.
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      await new Promise(resolve => process.nextTick(resolve));
      await new Promise(resolve => process.nextTick(resolve));
      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('cutoff with still-pending saves warns with stillPending, reason vs initialReason, clears pendingSaves, finalizes once', async () => {
    const entry = buildEntry();
    entry.newest = buildContext(buildMessage('m-newest'));
    const holder = { current: entry };
    entry.pendingSaves.add(new Promise<void>(() => {}));
    entry.pendingSaves.add(new Promise<void>(() => {}));
    entry.pendingReleaseReason = 'deadline';
    const onFinalize = vi.fn();
    const onError = vi.fn();

    startBoundedPendingSaveDrain({
      entry,
      saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
      getCurrent: getCurrentFor(holder),
      onFinalize,
      onError,
    });

    // Mid-drain reason upgrade: a survivor submission fails while draining.
    entry.pendingReleaseReason = 'submit-error';

    await vi.advanceTimersByTimeAsync(DEFAULT_SAVE_DRAIN_TIMEOUT_MS);

    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 'channel-1',
        personalityId: 'pers-1',
        stillPending: 2,
        reason: 'submit-error',
        initialReason: 'deadline',
      }),
      'Coalescing pending-save drain reached cutoff; finalizing release'
    );
    expect(entry.pendingSaves.size).toBe(0);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not finalize when the cycle was superseded before the cutoff', async () => {
    const entry = buildEntry();
    const replacement = buildEntry();
    const holder = { current: entry as CoalescingHoldEntry | undefined };
    holder.current?.pendingSaves.add(new Promise<void>(() => {}));
    const onFinalize = vi.fn();
    const onError = vi.fn();

    startBoundedPendingSaveDrain({
      entry,
      saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
      getCurrent: getCurrentFor(holder),
      onFinalize,
      onError,
    });

    holder.current = replacement;

    await vi.advanceTimersByTimeAsync(DEFAULT_SAVE_DRAIN_TIMEOUT_MS + 1_000);

    expect(onFinalize).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // The superseded cycle's cutoff does nothing at all — not even a warn.
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });

  it('re-drains under the same cutoff when snapshot saves settle but newer saves arrived mid-drain', async () => {
    const entry = buildEntry();
    const holder = { current: entry as CoalescingHoldEntry | undefined };
    const first = addSettlingSave(entry);
    const onFinalize = vi.fn();
    const onError = vi.fn();

    startBoundedPendingSaveDrain({
      entry,
      saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
      getCurrent: getCurrentFor(holder),
      onFinalize,
      onError,
    });

    // A newer save arrives while the drain is waiting on the first.
    const second = addSettlingSave(entry);
    first.settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFinalize).not.toHaveBeenCalled();

    second.settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize).toHaveBeenCalledWith(entry);
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });

  it('arms drainCutoffResolve, and clearEntryTimers fires it exactly once then clears it', () => {
    const entry = buildEntry();
    const holder = { current: entry };
    const onFinalize = vi.fn();
    const onError = vi.fn();

    startBoundedPendingSaveDrain({
      entry,
      saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
      getCurrent: getCurrentFor(holder),
      onFinalize,
      onError,
    });

    const onCutoff = vi.fn();
    expect(typeof entry.drainCutoffResolve).toBe('function');
    entry.drainCutoffResolve = onCutoff;
    clearEntryTimers(entry);

    expect(onCutoff).toHaveBeenCalledTimes(1);
    expect(entry.drainCutoffResolve).toBeUndefined();
    expect(onFinalize).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('cancellation via clearEntryTimers takes the cutoff early-return branch (not the supersession guard): no finalize, warn, or error', async () => {
    const entry = buildEntry();
    entry.newest = buildContext(buildMessage('m-newest'));
    entry.pendingSaves.add(new Promise<void>(() => {}));
    const replacement = buildEntry();
    const holder = { current: entry as CoalescingHoldEntry | undefined };
    const onFinalize = vi.fn();
    const onError = vi.fn();

    startBoundedPendingSaveDrain({
      entry,
      saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
      getCurrent: getCurrentFor(holder),
      onFinalize,
      onError,
    });

    holder.current = replacement;
    clearEntryTimers(entry);

    await vi.advanceTimersByTimeAsync(DEFAULT_SAVE_DRAIN_TIMEOUT_MS + 1_000);

    expect(onFinalize).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });

  it('cancellation without supersession (entry still current, newest null, save pending) settles the race exactly once: no finalize, no re-drain', async () => {
    // The re-drain branch's exact shape: the entry STAYS current (no
    // replacement), `newest` is null with no lost skipped contexts, and a
    // never-settling save keeps `pendingSaves` non-empty. The cutoff
    // early-return must stop the race here — falling through would re-enter
    // `waitSnapshot` on an already-settled cutoff forever.
    const entry = buildEntry();
    const holder = { current: entry };
    entry.pendingSaves.add(new Promise<void>(() => {}));
    const onFinalize = vi.fn();
    const onError = vi.fn();

    startBoundedPendingSaveDrain({
      entry,
      saveDrainTimeoutMs: DEFAULT_SAVE_DRAIN_TIMEOUT_MS,
      getCurrent: getCurrentFor(holder),
      onFinalize,
      onError,
    });

    clearEntryTimers(entry);

    await vi.advanceTimersByTimeAsync(DEFAULT_SAVE_DRAIN_TIMEOUT_MS + 1_000);

    expect(onFinalize).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // The cleared drain timer never warned, and no re-drain re-armed anything.
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });
});

describe('teardownFailedDrainCycle', () => {
  const KEY = 'channel-1:pers-1';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function buildRelease(cycleId: number): PendingSurvivorRelease {
    return {
      cycleId,
      survivorMessageId: `msg-${cycleId}`,
      skippedMessages: [],
      skippedContexts: [],
    };
  }

  it('drops the live entry: logs the dropped fields, removes the entry and its matching pending release', () => {
    const failedEntry = buildEntry();
    failedEntry.newest = buildContext(buildMessage('m-newest'));
    failedEntry.skipped = [{ messageId: 'm-1', authorId: 'u-1' }];
    const entries = new Map([[KEY, failedEntry]]);
    const pendingReleases = new Map([[KEY, buildRelease(failedEntry.cycleId)]]);

    teardownFailedDrainCycle({
      entries,
      pendingReleases,
      key: KEY,
      err: new Error('drain threw'),
      failedEntry,
    });

    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
    expect(loggerMocks.error).toHaveBeenCalledWith(
      {
        err: expect.any(Error),
        channelId: 'channel-1',
        personalityId: 'pers-1',
        failedCycleId: failedEntry.cycleId,
        dropped: true,
        droppedCycleId: failedEntry.cycleId,
        droppedSurvivorNewest: true,
        droppedSkippedCount: 1,
      },
      'Coalescing pending-save drain threw unexpectedly'
    );
    expect(entries.has(KEY)).toBe(false);
    expect(pendingReleases.has(KEY)).toBe(false);
  });

  it('drops the successor entry when a different cycle holds the key: droppedCycleId differs from failedCycleId', () => {
    const failedEntry = buildEntry();
    const successor = buildEntry();
    const entries = new Map([[KEY, successor]]);
    const pendingReleases = new Map([[KEY, buildRelease(successor.cycleId)]]);

    teardownFailedDrainCycle({
      entries,
      pendingReleases,
      key: KEY,
      err: new Error('drain threw'),
      failedEntry,
    });

    expect(loggerMocks.error).toHaveBeenCalledWith(
      expect.objectContaining({
        failedCycleId: failedEntry.cycleId,
        dropped: true,
        droppedCycleId: successor.cycleId,
      }),
      'Coalescing pending-save drain threw unexpectedly'
    );
    expect(successor.cycleId).not.toBe(failedEntry.cycleId);
    expect(entries.has(KEY)).toBe(false);
    // The pending release matched the successor's cycle, so it goes with it.
    expect(pendingReleases.has(KEY)).toBe(false);
  });

  it('leaves a stale pendingReleases entry (cycleId mismatch) in place', () => {
    const failedEntry = buildEntry();
    const active = buildEntry();
    const stale = buildRelease(failedEntry.cycleId);
    const entries = new Map([[KEY, active]]);
    const pendingReleases = new Map([[KEY, stale]]);

    teardownFailedDrainCycle({
      entries,
      pendingReleases,
      key: KEY,
      err: new Error('drain threw'),
      failedEntry,
    });

    expect(stale.cycleId).not.toBe(active.cycleId);
    expect(pendingReleases.has(KEY)).toBe(true);
    expect(entries.has(KEY)).toBe(false);
  });

  it('logs dropped:false with no survivor counts and touches nothing when the key has no entry', () => {
    const failedEntry = buildEntry();
    const entries = new Map<string, CoalescingHoldEntry>();
    const pendingReleases = new Map<string, PendingSurvivorRelease>();

    expect(() =>
      teardownFailedDrainCycle({
        entries,
        pendingReleases,
        key: KEY,
        err: new Error('drain threw'),
        failedEntry,
      })
    ).not.toThrow();

    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
    const fields = loggerMocks.error.mock.calls[0][0] as Record<string, unknown>;
    expect(fields).toEqual(
      expect.objectContaining({
        dropped: false,
        channelId: failedEntry.channelId,
        personalityId: failedEntry.personalityId,
        failedCycleId: failedEntry.cycleId,
      })
    );
    expect(Object.keys(fields)).not.toContain('droppedSurvivorNewest');
    expect(Object.keys(fields)).not.toContain('droppedSkippedCount');
    expect(Object.keys(fields)).not.toContain('droppedCycleId');
    expect(entries.size).toBe(0);
  });
});
