/**
 * Shared-reply chain: a real CoalescingHoldRegistry holds triggers through a real
 * PersonalityChatManager, releases the newest one, and the real submitChatJob builds
 * the job. Only Discord, the gateway client, the context builder's stored-turn lookup
 * and the persistence port are faked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ChannelType, Collection, type Message } from 'discord.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import { PersonalityChatManager } from './PersonalityChatManager.js';
import { CoalescingHoldRegistry } from '../CoalescingHoldRegistry.js';
import type { ResolvedSlot } from '../SlotResolver.js';

vi.mock('../../utils/nsfwVerification.js', () => ({
  handleNsfwVerification: vi.fn().mockResolvedValue({ allowed: true, wasNewVerification: false }),
  sendVerificationConfirmation: vi.fn().mockResolvedValue(undefined),
  isNsfwChannel: vi.fn().mockReturnValue(false),
  isDMChannel: vi.fn().mockReturnValue(false),
  checkNsfwVerification: vi
    .fn()
    .mockResolvedValue({ kind: 'ok', value: { nsfwVerified: true, nsfwVerifiedAt: null } }),
}));

vi.mock('../../utils/gatewayClients.js', () => ({
  clientsForUser: vi.fn(() => ({
    userClient: {
      actor: 'user-123',
      resolveUserLlmConfig: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          config: {
            model: 'test-model',
            provider: 'openrouter',
            maxMessages: 50,
            maxAge: null,
            maxImages: 10,
          },
          source: 'personality',
        },
      }),
    },
    ownerClient: { actor: 'mock-owner' },
  })),
}));

vi.mock('../../utils/gatewayServiceCalls.js', () => ({
  generate: vi.fn(),
}));

import { generate } from '../../utils/gatewayServiceCalls.js';

const SHARED_CHANNEL = 'channel-1';
const PERSONALITY_ID = 'pers-1';

/** Everything on: the ordinary chat mode. */
const PERMISSIVE: TurnMode = { usesPast: true, leavesTrace: true, knowsYou: true };
/** No trace: the person who turned on the privacy mode. */
const NO_TRACE: TurnMode = { usesPast: true, leavesTrace: false, knowsYou: true };
/** No past: the person who turned off usage of past conversations. */
const NO_PAST: TurnMode = { usesPast: false, leavesTrace: true, knowsYou: true };

function buildPersonality(): LoadedPersonality {
  return {
    id: PERSONALITY_ID,
    name: 'Alice',
    displayName: 'Alice',
    slug: 'alice',
    systemPrompt: 'You are a test bot',
    voiceEnabled: false,
    model: 'test-model',
    provider: 'openrouter',
  } as unknown as LoadedPersonality;
}

function buildMessage(id: string, authorId: string, createdTimestamp: number): Message {
  return {
    id,
    guildId: 'test-guild',
    author: { id: authorId, username: authorId, globalName: authorId, bot: false },
    channel: { id: SHARED_CHANNEL, type: ChannelType.GuildText, sendTyping: vi.fn() },
    client: { user: { id: 'bot-123' } },
    createdTimestamp,
    attachments: new Collection(),
    messageSnapshots: new Collection(),
    reply: vi.fn().mockResolvedValue({ id: 'reply-123' }),
  } as unknown as Message;
}

describe('shared reply through the real hold, release and submit chain', () => {
  let modes: Map<string, TurnMode>;
  let persistence: { saveUserMessage: ReturnType<typeof vi.fn> };
  let manager: PersonalityChatManager;
  let registry: CoalescingHoldRegistry;
  const nsfwGate = vi.fn().mockResolvedValue('allowed');
  const slot: ResolvedSlot = {
    personality: buildPersonality(),
    source: 'activation',
    isAutoResponse: true,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    modes = new Map();
    let jobCounter = 0;
    vi.mocked(generate).mockImplementation(async () => ({
      jobId: `job-${++jobCounter}`,
      requestId: `req-${jobCounter}`,
      duplicate: false,
    }));
    persistence = { saveUserMessage: vi.fn().mockResolvedValue(undefined) };
    const contextBuilder = {
      // Like the real builder: the arrival mode passed in options wins over the stored row.
      buildContext: vi.fn(
        async (
          message: Message,
          _personality: unknown,
          _content: unknown,
          options?: { turnMode?: TurnMode }
        ) => ({
          context: {
            attachments: [],
            referencedMessages: [],
            conversationHistory: [],
            turnMode: options?.turnMode ?? modes.get(message.author.id),
          },
          personaId: `persona-${message.author.id}`,
          messageContent: 'hello',
          triggerMessage: message,
          triggerEmbedsXml: undefined,
          referencedMessages: [],
          conversationHistory: [],
        })
      ),
    };
    manager = new PersonalityChatManager({
      contextBuilder: contextBuilder as any,
      persistence: persistence as any,
      denylistCache: {
        isPersonalityDenied: vi.fn().mockReturnValue(false),
        isPersonalityMuted: vi.fn().mockReturnValue(false),
      } as any,
    });
    registry = new CoalescingHoldRegistry(manager as any, async releasedInput => {
      for (const releasedSlot of releasedInput.slots) {
        await registry.submitOrHoldSlot(releasedInput, releasedSlot, nsfwGate);
      }
    });
  });

  afterEach(() => {
    registry.clear();
    vi.useRealTimers();
  });

  function triggerInput(message: Message) {
    return {
      message,
      channel: message.channel,
      slots: [slot],
      content: message.id,
      truncated: false,
      maxTags: 5,
    } as any;
  }

  /**
   * m1 is submitted at once and becomes the awaited job. m2 and m3 are then held
   * behind it, so m2 becomes skipped when m3 (the survivor) arrives. `beforeRelease`
   * runs after the holds and before the release.
   */
  async function holdThreeAndRelease(beforeRelease?: () => void): Promise<void> {
    const first = buildMessage('m1', 'user-0', 1_700_000_000_001);
    await registry.submitOrHoldSlot(triggerInput(first), slot, nsfwGate);
    const second = buildMessage('m2', 'author-a', 1_700_000_000_002);
    const third = buildMessage('m3', 'author-b', 1_700_000_000_003);
    for (const message of [second, third]) {
      await registry.submitOrHoldSlot(triggerInput(message), slot, nsfwGate);
    }
    beforeRelease?.();
    registry.release(SHARED_CHANNEL, PERSONALITY_ID, 'job-1');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  }

  it('runs the reply under the strictest mode, and each person keeps their own row mode', async () => {
    modes.set('user-0', PERMISSIVE);
    modes.set('author-a', NO_TRACE);
    modes.set('author-b', NO_PAST);
    const submitSpy = vi.spyOn(manager, 'submitChatJob');

    await holdThreeAndRelease();

    // The survivor's submit is the second chat submission.
    const survivorCall = vi.mocked(generate).mock.calls[1];
    expect(survivorCall[1]).toMatchObject({
      triggerMessageId: 'm3',
      turnMode: { usesPast: false, leavesTrace: false, knowsYou: true },
      skippedMessages: [{ messageId: 'm2', authorId: 'author-a', turnMode: NO_TRACE }],
    });

    const survivorResult = await submitSpy.mock.results[1].value;
    expect(survivorResult).toMatchObject({
      kind: 'submitted',
      trackingContext: {
        turnMode: { usesPast: false, leavesTrace: false, knowsYou: true },
      },
    });

    // Each person's own row was saved with that person's own mode, once each.
    const savedMode = (messageId: string) =>
      persistence.saveUserMessage.mock.calls.filter(
        ([args]) => (args as { message: Message }).message.id === messageId
      );
    expect(savedMode('m3')).toHaveLength(1);
    expect(savedMode('m3')[0][0]).toMatchObject({ turnMode: NO_PAST });
    expect(savedMode('m2')).toHaveLength(1);
    expect(savedMode('m2')[0][0]).toMatchObject({ turnMode: NO_TRACE });
  });

  it('control: when everyone is all on, the reply and the skipped entry are all on', async () => {
    modes.set('user-0', PERMISSIVE);
    modes.set('author-a', PERMISSIVE);
    modes.set('author-b', PERMISSIVE);

    await holdThreeAndRelease();

    const survivorCall = vi.mocked(generate).mock.calls[1];
    expect(survivorCall[1]).toMatchObject({
      triggerMessageId: 'm3',
      turnMode: PERMISSIVE,
    });
    expect(survivorCall[1]).toMatchObject({
      skippedMessages: [{ messageId: 'm2', authorId: 'author-a', turnMode: PERMISSIVE }],
    });
  });

  it('submits the survivor with the mode it arrived with, not one set during the hold', async () => {
    modes.set('user-0', PERMISSIVE);
    modes.set('author-a', PERMISSIVE);
    modes.set('author-b', NO_PAST);

    // The survivor (author-b) is held under NO_PAST; its stored mode changes before the release.
    await holdThreeAndRelease(() => modes.set('author-b', PERMISSIVE));

    const survivorCall = vi.mocked(generate).mock.calls[1];
    expect(survivorCall[1]).toMatchObject({
      triggerMessageId: 'm3',
      turnMode: { usesPast: false, leavesTrace: true, knowsYou: true },
    });
  });
});
