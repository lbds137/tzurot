/**
 * Real-chain wiring test for Chime In on swept (>retention) character replies.
 *
 * Runs the real chain:
 *   chimeInMessage.execute
 *   → resolveMessageCharacterOrReply
 *   → resolveMessageCharacterOutcome
 *   → botCharacterMessage
 *   → sweptReplyIncognito
 *   → runCharacterTurn (with real slashChatGates, resolveUserContext,
 *     resolveChatLlmConfig, summonRowMode, adjustContextForWeighInMode, and
 *     submitAndTrackJob)
 *
 * Only external boundaries (gateway HTTP calls, service registry handles, and
 * Redis) are faked, proving that incognito inferred from a swept reply flows
 * all the way into `generate(personality, context)` and `jobTracker.trackJob`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, GuildNSFWLevel, type MessageContextMenuCommandInteraction } from 'discord.js';
import { TURN_MODE_ALL_OFF, type TurnMode } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { ANONYMOUS_FOOTER_TAG_CUTOFF_MS } from '../utils/sweptReplyIncognito.js';
import chimeInMessageCommand from './chimeInMessage.js';

const mocks = vi.hoisted(() => ({
  lookupPersonalityFromMessage: vi.fn(),
  generate: vi.fn(),
  loadPersonalityStrict: vi.fn(),
  buildContext: vi.fn(),
  trackJob: vi.fn(),
  getNsfwStatus: vi.fn(),
  resolveUserLlmConfig: vi.fn(),
  routingContextCreate: vi.fn(),
}));

vi.mock('../utils/gatewayServiceCalls.js', () => ({
  lookupPersonalityFromMessage: mocks.lookupPersonalityFromMessage,
  generate: mocks.generate,
}));

vi.mock('../utils/gatewayClients.js', () => ({
  clientsForUser: () => ({
    userClient: {
      actor: 'user-1',
      getNsfwStatus: mocks.getNsfwStatus,
      resolveUserLlmConfig: mocks.resolveUserLlmConfig,
    },
  }),
  getServiceClient: () => ({
    routingContextCreate: mocks.routingContextCreate,
  }),
}));

vi.mock('../services/serviceRegistry.js', () => ({
  getPersonalityLoader: () => ({
    loadPersonalityStrict: mocks.loadPersonalityStrict,
  }),
  getMessageContextBuilder: () => ({
    buildContext: mocks.buildContext,
  }),
  getJobTracker: () => ({
    trackJob: mocks.trackJob,
  }),
  getDenylistCache: () => undefined,
}));

vi.mock('../redis.js', () => ({
  redis: {},
  redisService: { storeWebhookMessage: vi.fn() },
}));

const PERMISSIVE_TURN_MODE: TurnMode = {
  usesPast: true,
  leavesTrace: true,
  knowsYou: true,
};

const POST_CUTOFF_MS = ANONYMOUS_FOOTER_TAG_CUTOFF_MS + 86_400_000;
const PRE_CUTOFF_MS = ANONYMOUS_FOOTER_TAG_CUTOFF_MS - 1;
const MODEL_FOOTER =
  '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)';

const SAMPLE_PERSONALITY = {
  id: 'pers-55',
  name: 'SampleChar',
  displayName: 'SampleChar',
  slug: 'sample-char',
  systemPrompt: 'You are a test character.',
  voiceEnabled: false,
  model: 'anthropic/claude-haiku-4.5',
  provider: 'openrouter',
} as unknown as LoadedPersonality;

function makeSweptGuildInteraction(opts: {
  content: string;
  createdTimestamp?: number;
  continuationFetch?: ReturnType<typeof vi.fn>;
}): {
  interaction: MessageContextMenuCommandInteraction;
  fetchMessages: ReturnType<typeof vi.fn>;
} {
  const targetId = '123456789012345678';
  const fetchMessages = opts.continuationFetch ?? vi.fn().mockResolvedValue([]);
  const client = { user: { id: 'bot-1', tag: 'TestBot' } };
  const guild = { id: 'guild-1', name: 'Test Guild', nsfwLevel: GuildNSFWLevel.Default };
  const channel = {
    id: 'chan-1',
    type: ChannelType.GuildText,
    nsfw: false,
    guild,
    client,
    sendTyping: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(undefined),
    messages: { fetch: fetchMessages },
  };
  const interaction = {
    targetId,
    targetMessage: {
      id: targetId,
      content: opts.content,
      createdTimestamp: opts.createdTimestamp ?? POST_CUTOFF_MS,
      webhookId: 'wh-1',
      applicationId: 'bot-1',
      author: { id: 'wh-author', username: 'SampleChar · TestBot' },
      client,
    },
    user: { id: 'user-1', username: 'tester', displayName: 'Tester', bot: false },
    client,
    guild,
    guildId: 'guild-1',
    member: { displayName: 'Tester' },
    channel,
    channelId: 'chan-1',
    commandName: 'Chime In',
    deferred: true,
    replied: false,
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    deleteReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as MessageContextMenuCommandInteraction;

  return { interaction, fetchMessages };
}

describe('Chime In swept-reply real-chain wiring', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
    vi.clearAllMocks();

    mocks.lookupPersonalityFromMessage.mockResolvedValue(null);
    mocks.loadPersonalityStrict.mockResolvedValue(SAMPLE_PERSONALITY);
    mocks.getNsfwStatus.mockResolvedValue({
      ok: true,
      data: { nsfwVerified: true, nsfwVerifiedAt: null },
    });
    mocks.resolveUserLlmConfig.mockResolvedValue({
      ok: true,
      data: {
        config: {
          model: 'anthropic/claude-haiku-4.5',
          provider: 'openrouter',
          maxMessages: 50,
          maxAge: null,
          maxImages: 10,
        },
        source: 'personality',
      },
    });
    mocks.routingContextCreate.mockResolvedValue({
      ok: true,
      data: {
        userId: 'internal-u1',
        personaId: 'persona-1',
        personaName: 'Tester',
        timezone: undefined,
        contextEpoch: null,
        turnMode: PERMISSIVE_TURN_MODE,
      },
    });
    mocks.buildContext.mockImplementation(
      async (
        _anchor: unknown,
        _personality: unknown,
        _content: unknown,
        options?: { turnMode?: TurnMode; incognito?: boolean }
      ) => ({
        context: {
          attachments: [],
          referencedMessages: [],
          conversationHistory: [],
          activePersonaId: 'persona-1',
          activePersonaName: 'Tester',
          turnMode: options?.turnMode,
          incognito: options?.incognito,
        },
        personaId: 'persona-1',
      })
    );
    mocks.generate.mockResolvedValue({
      jobId: 'job-1',
      requestId: 'req-1',
      duplicate: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flows incognito=true into generate for a swept post-cutoff guild reply with a no-trace footer', async () => {
    const { interaction } = makeSweptGuildInteraction({
      content: 'Old private reply\n-# Mode: 👻',
    });

    await chimeInMessageCommand.execute(interaction);

    expect(mocks.lookupPersonalityFromMessage).toHaveBeenCalledWith('123456789012345678', {
      includeIncognitoEvidence: true,
    });
    expect(mocks.loadPersonalityStrict).toHaveBeenCalledWith('SampleChar', 'user-1');
    expect(mocks.loadPersonalityStrict).toHaveBeenCalledWith('sample-char', 'user-1');
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate).toHaveBeenCalledWith(
      SAMPLE_PERSONALITY,
      expect.objectContaining({
        isWeighIn: true,
        incognito: true,
        activePersonaId: undefined,
        activePersonaName: undefined,
        turnMode: TURN_MODE_ALL_OFF,
      })
    );
    expect(mocks.trackJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        isWeighInMode: true,
        turnMode: TURN_MODE_ALL_OFF,
      })
    );
  });

  it('flows incognito=false into generate for a swept post-cutoff guild reply with a normal model footer', async () => {
    const { interaction } = makeSweptGuildInteraction({
      content: `Old public reply\n${MODEL_FOOTER}`,
    });

    await chimeInMessageCommand.execute(interaction);

    expect(mocks.lookupPersonalityFromMessage).toHaveBeenCalledWith('123456789012345678', {
      includeIncognitoEvidence: true,
    });
    expect(mocks.loadPersonalityStrict).toHaveBeenCalledWith('SampleChar', 'user-1');
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate).toHaveBeenCalledWith(
      SAMPLE_PERSONALITY,
      expect.objectContaining({
        isWeighIn: true,
        incognito: false,
        activePersonaId: 'persona-1',
        activePersonaName: 'Tester',
        turnMode: PERMISSIVE_TURN_MODE,
      })
    );
    expect(mocks.trackJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        isWeighInMode: true,
        turnMode: PERMISSIVE_TURN_MODE,
      })
    );
  });

  it('flows incognito=true into generate for a swept post-cutoff guild reply with no footer and no continuation chunks', async () => {
    const { interaction, fetchMessages } = makeSweptGuildInteraction({
      content: 'Old footerless reply',
    });

    await chimeInMessageCommand.execute(interaction);

    expect(fetchMessages).toHaveBeenCalledWith({ after: '123456789012345678', limit: 19 });
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate).toHaveBeenCalledWith(
      SAMPLE_PERSONALITY,
      expect.objectContaining({
        isWeighIn: true,
        incognito: true,
        activePersonaId: undefined,
        turnMode: TURN_MODE_ALL_OFF,
      })
    );
  });

  it('flows incognito=true into generate for a swept pre-cutoff guild reply with a normal model footer', async () => {
    const { interaction } = makeSweptGuildInteraction({
      content: `Pre-cutoff reply\n${MODEL_FOOTER}`,
      createdTimestamp: PRE_CUTOFF_MS,
    });

    await chimeInMessageCommand.execute(interaction);

    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate).toHaveBeenCalledWith(
      SAMPLE_PERSONALITY,
      expect.objectContaining({
        isWeighIn: true,
        incognito: true,
        activePersonaId: undefined,
        turnMode: TURN_MODE_ALL_OFF,
      })
    );
  });
});
