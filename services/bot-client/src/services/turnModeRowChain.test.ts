/**
 * Every history row a turn writes records the privacy mode the turn ran under.
 *
 * These tests run the real bot-side chain from the tracked, persisted or
 * submitted turn to the payload the gateway client receives. Only Discord,
 * Redis, the queue, the gateway client, context building and the pre-submit
 * gates are faked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, TextChannel, type Client, type Message } from 'discord.js';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { type MaintenanceFlag } from '@tzurot/common-types/services/MaintenanceFlag';
import { type TypingChannel } from '@tzurot/common-types/types/discord-types';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { TURN_MODE_ALL_OFF, type TurnMode } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { resolveStoredTurnMode } from '@tzurot/common-types/utils/storedTurnMode';
import { MessageHandler } from '../handlers/MessageHandler.js';
import type { IPersonalityLoader } from '../types/IPersonalityLoader.js';
import type { DeferredCommandContext } from '../utils/commandContext/types.js';
import type { WebhookManager } from '../utils/WebhookManager.js';
import { ConversationPersistence } from './ConversationPersistence.js';
import { DiscordResponseSender } from './DiscordResponseSender.js';
import { JobFailureListener } from './JobFailureListener.js';
import { JobTracker, type MessageJobContext } from './JobTracker.js';
import { MultiTagCoordinator } from './MultiTagCoordinator.js';
import { MultiTagPersistence } from './MultiTagPersistence.js';
import { MultiTagRecovery } from './MultiTagRecovery.js';
import { OrphanedJobNotifier } from './OrphanedJobNotifier.js';
import { ResponseOrderingService } from './ResponseOrderingService.js';
import { SingleJobContextRecorder, SingleJobPersistence } from './SingleJobPersistence.js';
import { SingleJobRecovery } from './SingleJobRecovery.js';
import { SlotDeliveryService } from './SlotDeliveryService.js';
import { PersonalityChatManager } from './character/PersonalityChatManager.js';
import { runCharacterTurn } from './character/characterTurn.js';

const fakes = vi.hoisted(() => ({
  persistAssistantMessage: vi.fn(),
  persistUserMessage: vi.fn(),
  generate: vi.fn(),
  resolveUserContext: vi.fn(),
  registry: {} as Record<string, unknown>,
}));

vi.mock('../utils/gatewayClients.js', () => ({
  getServiceClient: () => ({
    persistAssistantMessage: fakes.persistAssistantMessage,
    persistUserMessage: fakes.persistUserMessage,
  }),
  clientsFor: () => ({ userClient: {} }),
  clientsForUser: () => ({ userClient: {} }),
}));

vi.mock('../utils/gatewayServiceCalls.js', () => ({
  generate: fakes.generate,
  confirmDelivery: vi.fn().mockResolvedValue(undefined),
  updateDiagnosticResponseIds: vi.fn().mockResolvedValue(undefined),
  setDmSessionPersonality: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../redis.js', () => ({
  redis: { get: async () => null, set: async () => 'OK', del: async () => 0 },
  redisService: {
    storeWebhookMessage: vi.fn().mockResolvedValue(undefined),
    getWebhookPersonality: vi.fn(),
    getTTSAudio: vi.fn().mockResolvedValue(null),
    checkHealth: vi.fn(),
    close: vi.fn(),
  },
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  };
});

vi.mock('../utils/retentionGatewayCalls.js', () => ({
  reportPersonaDmUndeliverable: vi.fn(),
}));

vi.mock('../observability/ErrorChannelReporter.js', () => ({
  reportJobError: vi.fn(),
  reportDeliveryFailure: vi.fn(),
  reportQuotaFallbackRescue: vi.fn(),
}));

vi.mock('../utils/nsfwVerification.js', () => ({
  handleNsfwVerification: vi.fn().mockResolvedValue({ allowed: true, wasNewVerification: false }),
  sendVerificationConfirmation: vi.fn().mockResolvedValue(undefined),
  isNsfwChannel: vi.fn().mockReturnValue(false),
  isDMChannel: vi.fn().mockReturnValue(false),
  checkNsfwVerification: vi
    .fn()
    .mockResolvedValue({ kind: 'ok', value: { nsfwVerified: true, nsfwVerifiedAt: null } }),
}));

// The slash turn's collaborators outside the row-writing chain.
vi.mock('./serviceRegistry.js', () => ({
  getPersonalityLoader: () => fakes.registry.personalityLoader,
  getMessageContextBuilder: () => fakes.registry.contextBuilder,
  getConversationPersistence: () => fakes.registry.conversationPersistence,
  getJobTracker: () => fakes.registry.jobTracker,
}));
vi.mock('./contextBuilder/UserContextResolver.js', () => ({
  resolveUserContext: fakes.resolveUserContext,
}));
vi.mock('./character/slashChatGates.js', () => ({
  runSlashChatGates: vi.fn().mockResolvedValue(false),
}));
vi.mock('./character/chatConfigResolution.js', () => ({
  resolveChatLlmConfig: vi.fn().mockResolvedValue({ config: { model: 'm' }, source: 'hardcoded' }),
  buildExtendedContextSettings: vi.fn().mockReturnValue({
    maxMessages: 50,
    maxAge: null,
    maxImages: 10,
    sources: { maxMessages: 'hardcoded', maxAge: 'hardcoded', maxImages: 'hardcoded' },
  }),
}));

/** Keeps past and persona, leaves no trace. */
const SESSION = { usesPast: true, leavesTrace: false, knowsYou: true } satisfies TurnMode;
/** Ignores the past but still leaves a trace, so it takes no old marks. */
const FRESH = { usesPast: false, leavesTrace: true, knowsYou: true } satisfies TurnMode;

const SESSION_ROW = { turnMode: SESSION, incognito: true, incognitoKind: 'session' };

const PAST_SWEEP_MS = 41 * 60 * 1000;

function buildPersonality(name: string): LoadedPersonality {
  return {
    id: `id-${name}`,
    name,
    displayName: name,
    slug: name,
    errorMessage: `${name} stumbles.`,
  } as unknown as LoadedPersonality;
}

const PERSONALITIES = [buildPersonality('alice'), buildPersonality('bob')];
const [ALICE, BOB] = PERSONALITIES;

const personalityService = {
  loadPersonality: async (nameOrId: string) =>
    PERSONALITIES.find(p => p.id === nameOrId || p.slug === nameOrId) ?? null,
  loadPersonalityStrict: async (nameOrId: string) =>
    PERSONALITIES.find(p => p.id === nameOrId || p.slug === nameOrId) ?? null,
} as unknown as IPersonalityLoader;

/** A Redis double holding real values, so a second process reads what the first wrote. */
function buildFakeRedis(): Redis {
  const store = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const commands = {
    set: async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    },
    get: async (key: string) => store.get(key) ?? null,
    del: async (key: string) => (store.delete(key) ? 1 : 0),
    mget: async (...keys: string[]) => keys.map(key => store.get(key) ?? null),
    scan: async (_cursor: string, _match: string, pattern: string) => [
      '0',
      [...store.keys()].filter(key => key.startsWith(pattern.replace(/\*$/, ''))),
    ],
    sadd: async (key: string, ...members: string[]) => {
      sets.set(key, new Set([...(sets.get(key) ?? []), ...members]));
      return members.length;
    },
    srem: async (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0),
    sismember: async (key: string, member: string) => (sets.get(key)?.has(member) ? 1 : 0),
    expire: async () => 1,
  };
  const multi = () => {
    const queued: (() => Promise<unknown>)[] = [];
    const pipeline: Record<string, unknown> = {
      exec: async () => Promise.all(queued.map(async run => [null, await run()])),
    };
    for (const [name, command] of Object.entries(commands)) {
      pipeline[name] = (...args: unknown[]) => {
        queued.push(async () => (command as (...a: unknown[]) => Promise<unknown>)(...args));
        return pipeline;
      };
    }
    return pipeline;
  };
  return { ...commands, multi } as unknown as Redis;
}

/** A guild text channel that passes the `instanceof` check the sender makes. */
function buildChannel() {
  let echoes = 0;
  const channel = Object.create(TextChannel.prototype);
  Object.assign(channel, {
    id: 'channel-1',
    name: 'general',
    type: ChannelType.GuildText,
    guildId: 'guild-1',
    guild: { id: 'guild-1', name: 'Guild' },
    client: { user: { id: 'bot-1' } },
    sendTyping: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockImplementation(async () => ({
      id: `echo-${++echoes}`,
      channel,
      author: { id: 'user-1' },
      client: { user: { id: 'bot-1' } },
      createdAt: new Date('2026-07-01T10:00:00.000Z'),
      delete: vi.fn().mockResolvedValue(undefined),
    })),
  });
  return channel as TextChannel;
}

function buildMessage(channel: TextChannel): Message {
  const message = {
    id: 'msg-1',
    channel,
    guildId: 'guild-1',
    guild: channel.guild,
    author: { id: 'user-1' },
    client: { user: { id: 'bot-1' } },
    embeds: [],
    reference: null,
    createdAt: new Date('2026-07-01T10:00:00.000Z'),
    createdTimestamp: Date.parse('2026-07-01T10:00:00.000Z'),
    reply: vi.fn().mockResolvedValue(undefined),
  } as unknown as Message;
  Object.assign(channel, { messages: { fetch: vi.fn().mockResolvedValue(message) } });
  return message;
}

/**
 * One bot process. Passing the same `redis` to a second call is a restart:
 * every in-memory object is new and only Redis carries over.
 */
function buildProcess(redis: Redis = buildFakeRedis()) {
  const channel = buildChannel();
  const message = buildMessage(channel);
  const discordClient = {
    channels: { fetch: async () => channel },
  } as unknown as Client;

  let sends = 0;
  const sendAsPersonality = vi.fn().mockImplementation(async () => ({ id: `sent-${++sends}` }));
  const responseSender = new DiscordResponseSender({
    sendAsPersonality,
  } as unknown as WebhookManager);
  const conversationPersistence = new ConversationPersistence();
  const slotDelivery = new SlotDeliveryService({
    responseSender,
    persistence: conversationPersistence,
  });

  const ordering = new ResponseOrderingService();
  const singlePersistence = new SingleJobPersistence(redis);
  const tracker = new JobTracker(ordering, new SingleJobContextRecorder(singlePersistence));
  const multiTagPersistence = new MultiTagPersistence(redis);

  const getState = vi.fn().mockResolvedValue('active');
  const getJob = vi.fn().mockResolvedValue({ getState, failedReason: 'worker crashed' });
  const queue = { getJob } as unknown as Queue;

  const submitChatJob = vi.fn();
  const coordinator = new MultiTagCoordinator({
    chatManager: { submitChatJob } as unknown as PersonalityChatManager,
    jobTracker: tracker,
    orderingService: ordering,
    slotDelivery,
    persistence: multiTagPersistence,
    queue,
  });

  const messageHandler = new MessageHandler({
    processors: [],
    responseSender,
    persistence: conversationPersistence,
    jobTracker: tracker,
    slotDelivery,
    coordinator,
    personalityService,
    client: discordClient,
    maintenanceFlag: {
      isActive: vi.fn().mockResolvedValue(false),
    } as unknown as MaintenanceFlag,
  });

  const notifier = new OrphanedJobNotifier({
    jobTracker: tracker,
    orderingService: ordering,
    messageHandler,
    queue,
    persistence: multiTagPersistence,
  });
  tracker.setOrphanHandler(jobId => notifier.handle(jobId));

  const listener = new JobFailureListener(tracker, ordering, coordinator, messageHandler);

  return {
    redis,
    channel,
    message,
    discordClient,
    sendAsPersonality,
    responseSender,
    conversationPersistence,
    ordering,
    tracker,
    singlePersistence,
    multiTagPersistence,
    coordinator,
    submitChatJob,
    getState,
    queue,
    messageHandler,
    listener,
  };
}

type BotProcess = ReturnType<typeof buildProcess>;

function messageContext(bot: BotProcess, turnMode: TurnMode | undefined): MessageJobContext {
  return {
    kind: 'message',
    channel: bot.channel as unknown as TypingChannel,
    guildId: 'guild-1',
    clientId: 'bot-1',
    userMessageTime: new Date(),
    personality: ALICE,
    personaId: 'persona-1',
    message: bot.message,
    userMessageContent: 'hello',
    isAutoResponse: false,
    ...(turnMode !== undefined && { turnMode }),
  };
}

function success(requestId: string, content = 'a reply'): LLMGenerationResult {
  return { requestId, success: true, content };
}

function failure(requestId: string): LLMGenerationResult {
  return { requestId, success: false, error: 'model refused' };
}

/** Start a two-character fan-out whose slots ran under the given modes. */
async function fanOut(bot: BotProcess, modes: [TurnMode, TurnMode]): Promise<void> {
  bot.submitChatJob.mockImplementation(
    async ({ personality }: { personality: LoadedPersonality }) => ({
      kind: 'submitted',
      jobId: `llm-req-${personality.slug}`,
      trackingContext: {
        ...messageContext(bot, personality === ALICE ? modes[0] : modes[1]),
        personality,
      } satisfies MessageJobContext,
    })
  );
  await bot.coordinator.startFanOut({
    message: bot.message,
    channel: bot.channel as unknown as TypingChannel,
    slots: PERSONALITIES.map(personality => ({
      personality,
      source: 'mention',
      isAutoResponse: false,
    })),
    content: 'hello',
    truncated: false,
    maxTags: 5,
  });
}

const assistantRows = (): Record<string, unknown>[] =>
  fakes.persistAssistantMessage.mock.calls.map(call => call[0] as Record<string, unknown>);

const userRows = (): { messageMetadata?: Record<string, unknown> }[] =>
  fakes.persistUserMessage.mock.calls.map(
    call => call[0] as { messageMetadata?: Record<string, unknown> }
  );

const rowFor = (personality: LoadedPersonality): Record<string, unknown> | undefined =>
  assistantRows().find(row => row.personalityId === personality.id);

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  const stored = { ok: true, data: { created: true, matched: true } };
  fakes.persistAssistantMessage.mockResolvedValue(stored);
  fakes.persistUserMessage.mockResolvedValue(stored);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('failure notices', () => {
  it('records the tracked mode on the row the failure listener writes', async () => {
    const bot = buildProcess();
    bot.tracker.trackJob('llm-req-1', messageContext(bot, SESSION));

    await bot.listener.handleTerminalEvent('failed', 'llm-req-1', 'worker crashed');

    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]).toMatchObject(SESSION_ROW);
  });

  it('records the tracked mode on the row the orphan sweep writes', async () => {
    const bot = buildProcess();
    bot.tracker.trackJob('llm-req-1', messageContext(bot, SESSION));

    await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]).toMatchObject(SESSION_ROW);
  });

  it('records each slot’s own mode on the multi-character timeout rows', async () => {
    const bot = buildProcess();
    await fanOut(bot, [SESSION, FRESH]);
    const [entry] = await bot.multiTagPersistence.scanAllEntries();

    await bot.coordinator.handleSafetyTimeoutPublic(entry.groupId);

    expect(assistantRows()).toHaveLength(2);
    expect(rowFor(ALICE)).toMatchObject(SESSION_ROW);
    expect(rowFor(BOB)).toMatchObject({ turnMode: FRESH });
    expect(rowFor(BOB)).not.toHaveProperty('incognito');
  });

  it('records the tracked mode on the slash error notice row', async () => {
    const bot = buildProcess();
    bot.tracker.trackJob('llm-req-1', {
      kind: 'slash',
      channel: bot.channel as unknown as TypingChannel,
      guildId: 'guild-1',
      clientId: 'bot-1',
      userMessageTime: new Date(),
      personality: ALICE,
      personaId: 'persona-1',
      characterSlug: 'alice',
      isWeighInMode: false,
      userId: 'user-1',
      turnMode: SESSION,
      triggerMessageIds: ['echo-1'],
    });

    await bot.messageHandler.handleJobResult('llm-req-1', failure('req-1'));

    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]).toMatchObject(SESSION_ROW);
    // The marks and the ids together are what let the gateway mark the user row.
    expect(assistantRows()[0]).toMatchObject({ triggerMessageIds: ['echo-1'] });
  });
});

describe('reply rows', () => {
  it('records the tracked mode on a normal reply row', async () => {
    const bot = buildProcess();
    bot.tracker.trackJob('llm-req-1', messageContext(bot, FRESH));

    await bot.messageHandler.handleJobResult('llm-req-1', success('req-1'));

    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]).toMatchObject({ content: 'a reply', turnMode: FRESH });
    expect(assistantRows()[0]).not.toHaveProperty('incognito');
  });

  it('records the tracked mode on a partial reply row', async () => {
    const bot = buildProcess();
    bot.sendAsPersonality
      .mockResolvedValueOnce({ id: 'chunk-1' })
      .mockRejectedValueOnce(new Error('webhook 500'));
    bot.tracker.trackJob('llm-req-1', messageContext(bot, SESSION));

    // Long enough for the sender to split it into two chunks.
    await bot.messageHandler.handleJobResult(
      'llm-req-1',
      success('req-1', 'word '.repeat(450).trim())
    );

    const partial = assistantRows().find(row =>
      (row.chunkMessageIds as string[]).includes('chunk-1')
    );
    expect(partial).toMatchObject(SESSION_ROW);
    for (const row of assistantRows()) {
      expect(row).toMatchObject(SESSION_ROW);
    }
  });

  it('records each slot’s own mode on a multi-character reply', async () => {
    const bot = buildProcess();
    await fanOut(bot, [SESSION, FRESH]);

    await bot.coordinator.handleJobResult('llm-req-alice', success('req-alice'));
    await bot.coordinator.handleJobResult('llm-req-bob', success('req-bob'));

    expect(assistantRows()).toHaveLength(2);
    expect(rowFor(ALICE)).toMatchObject(SESSION_ROW);
    expect(rowFor(BOB)).toMatchObject({ turnMode: FRESH });
    expect(rowFor(BOB)).not.toHaveProperty('incognito');
  });
});

describe('recovery after a restart', () => {
  it('records the persisted mode for a recovered single job', async () => {
    const before = buildProcess();
    before.tracker.trackJob('llm-req-1', messageContext(before, SESSION));
    await settle();

    const after = buildProcess(before.redis);
    await new SingleJobRecovery({
      persistence: after.singlePersistence,
      jobTracker: after.tracker,
      personalityService,
      discordClient: after.discordClient,
      responseSender: after.responseSender,
    }).run();
    await after.listener.handleTerminalEvent('failed', 'llm-req-1', 'worker crashed');

    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]).toMatchObject(SESSION_ROW);
  });

  it('records each slot’s own persisted mode for a recovered multi-character turn', async () => {
    const before = buildProcess();
    await fanOut(before, [SESSION, FRESH]);

    const after = buildProcess(before.redis);
    after.getState.mockResolvedValue('failed');
    await new MultiTagRecovery({
      persistence: after.multiTagPersistence,
      coordinator: after.coordinator,
      personalityService,
      discordClient: after.discordClient,
      queue: after.queue,
    }).run();
    await settle();

    expect(assistantRows()).toHaveLength(2);
    expect(rowFor(ALICE)).toMatchObject(SESSION_ROW);
    expect(rowFor(BOB)).toMatchObject({ turnMode: FRESH });
    expect(rowFor(BOB)).not.toHaveProperty('incognito');
  });
});

describe('triggering user rows', () => {
  function buildChatManager(bot: BotProcess): PersonalityChatManager {
    return new PersonalityChatManager({
      contextBuilder: {
        buildContext: vi.fn().mockResolvedValue({
          context: { attachments: [], turnMode: SESSION },
          personaId: 'persona-1',
          messageContent: 'hello',
          triggerMessage: bot.message,
          triggerEmbedsXml: [],
        }),
      } as never,
      persistence: bot.conversationPersistence,
    });
  }

  it('records the mode on a submitted turn’s user row and hands it to the reply', async () => {
    const bot = buildProcess();
    fakes.generate.mockResolvedValue({ jobId: 'llm-req-1', requestId: 'req-1' });

    const submitted = await buildChatManager(bot).submitChatJob({
      message: bot.message,
      personality: ALICE,
      content: 'hello',
    });

    expect(userRows()).toHaveLength(1);
    expect(userRows()[0].messageMetadata).toEqual({ turnMode: SESSION });
    expect(submitted).toMatchObject({ trackingContext: { turnMode: SESSION } });
  });

  it('records the mode on a held turn’s user row', async () => {
    const bot = buildProcess();

    const saved = await buildChatManager(bot).saveUserMessage({
      message: bot.message,
      personality: ALICE,
      content: 'hello',
    });
    expect(userRows()).toHaveLength(1);
    expect(userRows()[0].messageMetadata).toEqual({ turnMode: SESSION });
    expect(resolveStoredTurnMode(userRows()[0].messageMetadata)).toEqual(SESSION);
    expect(saved).toEqual({ kind: 'saved', turnMode: SESSION });
  });
});

describe('slash turn', () => {
  async function runSlashTurn(bot: BotProcess, turnMode: TurnMode, incognito: boolean) {
    fakes.registry.personalityLoader = personalityService;
    fakes.registry.conversationPersistence = bot.conversationPersistence;
    fakes.registry.jobTracker = bot.tracker;
    fakes.registry.contextBuilder = {
      buildContext: vi.fn().mockResolvedValue({
        context: { messageContent: 'hi there' },
        personaId: 'persona-1',
        personaName: null,
        messageContent: 'hi there',
      }),
    };
    fakes.resolveUserContext.mockResolvedValue({
      internalUserId: 'internal-1',
      discordUserId: 'user-1',
      personaId: 'persona-1',
      personaName: null,
      history: [],
      turnMode,
    });
    fakes.generate.mockResolvedValue({ jobId: 'llm-req-1', requestId: 'req-1' });

    const context = {
      interaction: {
        client: { user: { id: 'bot-1' } },
        options: { getString: () => null, getBoolean: () => null },
        replied: false,
        deferred: true,
      },
      user: { id: 'user-1', displayName: 'User' },
      member: { displayName: 'User' },
      guild: bot.channel.guild,
      guildId: 'guild-1',
      channel: bot.channel,
      isEphemeral: false,
      editReply: vi.fn().mockResolvedValue(undefined),
      deleteReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    } as unknown as DeferredCommandContext;

    await runCharacterTurn(context, {
      characterArg: 'alice',
      message: 'hi there',
      filters: { excludePrivate: false, onlyMine: false },
      incognitoOption: incognito,
    });
    await bot.messageHandler.handleJobResult('llm-req-1', success('req-1'));
  }

  it('records the mode on the echoed user row and on the reply row', async () => {
    await runSlashTurn(buildProcess(), SESSION, false);

    expect(userRows()).toHaveLength(1);
    expect(userRows()[0].messageMetadata).toEqual({ turnMode: SESSION });
    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]).toMatchObject(SESSION_ROW);
  });

  it('records all off on both rows of an anonymous summon', async () => {
    // The gateway's resolver answers `knowsYou` for every turn.
    await runSlashTurn(buildProcess(), FRESH, true);

    expect(userRows()).toHaveLength(1);
    expect(assistantRows()).toHaveLength(1);
    expect(resolveStoredTurnMode(assistantRows()[0])).toEqual(TURN_MODE_ALL_OFF);
    expect(resolveStoredTurnMode(userRows()[0].messageMetadata)).toEqual(TURN_MODE_ALL_OFF);
    // The user row's old marks alone resolve to all off, so pin the stored mode.
    expect(userRows()[0].messageMetadata).toMatchObject({ turnMode: TURN_MODE_ALL_OFF });
  });
});
