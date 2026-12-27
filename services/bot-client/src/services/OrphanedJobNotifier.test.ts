/**
 * Tests for the orphaned-job notice.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, type Client, type Message } from 'discord.js';
import type { Job, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { ApiErrorCategory, USER_ERROR_MESSAGES } from '@tzurot/common-types/constants/error';
import { type MaintenanceFlag } from '@tzurot/common-types/services/MaintenanceFlag';
import { type TypingChannel } from '@tzurot/common-types/types/discord-types';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { MessageHandler } from '../handlers/MessageHandler.js';
import type { IPersonalityLoader } from '../types/IPersonalityLoader.js';
import type { ConversationPersistence } from './ConversationPersistence.js';
import { deliverJobResult } from './deliverJobResult.js';
import type { DiscordResponseSender } from './DiscordResponseSender.js';
import { JobTracker, type PendingJobContext } from './JobTracker.js';
import type { MultiTagCoordinator } from './MultiTagCoordinator.js';
import { MultiTagPersistence } from './MultiTagPersistence.js';
import {
  notifyDiscardedJob,
  OrphanedJobNotifier,
  type OrphanedJobNotifierDeps,
} from './OrphanedJobNotifier.js';
import { ResponseOrderingService } from './ResponseOrderingService.js';
import { SlotDeliveryService } from './SlotDeliveryService.js';

vi.mock('../redis.js', () => ({
  // Read by the unknown-reroll path a result with no context falls through to.
  redis: { get: async () => null, set: async () => 'OK', del: async () => 0 },
  redisService: {
    storeWebhookMessage: vi.fn().mockResolvedValue(undefined),
    getWebhookPersonality: vi.fn(),
    getTTSAudio: vi.fn().mockResolvedValue(null),
    checkHealth: vi.fn(),
    close: vi.fn(),
  },
}));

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

const gatewayMocks = vi.hoisted(() => ({
  confirmDelivery: vi.fn(),
  updateDiagnosticResponseIds: vi.fn(),
}));
vi.mock('../utils/gatewayServiceCalls.js', () => gatewayMocks);

vi.mock('../utils/retentionGatewayCalls.js', () => ({
  reportPersonaDmUndeliverable: vi.fn(),
}));

vi.mock('../observability/ErrorChannelReporter.js', () => ({
  reportJobError: vi.fn(),
  reportDeliveryFailure: vi.fn(),
  reportQuotaFallbackRescue: vi.fn(),
}));

const PAST_SWEEP_MS = 41 * 60 * 1000;

const personality = {
  id: 'pers-1',
  name: 'Alice',
  displayName: 'Alice',
  slug: 'alice',
} as unknown as LoadedPersonality;

function buildChannel(id: string, type: ChannelType.DM | ChannelType.GuildText): TypingChannel {
  return {
    id,
    type,
    sendTyping: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue({ delete: vi.fn().mockResolvedValue(undefined) }),
  } as unknown as TypingChannel;
}

function buildFakeRedis(): Redis {
  const store = new Map<string, string>();
  return {
    set: async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    },
    get: async (key: string) => store.get(key) ?? null,
    del: async (key: string) => (store.delete(key) ? 1 : 0),
  } as unknown as Redis;
}

/** All wiring for the real chain: only Discord, the queue, the gateway and Redis are faked. */
function buildChain() {
  gatewayMocks.confirmDelivery.mockResolvedValue(undefined);
  gatewayMocks.updateDiagnosticResponseIds.mockResolvedValue(undefined);

  const ordering = new ResponseOrderingService();
  const tracker = new JobTracker(ordering);

  const sendResponse = vi
    .fn<DiscordResponseSender['sendResponse']>()
    .mockResolvedValue({ chunkMessageIds: ['m1'], chunkCount: 1 });
  const responseSender = { sendResponse } as unknown as DiscordResponseSender;

  const persistence = {
    updateUserMessage: vi.fn().mockResolvedValue(undefined),
    saveAssistantMessage: vi.fn().mockResolvedValue(undefined),
    saveAssistantMessageFromFields: vi.fn().mockResolvedValue(undefined),
  } as unknown as ConversationPersistence;

  const multiTagPersistence = new MultiTagPersistence(buildFakeRedis());
  const coordinator = {
    ownsJob: vi.fn().mockReturnValue(false),
    handleJobResult: vi.fn().mockResolvedValue(undefined),
    staleCheckNeeded: false,
    isStale: vi.fn().mockResolvedValue(false),
    clearStale: vi.fn().mockResolvedValue(undefined),
    getSyntheticTimeout: (jobId: string) => multiTagPersistence.getSyntheticTimeout(jobId),
    clearSyntheticTimeout: (jobId: string) => multiTagPersistence.clearSyntheticTimeout(jobId),
    releaseHold: vi.fn().mockResolvedValue(undefined),
  } as unknown as MultiTagCoordinator;

  const personalityService = {
    loadPersonality: vi.fn().mockResolvedValue(personality),
  } as unknown as IPersonalityLoader;

  const queue = {
    getJob: vi.fn().mockResolvedValue({ getState: vi.fn().mockResolvedValue('active') }),
  } as unknown as Queue;

  const channels = new Map<string, TypingChannel>();
  const messageHandler = new MessageHandler({
    processors: [],
    responseSender,
    persistence,
    jobTracker: tracker,
    slotDelivery: new SlotDeliveryService({ responseSender, persistence }),
    coordinator,
    personalityService,
    client: {
      channels: { fetch: async (id: string) => channels.get(id) ?? null },
    } as unknown as Client,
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

  return {
    ordering,
    tracker,
    messageHandler,
    sendResponse,
    persistence,
    multiTagPersistence,
    personalityService,
    queue,
    channels,
  };
}

function baseContext(channel: TypingChannel, guildId: string | null) {
  return {
    channel,
    guildId,
    clientId: 'bot-1',
    userMessageTime: new Date(),
    personality,
    personaId: 'persona-1',
  };
}

function messageContext(channel: TypingChannel): PendingJobContext {
  return {
    ...baseContext(channel, null),
    kind: 'message',
    message: {
      id: 'msg-1',
      author: { id: 'user-1' },
      channel,
      reply: vi.fn().mockResolvedValue(undefined),
    } as unknown as Message,
    userMessageContent: 'hello',
  };
}

function slashContext(channel: TypingChannel, guildId: string): PendingJobContext {
  return {
    ...baseContext(channel, guildId),
    kind: 'slash',
    characterSlug: 'alice',
    isWeighInMode: false,
    userId: 'user-1',
  };
}

describe('real chain', () => {
  let chain: ReturnType<typeof buildChain>;

  beforeEach(() => {
    vi.useFakeTimers();
    chain = buildChain();
  });

  afterEach(() => {
    chain.tracker.cleanup();
    chain.ordering.stopCleanup();
    vi.useRealTimers();
  });

  it('posts one timeout notice for a swept DM session job and releases the slot', async () => {
    const channel = buildChannel('dm-1', ChannelType.DM);
    chain.tracker.trackJob('job-dm-1', messageContext(channel));
    expect(chain.tracker.isTracking('job-dm-1')).toBe(true);

    await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

    expect(chain.sendResponse).toHaveBeenCalledTimes(1);
    expect(chain.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        content: USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
        channel,
        guildId: null,
      })
    );
    expect(chain.tracker.isTracking('job-dm-1')).toBe(false);

    expect(chain.persistence.saveAssistantMessage).toHaveBeenCalledTimes(1);
    const [saved] = vi.mocked(chain.persistence.saveAssistantMessage).mock.calls[0];
    expect(saved).toMatchObject({
      content: USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
      chunkMessageIds: ['m1'],
      personaId: 'persona-1',
    });
    // A context tracked without a mode records none, so the row carries no privacy mark.
    expect(saved).not.toHaveProperty('incognito');
    expect(saved).not.toHaveProperty('incognitoKind');
    expect(gatewayMocks.updateDiagnosticResponseIds).toHaveBeenCalledTimes(1);
    expect(gatewayMocks.updateDiagnosticResponseIds).toHaveBeenCalledWith('job-dm-1', ['m1']);
  });

  it('marks the timeout notice row of a swept no-trace job as incognito, with the tracked mode', async () => {
    const channel = buildChannel('dm-1', ChannelType.DM);
    const turnMode = { usesPast: true, leavesTrace: false, knowsYou: true };
    chain.tracker.trackJob('job-dm-trace', { ...messageContext(channel), turnMode });

    await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

    expect(chain.persistence.saveAssistantMessage).toHaveBeenCalledTimes(1);
    const [saved] = vi.mocked(chain.persistence.saveAssistantMessage).mock.calls[0];
    expect(saved).toMatchObject({
      incognito: true,
      incognitoKind: 'session',
      turnMode,
    });
  });

  it('posts one timeout notice for a swept slash job and releases the slot', async () => {
    const channel = buildChannel('chan-1', ChannelType.GuildText);
    chain.tracker.trackJob('job-slash-1', slashContext(channel, 'guild-1'));
    expect(chain.tracker.isTracking('job-slash-1')).toBe(true);

    await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);

    expect(chain.sendResponse).toHaveBeenCalledTimes(1);
    expect(chain.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        content: USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
        channel,
        guildId: 'guild-1',
      })
    );
    expect(chain.tracker.isTracking('job-slash-1')).toBe(false);
  });

  it('sends the real result as a late follow-up, once, after the notice', async () => {
    const channel = buildChannel('dm-1', ChannelType.DM);
    chain.channels.set('dm-1', channel);
    chain.tracker.trackJob('job-late', messageContext(channel));
    await vi.advanceTimersByTimeAsync(PAST_SWEEP_MS);
    expect(chain.sendResponse).toHaveBeenCalledTimes(1);

    const delivery = {
      handleJobResult: (jobId: string, result: LLMGenerationResult) =>
        chain.messageHandler.handleJobResult(jobId, result),
      confirmDelivery: gatewayMocks.confirmDelivery,
    };
    const real: LLMGenerationResult = { requestId: 'job-late', success: true, content: 'real' };
    await deliverJobResult(delivery, 'job-late', real);

    expect(chain.sendResponse).toHaveBeenCalledTimes(2);
    expect(chain.sendResponse).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: 'real', channel, isLateReply: true })
    );

    await deliverJobResult(delivery, 'job-late', real);

    expect(chain.sendResponse).toHaveBeenCalledTimes(2);
  });

  it('delivers the notice for a re-adopted job once the older pending job finishes', async () => {
    const channel = buildChannel('dm-1', ChannelType.DM);
    const older = { ...messageContext(channel), userMessageTime: new Date(Date.now() - 60_000) };
    chain.tracker.trackJob('job-readopted', messageContext(channel), {
      startTime: Date.now() - 35 * 60 * 1000,
    });
    chain.tracker.trackJob('job-older', older);

    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

    expect(chain.sendResponse).not.toHaveBeenCalled();
    expect(chain.tracker.isTracking('job-readopted')).toBe(true);

    await chain.ordering.handleResult(
      'dm-1',
      'job-older',
      { requestId: 'job-older', success: true, content: 'older reply' },
      older.userMessageTime,
      async (jobId, result) => {
        await chain.messageHandler.handleJobResult(jobId, result);
      }
    );

    expect(chain.sendResponse.mock.calls.map(([options]) => options.content)).toEqual([
      'older reply',
      USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
    ]);
    expect(chain.tracker.isTracking('job-readopted')).toBe(false);
  });

  it('does not answer an already buffered job twice', async () => {
    const channel = buildChannel('dm-1', ChannelType.DM);
    const younger = messageContext(channel);
    const older = { ...messageContext(channel), userMessageTime: new Date(Date.now() - 60_000) };
    chain.tracker.trackJob('job-buffered', younger, { startTime: Date.now() - 35 * 60 * 1000 });
    chain.tracker.trackJob('job-older', older);
    const handleJobResult = vi.spyOn(chain.messageHandler, 'handleJobResult');
    const deliver = async (jobId: string, result: LLMGenerationResult): Promise<void> => {
      await chain.messageHandler.handleJobResult(jobId, result);
    };
    const real: LLMGenerationResult = { requestId: 'job-buffered', success: true, content: 'real' };
    vi.mocked(chain.queue.getJob).mockResolvedValue({
      getState: vi.fn().mockResolvedValue('completed'),
      returnvalue: real,
    } as unknown as Job);
    await chain.ordering.handleResult(
      'dm-1',
      'job-buffered',
      real,
      younger.userMessageTime,
      deliver
    );

    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

    // The sweep ran: it polls the job's state before it decides.
    expect(chain.queue.getJob).toHaveBeenCalledWith('job-buffered');
    expect(chain.ordering.getStats().totalBuffered).toBe(1);
    expect(await chain.multiTagPersistence.getSyntheticTimeout('job-buffered')).toBeNull();

    await chain.ordering.handleResult(
      'dm-1',
      'job-older',
      { requestId: 'job-older', success: true, content: 'older reply' },
      older.userMessageTime,
      deliver
    );

    expect(handleJobResult.mock.calls.map(([jobId]) => jobId)).toEqual([
      'job-older',
      'job-buffered',
    ]);
    expect(chain.sendResponse.mock.calls.map(([options]) => options.content)).toEqual([
      'older reply',
      'real',
    ]);
  });
});

/** A promise the test settles by hand, to land the real result mid-await. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('OrphanedJobNotifier', () => {
  const realResult: LLMGenerationResult = { requestId: 'job-1', success: true, content: 'real' };

  function buildUnit(context: PendingJobContext | null) {
    const jobTracker = {
      getContext: vi.fn().mockReturnValue(context),
      isTracking: vi.fn().mockReturnValue(true),
    };
    const orderingService = {
      handleResult: vi.fn(
        async (
          _channelId: string,
          jobId: string,
          result: LLMGenerationResult,
          _userMessageTime: Date,
          deliverFn: (jId: string, res: LLMGenerationResult) => Promise<void>
        ) => {
          await deliverFn(jobId, result);
        }
      ),
      isBuffered: vi.fn().mockReturnValue(false),
    };
    const messageHandler = { handleJobResult: vi.fn().mockResolvedValue('delivered') };
    const getState = vi.fn().mockResolvedValue('active');
    const queue = { getJob: vi.fn().mockResolvedValue({ getState }) };
    const persistence = {
      markSyntheticTimeout: vi.fn().mockResolvedValue(undefined),
      clearSyntheticTimeout: vi.fn().mockResolvedValue(undefined),
    };
    const notifier = new OrphanedJobNotifier({
      jobTracker,
      orderingService,
      messageHandler,
      queue,
      persistence,
    } as unknown as OrphanedJobNotifierDeps);
    return { notifier, jobTracker, orderingService, messageHandler, queue, persistence };
  }

  const dmContext = (): PendingJobContext => messageContext(buildChannel('dm-1', ChannelType.DM));

  const completedJob = {
    getState: vi.fn().mockResolvedValue('completed'),
    returnvalue: realResult,
  };

  beforeEach(() => {
    gatewayMocks.confirmDelivery.mockResolvedValue(undefined);
    completedJob.getState.mockResolvedValue('completed');
  });

  it('does nothing when the job is no longer tracked', async () => {
    const unit = buildUnit(null);

    await unit.notifier.handle('job-1');

    expect(unit.queue.getJob).not.toHaveBeenCalled();
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });

  it('leaves a reroll alone', async () => {
    const unit = buildUnit({ ...dmContext(), kind: 'reroll' } as unknown as PendingJobContext);

    await unit.notifier.handle('job-1');

    expect(unit.queue.getJob).not.toHaveBeenCalled();
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });

  it('routes a completed job through ordering and confirms it, without a marker', async () => {
    const context = dmContext();
    const unit = buildUnit(context);
    unit.queue.getJob.mockResolvedValue(completedJob);

    await unit.notifier.handle('job-1');

    expect(unit.queue.getJob).toHaveBeenCalledWith('job-1');
    expect(unit.orderingService.handleResult).toHaveBeenCalledWith(
      'dm-1',
      'job-1',
      realResult,
      context.userMessageTime,
      expect.any(Function)
    );
    expect(unit.messageHandler.handleJobResult).toHaveBeenCalledWith('job-1', realResult);
    expect(gatewayMocks.confirmDelivery).toHaveBeenCalledWith('job-1');
    expect(unit.persistence.markSyntheticTimeout).not.toHaveBeenCalled();
  });

  it('routes a failed job as a failure result, without a marker or confirm', async () => {
    const unit = buildUnit(dmContext());
    unit.queue.getJob.mockResolvedValue({
      getState: vi.fn().mockResolvedValue('failed'),
      failedReason: 'worker crashed',
    });

    await unit.notifier.handle('llm-job-1');

    expect(unit.messageHandler.handleJobResult).toHaveBeenCalledWith('llm-job-1', {
      requestId: 'job-1',
      success: false,
      error: 'worker crashed',
    });
    expect(unit.persistence.markSyntheticTimeout).not.toHaveBeenCalled();
    expect(gatewayMocks.confirmDelivery).not.toHaveBeenCalled();
  });

  it.each([
    ['a DM message', dmContext, 'dm-1', null, false],
    [
      'a guild auto-response',
      (): PendingJobContext =>
        ({
          ...messageContext(buildChannel('chan-1', ChannelType.GuildText)),
          guildId: 'guild-1',
          isAutoResponse: true,
        }) as PendingJobContext,
      'chan-1',
      'guild-1',
      true,
    ],
    [
      'a slash turn',
      (): PendingJobContext =>
        slashContext(buildChannel('chan-1', ChannelType.GuildText), 'guild-1'),
      'chan-1',
      'guild-1',
      false,
    ],
  ])(
    'writes the marker for %s and routes an unconfirmed timeout result',
    async (_label, makeContext, channelId, guildId, isAutoResponse) => {
      const unit = buildUnit(makeContext());

      await unit.notifier.handle('job-1');

      expect(unit.persistence.markSyntheticTimeout).toHaveBeenCalledWith('job-1', {
        channelId,
        guildId,
        clientId: 'bot-1',
        personalitySlug: 'alice',
        recipientUserId: 'user-1',
        isAutoResponse,
      });
      expect(unit.messageHandler.handleJobResult).toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({
          success: false,
          error: 'Response timed out',
          errorInfo: expect.objectContaining({ category: ApiErrorCategory.TIMEOUT }),
        })
      );
      expect(gatewayMocks.confirmDelivery).not.toHaveBeenCalled();
    }
  );

  it('posts the timeout notice with the request id behind the llm- job id', async () => {
    const unit = buildUnit(dmContext());
    unit.queue.getJob.mockResolvedValue(undefined);

    await unit.notifier.handle('llm-job-1');

    expect(unit.messageHandler.handleJobResult).toHaveBeenCalledWith(
      'llm-job-1',
      expect.objectContaining({ requestId: 'job-1', error: 'Response timed out' })
    );
  });

  it('routes nothing when the tracker is cleaned up while the poll is in flight', async () => {
    const unit = buildUnit(dmContext());
    let resolvePoll: (job: unknown) => void = () => undefined;
    unit.queue.getJob.mockReturnValue(
      new Promise(resolve => {
        resolvePoll = resolve;
      })
    );
    // The real tracker, so `cleanup()` clears `activeJobs` exactly as shutdown does.
    const tracker = new JobTracker();
    tracker.trackJob('llm-job-1', dmContext());
    const notifier = new OrphanedJobNotifier({
      jobTracker: tracker,
      orderingService: unit.orderingService,
      messageHandler: unit.messageHandler,
      queue: unit.queue,
      persistence: unit.persistence,
    } as unknown as OrphanedJobNotifierDeps);

    const pending = notifier.handle('llm-job-1');
    tracker.cleanup();
    resolvePoll({ getState: vi.fn().mockResolvedValue('failed'), failedReason: 'worker crashed' });
    await pending;

    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
    expect(unit.messageHandler.handleJobResult).not.toHaveBeenCalled();
    expect(unit.persistence.markSyntheticTimeout).not.toHaveBeenCalled();
  });

  it('treats an evicted job as possibly still arriving', async () => {
    const unit = buildUnit(dmContext());
    unit.queue.getJob.mockResolvedValue(undefined);

    await unit.notifier.handle('job-1');

    expect(unit.persistence.markSyntheticTimeout).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ channelId: 'dm-1' })
    );
    expect(unit.messageHandler.handleJobResult).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ error: 'Response timed out' })
    );
  });

  it.each([
    ['an active', { getState: vi.fn().mockResolvedValue('active') }],
    ['a completed', completedJob],
  ])('sends nothing when the result lands while polling %s job', async (_label, job) => {
    const unit = buildUnit(dmContext());
    const poll = deferred<unknown>();
    unit.queue.getJob.mockReturnValue(poll.promise);

    const handled = unit.notifier.handle('job-1');
    unit.jobTracker.isTracking.mockReturnValue(false);
    poll.resolve(job);
    await handled;

    expect(unit.persistence.markSyntheticTimeout).not.toHaveBeenCalled();
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });

  it('clears the marker and sends nothing when the result lands during the write', async () => {
    const unit = buildUnit(dmContext());
    const write = deferred<undefined>();
    const writeStarted = deferred<undefined>();
    unit.persistence.markSyntheticTimeout.mockImplementation(() => {
      writeStarted.resolve(undefined);
      return write.promise;
    });

    const handled = unit.notifier.handle('job-1');
    await writeStarted.promise;
    unit.jobTracker.isTracking.mockReturnValue(false);
    write.resolve(undefined);
    await handled;

    expect(unit.persistence.clearSyntheticTimeout).toHaveBeenCalledWith('job-1');
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });

  it.each([
    ['an active', { getState: vi.fn().mockResolvedValue('active') }],
    ['a completed', completedJob],
  ])('routes nothing for %s job already buffered after the poll', async (_label, job) => {
    const unit = buildUnit(dmContext());
    unit.queue.getJob.mockResolvedValue(job);
    unit.orderingService.isBuffered.mockReturnValue(true);

    await unit.notifier.handle('job-1');

    expect(unit.orderingService.isBuffered).toHaveBeenCalledWith('dm-1', 'job-1');
    expect(unit.persistence.markSyntheticTimeout).not.toHaveBeenCalled();
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });

  it('clears the marker and routes nothing when the result is buffered during the write', async () => {
    const unit = buildUnit(dmContext());
    unit.persistence.markSyntheticTimeout.mockImplementation(async () => {
      unit.orderingService.isBuffered.mockReturnValue(true);
    });

    await unit.notifier.handle('job-1');

    expect(unit.persistence.markSyntheticTimeout).toHaveBeenCalledTimes(1);
    expect(unit.persistence.clearSyntheticTimeout).toHaveBeenCalledWith('job-1');
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });

  it('logs the channel and the time since the user message', async () => {
    const context = dmContext();
    context.userMessageTime = new Date('2024-01-01T00:00:00Z');
    vi.useFakeTimers({ now: new Date('2024-01-01T00:40:00Z') });
    try {
      await buildUnit(context).notifier.handle('job-1');
    } finally {
      vi.useRealTimers();
    }

    expect(loggerMock.info).toHaveBeenCalledWith(
      { jobId: 'job-1', channelId: 'dm-1', state: 'inFlight', sinceUserMessageMs: 40 * 60 * 1000 },
      'Resolving a job that never delivered'
    );
  });

  it('lets an ordering failure reach the caller', async () => {
    const unit = buildUnit(dmContext());
    unit.orderingService.handleResult.mockRejectedValue(new Error('ordering failed'));

    await expect(unit.notifier.handle('job-1')).rejects.toThrow('ordering failed');
  });

  it('treats a job as answered when isResultInFlight returns true after the poll', async () => {
    const unit = buildUnit(dmContext());
    const isResultInFlight = vi.fn().mockReturnValue(true);
    const notifier = new OrphanedJobNotifier({
      jobTracker: unit.jobTracker,
      orderingService: unit.orderingService,
      messageHandler: unit.messageHandler,
      queue: unit.queue,
      persistence: unit.persistence,
      isResultInFlight,
    } as unknown as OrphanedJobNotifierDeps);

    await notifier.handle('job-1');

    expect(isResultInFlight).toHaveBeenCalledWith('job-1');
    expect(unit.persistence.markSyntheticTimeout).not.toHaveBeenCalled();
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });

  it('clears the marker and routes nothing when isResultInFlight turns true during the write', async () => {
    const unit = buildUnit(dmContext());
    const isResultInFlight = vi.fn().mockReturnValue(false);
    unit.persistence.markSyntheticTimeout.mockImplementation(async () => {
      isResultInFlight.mockReturnValue(true);
    });
    const notifier = new OrphanedJobNotifier({
      jobTracker: unit.jobTracker,
      orderingService: unit.orderingService,
      messageHandler: unit.messageHandler,
      queue: unit.queue,
      persistence: unit.persistence,
      isResultInFlight,
    } as unknown as OrphanedJobNotifierDeps);

    await notifier.handle('job-1');

    expect(unit.persistence.clearSyntheticTimeout).toHaveBeenCalledWith('job-1');
    expect(unit.orderingService.handleResult).not.toHaveBeenCalled();
  });
});

describe('notifyDiscardedJob', () => {
  it('sends the shared timeout payload for a guild discard with custom personality message', async () => {
    const sendResponse = vi.fn().mockResolvedValue({ chunkMessageIds: ['m1'], chunkCount: 1 });
    const channel = buildChannel('chan-1', ChannelType.GuildText);
    const custom = { ...personality, errorMessage: 'Alice stepped away.' } as LoadedPersonality;

    const sent = await notifyDiscardedJob(
      { sendResponse },
      {
        jobId: 'llm-job-99',
        channel,
        guildId: 'guild-1',
        clientId: 'bot-1',
        personality: custom,
        isAutoResponse: true,
      }
    );

    expect(sent).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Alice stepped away.',
        personality: custom,
        channel,
        guildId: 'guild-1',
        clientId: 'bot-1',
        isAutoResponse: true,
        failure: { category: ApiErrorCategory.TIMEOUT, referenceId: 'job-99' },
      })
    );
  });

  it('falls back to channel.send when sendResponse fails and returns false when both fail', async () => {
    const channel = buildChannel('dm-1', ChannelType.DM);
    const sendResponse = vi.fn().mockRejectedValue(new Error('send failed'));

    await expect(
      notifyDiscardedJob(
        { sendResponse },
        {
          jobId: 'llm-job-2',
          channel,
          guildId: null,
          clientId: 'bot-1',
          personality,
          isAutoResponse: false,
        }
      )
    ).resolves.toBe(true);
    expect(channel.send).toHaveBeenCalledWith(
      expect.stringContaining(USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT])
    );

    vi.mocked(channel.send).mockRejectedValueOnce(new Error('perms gone'));
    await expect(
      notifyDiscardedJob(
        { sendResponse },
        {
          jobId: 'llm-job-3',
          channel,
          guildId: null,
          clientId: 'bot-1',
          personality,
          isAutoResponse: false,
        }
      )
    ).resolves.toBe(false);
  });
});
