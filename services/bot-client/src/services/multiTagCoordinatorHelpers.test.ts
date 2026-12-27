/**
 * Tests for the pure projection helpers extracted from MultiTagCoordinator.
 *
 * Both functions are field-mapping projections — small, but with real logic
 * (ISO-date conversion, slot-array transformation, nullable handling). Per
 * `02-code-standards.md`, modules with logic get colocated tests rather
 * than structure-test exclusions.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Message } from 'discord.js';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { ModeEndedNotice } from '@tzurot/common-types/types/memory-modes';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  ApiErrorCategory,
  ApiErrorType,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import {
  buildSlotContext,
  buildSubmittedSlotOutcome,
  buildSyntheticErrorResult,
  buildRuntimeEntry,
  markTimedOutSlots,
  logAllDeniedDecision,
  partitionSlotSubmissions,
  shouldSuppressAllFailedNotice,
  toSnapshot,
  type ErroredSlotOutcome,
  type RuntimeEntry,
  type RuntimeSlot,
  type SlotOutcome,
} from './multiTagCoordinatorHelpers.js';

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
    // Throwaway handle for the fixture; never armed for real. 0ms leaves no timer pending.
    timeoutHandle: setTimeout(() => undefined, 0),
    truncated: false,
    maxTags: 5,
    ...overrides,
  };
}

describe('buildSlotContext', () => {
  it('projects entry + slot into the SlotDelivery shape', () => {
    const entry = buildEntry();
    const slot = buildSlot('Bob', { slotIndex: 1, isAutoResponse: true });

    const ctx = buildSlotContext(entry, slot);

    expect(ctx).toMatchObject({
      message: entry.message,
      channel: entry.channel,
      guildId: 'guild-1',
      clientId: 'bot-1',
      personality: slot.personality,
      personaId: 'persona-Bob',
      userMessageContent: 'hi everyone',
      userMessageTime: entry.userMessageTime,
      isAutoResponse: true,
      recipientUserId: 'user-1',
    });
    clearTimeout(entry.timeoutHandle);
  });

  it('passes through null guildId for DM channels', () => {
    const entry = buildEntry({ guildId: null });
    const ctx = buildSlotContext(entry, entry.slots[0]);
    expect(ctx.guildId).toBeNull();
    clearTimeout(entry.timeoutHandle);
  });

  it('passes through undefined clientId', () => {
    const entry = buildEntry({ clientId: undefined });
    const ctx = buildSlotContext(entry, entry.slots[0]);
    expect(ctx.clientId).toBeUndefined();
    clearTimeout(entry.timeoutHandle);
  });
});

describe('toSnapshot', () => {
  it('serializes runtime entry into the Redis-storable shape', () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, status: 'completed' }),
        buildSlot('Bob', { slotIndex: 1, isAutoResponse: true, status: 'pending' }),
      ],
    });

    const snap = toSnapshot(entry);

    expect(snap.groupId).toBe('group-1');
    expect(snap.sourceMessageId).toBe('msg-1');
    expect(snap.channelId).toBe('channel-1');
    expect(snap.guildId).toBe('guild-1');
    expect(snap.userId).toBe('user-1');
    expect(snap.userMessageContent).toBe('hi everyone');
    expect(snap.createdAt).toBe(1737900000000);
    expect(snap.slots).toEqual([
      {
        slotIndex: 0,
        personalityId: 'pid-Alice',
        personalitySlug: 'alice',
        personaId: 'persona-Alice',
        source: 'mention',
        isAutoResponse: false,
        jobId: 'job-Alice',
        status: 'completed',
      },
      {
        slotIndex: 1,
        personalityId: 'pid-Bob',
        personalitySlug: 'bob',
        personaId: 'persona-Bob',
        source: 'mention',
        isAutoResponse: true,
        jobId: 'job-Bob',
        status: 'pending',
      },
    ]);
    clearTimeout(entry.timeoutHandle);
  });

  it('keeps each slot’s own turn mode', () => {
    const sessionMode = { usesPast: true, leavesTrace: false, knowsYou: true };
    const freshMode = { usesPast: false, leavesTrace: true, knowsYou: true };
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, turnMode: sessionMode }),
        buildSlot('Bob', { slotIndex: 1, turnMode: freshMode }),
      ],
    });

    const snap = toSnapshot(entry);

    expect(snap.slots.map(slot => slot.turnMode)).toEqual([sessionMode, freshMode]);
    clearTimeout(entry.timeoutHandle);
  });

  it('forwards endedMode through submitted outcome, partition, snapshot, and slot context', () => {
    const endedMode: ModeEndedNotice = {
      endedMode: 'incognito',
      remainingMode: 'fresh',
      scope: 'character',
      endedAt: '2026-12-27T12:30:00.000Z',
      ackMarkers: [
        {
          target: '550e8400-e29b-41d4-a716-446655440002',
          switchName: 'incognito',
          endsAt: '2026-12-27T12:30:00.000Z',
        },
      ],
    };
    const personality = buildPersonality('Alice');
    const resolved = { personality, source: 'mention' as const, isAutoResponse: false };
    const withEnded = buildSubmittedSlotOutcome(
      {
        kind: 'submitted',
        jobId: 'job-Alice',
        trackingContext: { personaId: 'persona-Alice', endedMode } as never,
      },
      resolved
    );
    const withoutEnded = buildSubmittedSlotOutcome(
      {
        kind: 'submitted',
        jobId: 'job-Bob',
        trackingContext: { personaId: 'persona-Bob' } as never,
      },
      { personality: buildPersonality('Bob'), source: 'mention', isAutoResponse: false }
    );

    expect(withEnded.endedMode).toEqual(endedMode);
    expect(withoutEnded).not.toHaveProperty('endedMode');

    const { runtimeSlots } = partitionSlotSubmissions([withEnded, withoutEnded]);
    expect(runtimeSlots[0].endedMode).toEqual(endedMode);
    expect(runtimeSlots[1]).not.toHaveProperty('endedMode');

    const entry = buildEntry({ slots: runtimeSlots });
    const snap = toSnapshot(entry);
    expect(snap.slots[0].endedMode).toEqual(endedMode);
    expect(snap.slots[1]).not.toHaveProperty('endedMode');

    expect(buildSlotContext(entry, runtimeSlots[0]).endedMode).toEqual(endedMode);
    expect(buildSlotContext(entry, runtimeSlots[1])).not.toHaveProperty('endedMode');
    clearTimeout(entry.timeoutHandle);
  });

  it('converts userMessageTime to ISO string', () => {
    const entry = buildEntry({ userMessageTime: new Date('2026-05-15T10:00:00.000Z') });
    const snap = toSnapshot(entry);
    expect(snap.userMessageTime).toBe('2026-05-15T10:00:00.000Z');
    expect(typeof snap.userMessageTime).toBe('string');
    clearTimeout(entry.timeoutHandle);
  });

  it('preserves null guildId in the snapshot (DM case)', () => {
    const entry = buildEntry({ guildId: null });
    const snap = toSnapshot(entry);
    expect(snap.guildId).toBeNull();
    clearTimeout(entry.timeoutHandle);
  });

  it('does not include runtime-only fields (timeoutHandle, message, channel object)', () => {
    const entry = buildEntry();
    const snap = toSnapshot(entry) as unknown as Record<string, unknown>;
    expect(snap).not.toHaveProperty('timeoutHandle');
    expect(snap).not.toHaveProperty('message');
    // `channel` becomes the flat `channelId` string.
    expect(snap).not.toHaveProperty('channel');
    clearTimeout(entry.timeoutHandle);
  });

  it('does not persist the runtime-only alreadyDelivered slot flag', () => {
    // This is the invariant that lets recovery mark a slot delivered WITHOUT a
    // schema migration: the flag is derived from the Redis marker each boot and
    // must never reach SlotSnapshot. `toSnapshot` guarantees it by projecting
    // fields explicitly rather than spreading; a regression to `{ ...slot }`
    // would leak it, and `toEqual` would not notice (it treats an explicit
    // `undefined` as absent), so assert absence on the property directly.
    const entry = buildEntry({
      slots: [buildSlot('Alice', { slotIndex: 0, status: 'completed', alreadyDelivered: true })],
    });
    const snap = toSnapshot(entry);
    expect(snap.slots[0] as unknown as Record<string, unknown>).not.toHaveProperty(
      'alreadyDelivered'
    );
    clearTimeout(entry.timeoutHandle);
  });

  it('maps personality.id and personality.slug onto slot fields', () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Capitalized', { slotIndex: 0 }), // personality.slug is .toLowerCase()
      ],
    });
    const snap = toSnapshot(entry);
    expect(snap.slots[0].personalityId).toBe('pid-Capitalized');
    expect(snap.slots[0].personalitySlug).toBe('capitalized');
    clearTimeout(entry.timeoutHandle);
  });
});

describe('buildSyntheticErrorResult', () => {
  it('builds a success:false result carrying the persona errorMessage and category-sourced fields', () => {
    const personality = {
      ...buildPersonality('Alice'),
      errorMessage: '*Alice sighs* something broke on my end.',
    } as LoadedPersonality;

    const result = buildSyntheticErrorResult(personality, {
      requestId: 'req-abc',
      category: ApiErrorCategory.TIMEOUT,
      type: ApiErrorType.TRANSIENT,
      technicalMessage: 'Response timed out',
    });

    expect(result.success).toBe(false);
    expect(result.requestId).toBe('req-abc');
    expect(result.error).toBe('Response timed out');
    // The persona's own voice is carried so buildErrorContent renders it.
    expect(result.personalityErrorMessage).toBe('*Alice sighs* something broke on my end.');
    expect(result.errorInfo).toMatchObject({
      type: ApiErrorType.TRANSIENT,
      category: ApiErrorCategory.TIMEOUT,
      // userMessage is sourced from the shared table, not hand-written.
      userMessage: USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
      technicalMessage: 'Response timed out',
      referenceId: 'req-abc',
      // Never auto-retries on a synthesized path — the user re-prompts.
      shouldRetry: false,
    });
  });

  it('leaves personalityErrorMessage undefined when the persona has none (generic fallback path)', () => {
    const result = buildSyntheticErrorResult(buildPersonality('Bob'), {
      requestId: 'req-xyz',
      category: ApiErrorCategory.UNKNOWN,
      type: ApiErrorType.UNKNOWN,
      technicalMessage: 'Slot submission failed',
    });

    expect(result.personalityErrorMessage).toBeUndefined();
    expect(result.errorInfo?.userMessage).toBe(USER_ERROR_MESSAGES[ApiErrorCategory.UNKNOWN]);
  });
});

describe('partitionSlotSubmissions', () => {
  function submitted(name: string): SlotOutcome {
    return {
      kind: 'submitted',
      jobId: `job-${name}`,
      personality: buildPersonality(name),
      personaId: `persona-${name}`,
      source: 'mention',
      isAutoResponse: false,
    };
  }

  it('assigns DENSE indices: denied slots are skipped, survivors get 0..k-1', () => {
    const { runtimeSlots, erroredOutcomes } = partitionSlotSubmissions([
      submitted('Alice'),
      { kind: 'denied', personality: buildPersonality('Denny'), reason: 'denylisted' },
      submitted('Bob'),
    ]);

    expect(runtimeSlots.map(s => [s.slotIndex, s.jobId])).toEqual([
      [0, 'job-Alice'],
      [1, 'job-Bob'],
    ]);
    expect(runtimeSlots.every(s => s.status === 'pending')).toBe(true);
    expect(erroredOutcomes).toEqual([]);
  });

  it('collects errored outcomes without consuming a dense index', () => {
    const errored: SlotOutcome = {
      kind: 'errored',
      personality: buildPersonality('Boom'),
      isAutoResponse: true,
      spec: { requestId: 'r1', success: false } as Extract<
        SlotOutcome,
        { kind: 'errored' }
      >['spec'],
    };
    const { runtimeSlots, erroredOutcomes } = partitionSlotSubmissions([
      errored,
      submitted('Alice'),
    ]);

    expect(runtimeSlots.map(s => [s.slotIndex, s.jobId])).toEqual([[0, 'job-Alice']]);
    expect(erroredOutcomes).toEqual([errored]);
  });

  it('returns both empty for an all-denied batch', () => {
    const { runtimeSlots, erroredOutcomes } = partitionSlotSubmissions([
      { kind: 'denied', personality: buildPersonality('Denny'), reason: 'denylisted' },
    ]);
    expect(runtimeSlots).toEqual([]);
    expect(erroredOutcomes).toEqual([]);
  });

  it('skips held and duplicate outcomes without consuming a dense index or marking as errored', () => {
    const { runtimeSlots, erroredOutcomes } = partitionSlotSubmissions([
      { kind: 'held', personality: buildPersonality('HeldAlice') },
      { kind: 'duplicate', jobId: 'job-dup', personality: buildPersonality('DupCarol') },
      submitted('Bob'),
    ]);
    expect(runtimeSlots.map(s => [s.slotIndex, s.jobId])).toEqual([[0, 'job-Bob']]);
    expect(erroredOutcomes).toEqual([]);
  });
});

describe('shouldSuppressAllFailedNotice', () => {
  // Producer shapes (PersonalityChatManager.runGates): a MUTE-mode denylist
  // entry denies with reason 'denylisted' + silent:true; an overt BLOCK
  // denylist entry denies with reason 'denylisted' and silent absent; an
  // NSFW-gate denial is reason 'nsfw-blocked' (never silent).
  function denied(
    name: string,
    reason: Extract<SlotOutcome, { kind: 'denied' }>['reason'],
    silent?: boolean
  ): SlotOutcome {
    return { kind: 'denied', personality: buildPersonality(name), reason, silent };
  }

  const mute = (name: string): SlotOutcome => denied(name, 'denylisted', true);
  const block = (name: string): SlotOutcome => denied(name, 'denylisted');
  const nsfw = (name: string): SlotOutcome => denied(name, 'nsfw-blocked');
  const held = (name: string): SlotOutcome => ({
    kind: 'held',
    personality: buildPersonality(name),
  });
  const duplicate = (name: string): SlotOutcome => ({
    kind: 'duplicate',
    jobId: `job-${name}`,
    personality: buildPersonality(name),
  });
  const errored: ErroredSlotOutcome = {
    personality: buildPersonality('Boom'),
    isAutoResponse: true,
    spec: { requestId: 'r1', success: false } as ErroredSlotOutcome['spec'],
  };

  it.each([
    {
      name: 'every outcome is held (coalesced activation slot)',
      submissions: [held('Alice')],
      erroredOutcomes: [],
      expected: true,
    },
    {
      name: 'every outcome is duplicate (deduped against an active job)',
      submissions: [duplicate('Alice')],
      erroredOutcomes: [],
      expected: true,
    },
    {
      name: 'a duplicate slot beside an overt denylisted BLOCK denial',
      submissions: [duplicate('Alice'), block('Bob')],
      erroredOutcomes: [],
      expected: false,
    },
    {
      name: 'every denial is MUTE-silent',
      submissions: [mute('Alice'), mute('Bob')],
      erroredOutcomes: [],
      expected: true,
    },
    {
      name: 'every denial is nsfw-blocked',
      submissions: [nsfw('Alice'), nsfw('Bob')],
      erroredOutcomes: [],
      expected: true,
    },
    {
      name: 'MUTE-silent and nsfw-blocked mixed',
      submissions: [mute('Alice'), nsfw('Bob')],
      erroredOutcomes: [],
      expected: true,
    },
    {
      name: 'a held slot beside a MUTE-silent denial',
      submissions: [held('Alice'), mute('Bob')],
      erroredOutcomes: [],
      expected: true,
    },
    {
      name: 'a held slot beside an nsfw-blocked denial',
      submissions: [held('Alice'), nsfw('Bob')],
      erroredOutcomes: [],
      expected: true,
    },
    {
      name: 'a held slot beside an overt denylisted BLOCK denial',
      submissions: [held('Alice'), block('Bob')],
      erroredOutcomes: [],
      expected: false,
    },
    {
      name: 'a held slot beside a MUTE-silent and an overt denylisted BLOCK denial',
      submissions: [held('Alice'), mute('Bob'), block('Carol')],
      erroredOutcomes: [],
      expected: false,
    },
    {
      name: 'one overt denylisted BLOCK beside an nsfw-blocked denial',
      submissions: [nsfw('Alice'), block('Bob')],
      erroredOutcomes: [],
      expected: false,
    },
    {
      name: 'one MUTE-silent denial beside an overt denylisted BLOCK',
      submissions: [mute('Alice'), block('Bob')],
      erroredOutcomes: [],
      expected: false,
    },
    {
      name: 'an errored outcome beside an nsfw-blocked denial',
      submissions: [nsfw('Alice')],
      erroredOutcomes: [errored],
      expected: false,
    },
    {
      name: 'empty submissions',
      submissions: [],
      erroredOutcomes: [],
      expected: false,
    },
  ])('$name → $expected', ({ submissions, erroredOutcomes, expected }) => {
    expect(shouldSuppressAllFailedNotice(submissions, erroredOutcomes)).toBe(expected);
  });
});

describe('logAllDeniedDecision', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs the five fields with correct counts for a mix of nsfw-blocked, MUTE-silent, and BLOCK denials', () => {
    const submissions: SlotOutcome[] = [
      { kind: 'denied', personality: buildPersonality('Alice'), reason: 'nsfw-blocked' },
      { kind: 'denied', personality: buildPersonality('Bob'), reason: 'denylisted', silent: true },
      { kind: 'denied', personality: buildPersonality('Carol'), reason: 'denylisted' },
    ];

    logAllDeniedDecision('msg-42', submissions, false);

    expect(loggerMock.info).toHaveBeenCalledOnce();
    expect(loggerMock.info).toHaveBeenCalledWith(
      {
        sourceMessageId: 'msg-42',
        suppressNotice: false,
        deniedTotal: 3,
        nsfwBlocked: 1,
        muteSilent: 1,
      },
      'All multi-tag slots denied — suppression decision'
    );
  });

  it('does not log an all-denied decision when every slot was held or deduplicated', () => {
    logAllDeniedDecision(
      'msg-held',
      [{ kind: 'held', personality: buildPersonality('Alice') }],
      true
    );
    logAllDeniedDecision(
      'msg-dup',
      [{ kind: 'duplicate', jobId: 'job-1', personality: buildPersonality('Alice') }],
      true
    );
    expect(loggerMock.info).not.toHaveBeenCalled();
  });
});

describe('buildRuntimeEntry', () => {
  it('projects the start-fan-out input onto the runtime entry', () => {
    const message = {
      id: 'msg-source',
      guildId: 'guild-1',
      client: { user: { id: 'bot-1' } },
      author: { id: 'user-1' },
    };
    const channel = { id: 'channel-1' };
    const slots = [{ jobId: 'job-Alice' }] as unknown as RuntimeSlot[];
    const userMessageTime = new Date('2026-01-01T00:00:00Z');
    const timeoutHandle = setTimeout(() => {}, 0);

    const entry = buildRuntimeEntry({
      groupId: 'group-1',
      input: {
        message,
        channel,
        content: 'hi there',
        truncated: true,
        maxTags: 3,
      } as unknown as Parameters<typeof buildRuntimeEntry>[0]['input'],
      slots,
      userMessageTime,
      timeoutHandle,
    });

    expect(entry).toMatchObject({
      groupId: 'group-1',
      sourceMessageId: 'msg-source',
      guildId: 'guild-1',
      clientId: 'bot-1',
      userId: 'user-1',
      userMessageContent: 'hi there',
      truncated: true,
      maxTags: 3,
      userMessageTime,
      timeoutHandle,
    });
    expect(entry.slots).toBe(slots);
    expect(entry.channel).toBe(channel);
    clearTimeout(timeoutHandle);
  });
});

describe('markTimedOutSlots', () => {
  function buildTimeoutDeps() {
    return {
      jobTracker: { completeJob: vi.fn() },
      persistence: { markSyntheticTimeout: vi.fn().mockResolvedValue(undefined) },
    };
  }

  function buildEntry(): RuntimeEntry {
    return {
      groupId: 'group-1',
      channel: { id: 'channel-1' },
      guildId: 'guild-1',
      clientId: 'bot-1',
      userId: 'user-1',
    } as unknown as RuntimeEntry;
  }

  function buildPending(name: string): RuntimeSlot {
    return {
      jobId: `job-${name}`,
      personality: { id: `id-${name}`, slug: name.toLowerCase() },
      isAutoResponse: false,
      status: 'pending',
    } as unknown as RuntimeSlot;
  }

  it('marks each still-pending slot timedout, completes its job, and writes its recovery marker', () => {
    const deps = buildTimeoutDeps();
    const alice = buildPending('Alice');
    const bob = buildPending('Bob');

    markTimedOutSlots(buildEntry(), [alice, bob], deps);

    expect(alice.status).toBe('timedout');
    expect(bob.status).toBe('timedout');
    expect(deps.jobTracker.completeJob.mock.calls.map(c => c[0])).toEqual(['job-Alice', 'job-Bob']);
    expect(deps.persistence.markSyntheticTimeout).toHaveBeenCalledWith('job-Alice', {
      channelId: 'channel-1',
      guildId: 'guild-1',
      clientId: 'bot-1',
      personalitySlug: 'alice',
      recipientUserId: 'user-1',
      isAutoResponse: false,
    });
  });

  it('leaves slots outside stillPending untouched', () => {
    const deps = buildTimeoutDeps();
    const done = { ...buildPending('Carol'), status: 'completed' } as unknown as RuntimeSlot;

    const alice = buildPending('Alice');

    markTimedOutSlots({ ...buildEntry(), slots: [done, alice] }, [alice], deps);

    expect(done.status).toBe('completed');
    expect(deps.jobTracker.completeJob.mock.calls.map(c => c[0])).toEqual(['job-Alice']);
    expect(deps.persistence.markSyntheticTimeout).toHaveBeenCalledTimes(1);
  });
});
