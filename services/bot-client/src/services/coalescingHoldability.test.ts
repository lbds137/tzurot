import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection, MessageFlags, type Attachment, type Message } from 'discord.js';
import { COALESCING } from '@tzurot/common-types/constants/message';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  buildReleaseCyclePlan,
  buildSubmitChatJobInput,
  createCoalescingHoldEntry,
  hasImageOrFileAttachment,
  isHoldableActivationSlot,
  mergeLostPayloads,
  recordHeldTriggerInEntry,
  type CoalescingHoldEntry,
  type HeldTriggerContext,
  type LostSkippedPayload,
} from './coalescingHoldability.js';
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

function buildAttachment(
  id: string,
  contentType: string | null,
  name: string | null,
  duration: number | null = null
): Attachment {
  return {
    id,
    contentType,
    name,
    duration,
    url: `https://cdn.discordapp.com/attachments/1/${id}/${name ?? 'file'}`,
  } as unknown as Attachment;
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

describe('isHoldableActivationSlot & hasImageOrFileAttachment', () => {
  it('returns true for plain-text activation slots and voice-only activation slots', () => {
    const slot = buildSlot('activation');
    const plainMsg = buildMessage('m-plain');
    const voiceMsg = buildMessage(
      'm-voice',
      'user-1',
      [buildAttachment('att-1', 'audio/ogg', 'voice-message.ogg', 5)],
      [],
      undefined,
      true
    );

    expect(hasImageOrFileAttachment(plainMsg)).toBe(false);
    expect(hasImageOrFileAttachment(voiceMsg)).toBe(false);
    expect(isHoldableActivationSlot(plainMsg, slot)).toBe(true);
    expect(isHoldableActivationSlot(voiceMsg, slot)).toBe(true);
  });

  it('treats a non-voice audio upload like a file for holdability; voice-flagged audio stays holdable', () => {
    const slot = buildSlot('activation');
    const plainAudioMsg = buildMessage('m-mp3', 'user-1', [
      buildAttachment('att-mp3', 'audio/mpeg', 'song.mp3'),
    ]);
    const voiceMsg = buildMessage(
      'm-voice2',
      'user-1',
      [buildAttachment('att-voice2', 'audio/ogg', 'voice-message.ogg', 7)],
      [],
      undefined,
      true
    );

    expect(hasImageOrFileAttachment(plainAudioMsg)).toBe(true);
    expect(hasImageOrFileAttachment(voiceMsg)).toBe(false);
    expect(isHoldableActivationSlot(plainAudioMsg, slot)).toBe(false);
    expect(isHoldableActivationSlot(voiceMsg, slot)).toBe(true);
  });

  it('returns false for image and file/document attachments (direct or forwarded)', () => {
    const slot = buildSlot('activation');
    const imageMsg = buildMessage('m-img', 'user-1', [
      buildAttachment('att-img', 'image/png', 'photo.png'),
    ]);
    const fileMsg = buildMessage('m-pdf', 'user-1', [
      buildAttachment('att-pdf', 'application/pdf', 'doc.pdf'),
    ]);
    const forwardedImageMsg = buildMessage(
      'm-fwd',
      'user-1',
      [],
      [buildAttachment('att-fwd', 'image/jpeg', 'fwd.jpg')]
    );

    expect(hasImageOrFileAttachment(imageMsg)).toBe(true);
    expect(hasImageOrFileAttachment(fileMsg)).toBe(true);
    expect(hasImageOrFileAttachment(forwardedImageMsg)).toBe(true);
    expect(isHoldableActivationSlot(imageMsg, slot)).toBe(false);
    expect(isHoldableActivationSlot(fileMsg, slot)).toBe(false);
    expect(isHoldableActivationSlot(forwardedImageMsg, slot)).toBe(false);
  });

  it.each(['mention', 'reply', 'dm-session'] as const)(
    'returns false for non-activation slot source %s even without attachments',
    source => {
      const msg = buildMessage('m-1');
      expect(isHoldableActivationSlot(msg, buildSlot(source))).toBe(false);
    }
  );
});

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

describe('buildReleaseCyclePlan', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('releases entry.newest as a non-promoted survivor with lost contexts merged into skipped', () => {
    const entry = buildEntry();
    entry.awaitedJobId = 'job-7';
    const lostCtx = buildContext(buildMessage('m-lost'));
    const oldCtx = buildContext(buildMessage('m-old'));
    const newestCtx = buildContext(buildMessage('m-new'));
    entry.newest = newestCtx;
    entry.skippedContexts = [oldCtx];
    const lost: LostSkippedPayload = { skippedCount: 1, skippedContexts: [lostCtx] };

    const plan = buildReleaseCyclePlan(entry, lost);

    if (plan.kind !== 'release') {
      throw new Error(`expected a release plan, got ${plan.kind}`);
    }
    expect(plan.promoted).toBe(false);
    expect(plan.survivor).toBe(newestCtx);
    expect(plan.previousJobId).toBe('job-7');
    expect(plan.skipped).toEqual([
      { messageId: 'm-lost', authorId: 'user-1' },
      { messageId: 'm-old', authorId: 'user-1' },
    ]);
    expect(plan.skippedContexts).toEqual([lostCtx, oldCtx]);
  });

  it('promotes the newest skipped context when newest is null and lost contexts exist', () => {
    const entry = buildEntry();
    const olderCtx = buildContext(buildMessage('m-older'));
    const promotedCtx = buildContext(buildMessage('m-promoted'));
    entry.skippedContexts = [olderCtx];
    const lost: LostSkippedPayload = { skippedCount: 1, skippedContexts: [promotedCtx] };

    const plan = buildReleaseCyclePlan(entry, lost);

    if (plan.kind !== 'release') {
      throw new Error(`expected a release plan, got ${plan.kind}`);
    }
    expect(plan.promoted).toBe(true);
    expect(plan.survivor).toBe(promotedCtx);
    expect(plan.previousJobId).toBeNull();
    expect(plan.skipped).toEqual([{ messageId: 'm-older', authorId: 'user-1' }]);
    expect(plan.skippedContexts).toEqual([olderCtx]);
  });

  it('idles out with a lost count when nothing is held and nothing is promotable', () => {
    const freshEntry = buildEntry();
    expect(buildReleaseCyclePlan(freshEntry)).toEqual({ kind: 'idle', lostCount: 0 });

    const entryWithCountOnly = buildEntry();
    const lost: LostSkippedPayload = { skippedCount: 4, skippedContexts: [] };
    expect(buildReleaseCyclePlan(entryWithCountOnly, lost)).toEqual({
      kind: 'idle',
      lostCount: 4,
    });
  });
});

describe('turn mode on the wire', () => {
  const incognito = { usesPast: true, leavesTrace: false, knowsYou: true };
  const fresh = { usesPast: false, leavesTrace: true, knowsYou: true };

  const withMode = (id: string, turnMode: typeof incognito): HeldTriggerContext => ({
    ...buildContext(buildMessage(id)),
    turnMode,
  });

  it('records a displaced trigger with its own mode', () => {
    const entry = buildEntry();
    entry.newest = withMode('m-old', incognito);

    recordHeldTriggerInEntry(entry, withMode('m-new', fresh));

    expect(entry.skipped).toEqual([
      { messageId: 'm-old', authorId: 'user-1', turnMode: incognito },
    ]);
  });

  it('keeps each mode when lost contexts merge into the survivor release', () => {
    const entry = buildEntry();
    // Built in timestamp order: the merge sorts oldest first.
    const lostCtx = withMode('m-lost', incognito);
    const oldCtx = withMode('m-old', fresh);
    entry.newest = buildContext(buildMessage('m-new'));
    entry.skippedContexts = [oldCtx];
    const lost: LostSkippedPayload = { skippedCount: 1, skippedContexts: [lostCtx] };

    const plan = buildReleaseCyclePlan(entry, lost);

    if (plan.kind !== 'release') {
      throw new Error(`expected a release plan, got ${plan.kind}`);
    }
    expect(plan.skipped).toEqual([
      { messageId: 'm-lost', authorId: 'user-1', turnMode: incognito },
      { messageId: 'm-old', authorId: 'user-1', turnMode: fresh },
    ]);
  });

  it('keeps each mode on the entries left behind by a promotion', () => {
    const entry = buildEntry();
    entry.skippedContexts = [withMode('m-older', incognito)];
    const lost: LostSkippedPayload = {
      skippedCount: 1,
      skippedContexts: [withMode('m-promoted', fresh)],
    };

    const plan = buildReleaseCyclePlan(entry, lost);

    if (plan.kind !== 'release') {
      throw new Error(`expected a release plan, got ${plan.kind}`);
    }
    expect(plan.survivor.turnMode).toEqual(fresh);
    expect(plan.skipped).toEqual([
      { messageId: 'm-older', authorId: 'user-1', turnMode: incognito },
    ]);
  });

  it('buildSubmitChatJobInput carries turnMode and never skippedContexts', () => {
    const context = buildContext(buildMessage('m-1'));

    const submit = buildSubmitChatJobInput(
      context.input,
      context.resolved,
      vi.fn().mockResolvedValue('allowed'),
      { skipUserMessageSave: true, skippedContexts: [context], turnMode: fresh }
    );

    expect(submit.turnMode).toEqual(fresh);
    expect(submit).not.toHaveProperty('skippedContexts');
  });
});

describe('mergeLostPayloads', () => {
  it('accumulates counts and concatenates contexts without mutating its inputs', () => {
    const ctx1 = buildContext(buildMessage('m-1'));
    const ctx2 = buildContext(buildMessage('m-2'));
    const ctx3 = buildContext(buildMessage('m-3'));
    const existing: LostSkippedPayload = { skippedCount: 2, skippedContexts: [ctx1, ctx2] };
    const incoming: LostSkippedPayload = { skippedCount: 1, skippedContexts: [ctx3] };

    const merged = mergeLostPayloads(existing, incoming);

    expect(merged).toEqual({ skippedCount: 3, skippedContexts: [ctx1, ctx2, ctx3] });
    expect(existing.skippedContexts).toHaveLength(2);
    expect(incoming.skippedContexts).toHaveLength(1);
  });

  it('returns the existing payload as-is when incoming is undefined', () => {
    const existing: LostSkippedPayload = {
      skippedCount: 2,
      skippedContexts: [buildContext(buildMessage('m-1'))],
    };
    expect(mergeLostPayloads(existing, undefined)).toBe(existing);
  });

  it('copies the incoming payload when existing is undefined, leaving the input array unshared', () => {
    const incomingCtx = buildContext(buildMessage('m-1'));
    const incoming: LostSkippedPayload = { skippedCount: 1, skippedContexts: [incomingCtx] };

    const merged = mergeLostPayloads(undefined, incoming);

    expect(merged).toEqual({ skippedCount: 1, skippedContexts: [incomingCtx] });
    expect(merged?.skippedContexts).not.toBe(incoming.skippedContexts);
  });

  it('pins the actual behavior: duplicates pass through and no cap is applied', () => {
    const dupCtx = buildContext(buildMessage('m-dup'));
    const existing: LostSkippedPayload = { skippedCount: 1, skippedContexts: [dupCtx] };
    const incoming: LostSkippedPayload = {
      skippedCount: COALESCING.MAX_SKIPPED_MESSAGES,
      skippedContexts: [dupCtx, dupCtx],
    };

    const merged = mergeLostPayloads(existing, incoming);

    expect(merged?.skippedCount).toBe(1 + COALESCING.MAX_SKIPPED_MESSAGES);
    expect(merged?.skippedContexts).toHaveLength(3);
  });
});

describe('recordHeldTriggerInEntry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('places the first held trigger of a fresh entry as newest with no skipped rows', () => {
    const entry = buildEntry();
    const ctx = buildContext(buildMessage('m-1'));

    recordHeldTriggerInEntry(entry, ctx);

    expect(entry.newest).toBe(ctx);
    expect(entry.skipped).toEqual([]);
    expect(entry.skippedContexts).toEqual([]);
  });

  it('displaces an older newest into skipped, keeping skipped and skippedContexts aligned', () => {
    const entry = buildEntry();
    const oldCtx = buildContext(buildMessage('m-old'));
    const newCtx = buildContext(buildMessage('m-new'));
    entry.newest = oldCtx;

    recordHeldTriggerInEntry(entry, newCtx);

    expect(entry.newest).toBe(newCtx);
    expect(entry.skipped).toEqual([{ messageId: 'm-old', authorId: 'user-1' }]);
    expect(entry.skippedContexts).toEqual([oldCtx]);
  });

  it('sends an older-than-newest arrival straight to skipped and keeps the incumbent newest', () => {
    const entry = buildEntry();
    // Constructed first = oldest timestamp, so the arrival is genuinely older.
    const olderCtx = buildContext(buildMessage('m-older'));
    const newerCtx = buildContext(buildMessage('m-newer'));
    entry.newest = newerCtx;

    recordHeldTriggerInEntry(entry, olderCtx);

    expect(entry.newest).toBe(newerCtx);
    expect(entry.skipped).toEqual([{ messageId: 'm-older', authorId: 'user-1' }]);
    expect(entry.skippedContexts).toEqual([olderCtx]);
  });

  it('sends a trigger strictly older than the released survivor straight to skipped', () => {
    const entry = buildEntry();
    // Constructed first = oldest timestamp, so the arrival predates the survivor.
    const olderCtx = buildContext(buildMessage('m-before-survivor'));
    const survivorCtx = buildContext(buildMessage('m-survivor'));
    entry.survivorCreatedTimestamp = survivorCtx.input.message.createdTimestamp;

    recordHeldTriggerInEntry(entry, olderCtx);

    expect(entry.newest).toBeNull();
    expect(entry.skipped).toEqual([{ messageId: 'm-before-survivor', authorId: 'user-1' }]);
    expect(entry.skippedContexts).toEqual([olderCtx]);
  });

  it('trims both skipped lists at COALESCING.MAX_SKIPPED_MESSAGES, dropping oldest first', () => {
    const entry = buildEntry();
    const firstWave: HeldTriggerContext[] = [];
    for (let i = 0; i < COALESCING.MAX_SKIPPED_MESSAGES; i++) {
      firstWave.push(buildContext(buildMessage(`m-s${i}`)));
    }
    const extraCtx = buildContext(buildMessage('m-extra'));
    // Built last = newest timestamp: every arrival below is older than newest.
    entry.newest = buildContext(buildMessage('m-newest'));
    for (const ctx of firstWave) {
      recordHeldTriggerInEntry(entry, ctx);
    }
    expect(entry.skipped).toHaveLength(COALESCING.MAX_SKIPPED_MESSAGES);

    recordHeldTriggerInEntry(entry, extraCtx);

    expect(entry.skipped).toHaveLength(COALESCING.MAX_SKIPPED_MESSAGES);
    expect(entry.skippedContexts[0]).toBe(firstWave[1]);
    expect(entry.skippedContexts.at(-1)).toBe(extraCtx);
    expect(entry.skipped[0]).toEqual({ messageId: 'm-s1', authorId: 'user-1' });
    expect(entry.skipped.at(-1)).toEqual({ messageId: 'm-extra', authorId: 'user-1' });
  });
});
