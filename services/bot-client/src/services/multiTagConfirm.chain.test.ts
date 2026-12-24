/**
 * Wiring/seam test for TASK-1794: a gateway row is confirmed exactly once, and
 * only for a slot whose content reached Discord. Runs the REAL chain from the
 * job result inward:
 *
 *   deliverJobResult -> MessageHandler.handleJobResult -> MultiTagCoordinator
 *     -> ResponseOrderingService -> deliverGroup -> SlotDeliveryService
 *
 * REAL (not stood in):
 *   - deliverJobResult (the confirm gate for 'delivered' dispositions)
 *   - MessageHandler.handleJobResult (coordinator-owned branch)
 *   - MultiTagCoordinator (buffering, group flush, ownership)
 *   - ResponseOrderingService (channel ordering)
 *   - deliverGroup / deliverSlot / confirmSlot in multiTagDeliveryFlow.ts
 *   - SlotDeliveryService (success path, error path, persistence call)
 *
 * STOOD IN (the only fakes):
 *   - confirmDelivery, setDmSessionPersonality, updateDiagnosticResponseIds:
 *     the gateway-client module (`utils/gatewayServiceCalls.js`). The SAME
 *     `confirmDelivery` mock is passed to deliverJobResult and imported by
 *     deliverGroup, so a confirm from either side is counted.
 *   - Redis group persistence (MultiTagPersistence): every method a vi.fn.
 *   - ConversationPersistence.saveAssistantMessage: a vi.fn (no Prisma/gateway).
 *   - DiscordResponseSender.sendResponse: a vi.fn; it is the only Discord send
 *     the success path reaches. Message.reply and TextChannel.send are vi.fns
 *     as well, but the tests assert they are never called.
 *   - Job submission: chatManager.submitChatJob resolves a `submitted` outcome
 *     with a tracking context; jobTracker and queue are vi.fns.
 *   - MessageHandler's other deps (processors, personality loader, client,
 *     maintenance flag, job tracker) are unused by the coordinator-owned path.
 *     They are passed as stubs so the real constructor can run.
 *   - Fake timers (as in MultiTagCoordinator.test.ts); the logger is a no-op.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Message } from 'discord.js';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { MultiTagCoordinator, type MultiTagCoordinatorDeps } from './MultiTagCoordinator.js';
import type { ResolvedSlot } from './SlotResolver.js';
import { SlotDeliveryService } from './SlotDeliveryService.js';
import { ResponseOrderingService } from './ResponseOrderingService.js';
import type { DiscordResponseSender } from './DiscordResponseSender.js';
import type { ConversationPersistence } from './ConversationPersistence.js';
import { deliverJobResult } from './deliverJobResult.js';
import { MessageHandler } from '../handlers/MessageHandler.js';
import { confirmDelivery, setDmSessionPersonality } from '../utils/gatewayServiceCalls.js';

vi.mock('../utils/gatewayServiceCalls.js', () => ({
  confirmDelivery: vi.fn(),
  setDmSessionPersonality: vi.fn(),
  // SlotDeliveryService chains `.catch` on this call, so it must return a promise.
  updateDiagnosticResponseIds: vi.fn().mockResolvedValue(undefined),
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

function buildPersonality(name: string): LoadedPersonality {
  return {
    id: `id-${name}`,
    name,
    displayName: name,
    slug: name.toLowerCase(),
  } as unknown as LoadedPersonality;
}

function buildResolvedSlot(personality: LoadedPersonality): ResolvedSlot {
  return { personality, source: 'mention', isAutoResponse: false };
}

let messageTimestampCounter = 0;

function buildMessage(): Message {
  return {
    id: 'msg-source',
    author: { id: 'user-1' },
    guildId: 'guild-1',
    client: { user: { id: 'bot-1' } },
    reply: vi.fn(),
    createdTimestamp: 1_700_000_000_000 + ++messageTimestampCounter,
  } as unknown as Message;
}

function okResult(requestId: string, content: string): LLMGenerationResult {
  return { requestId, success: true, content } as unknown as LLMGenerationResult;
}

describe('multi-tag confirm — real deliverJobResult + MessageHandler + coordinator + deliverGroup', () => {
  let sendResponse: ReturnType<typeof vi.fn>;
  let saveAssistantMessage: ReturnType<typeof vi.fn>;
  let submitChatJob: ReturnType<typeof vi.fn>;
  let channel: TypingChannel;
  let message: Message;
  let coordinator: MultiTagCoordinator;
  let handler: MessageHandler;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(confirmDelivery).mockResolvedValue(undefined);
    vi.mocked(setDmSessionPersonality).mockResolvedValue(undefined);

    sendResponse = vi.fn().mockResolvedValue({ chunkMessageIds: ['sent-1'] });
    saveAssistantMessage = vi.fn().mockResolvedValue(undefined);
    channel = { id: 'channel-1', sendTyping: vi.fn(), send: vi.fn() } as unknown as TypingChannel;
    message = buildMessage();

    // Real delivery service; only the Discord send and the turn write are stood in.
    const realSlotDelivery = new SlotDeliveryService({
      responseSender: { sendResponse } as unknown as DiscordResponseSender,
      persistence: { saveAssistantMessage } as unknown as ConversationPersistence,
    });

    // Job submission stood in: every slot submits a job whose id is `job-<name>`.
    submitChatJob = vi.fn().mockImplementation(async ({ personality }) => ({
      kind: 'submitted',
      jobId: `job-${personality.name}`,
      trackingContext: {
        kind: 'message',
        channel,
        guildId: message.guildId,
        clientId: 'bot-1',
        personality,
        personaId: `persona-${personality.name}`,
        userMessageTime: new Date(),
        userMessageContent: 'hi',
        message,
      },
    }));

    // Redis persistence stood in (every method is a no-op).
    const persistence = {
      putEntry: vi.fn().mockResolvedValue(undefined),
      updateEntry: vi.fn().mockResolvedValue(undefined),
      deleteEntry: vi.fn().mockResolvedValue(undefined),
      markStale: vi.fn().mockResolvedValue(undefined),
      isStale: vi.fn().mockResolvedValue(false),
      clearDMBackfillTried: vi.fn().mockResolvedValue(undefined),
      markSyntheticTimeout: vi.fn().mockResolvedValue(undefined),
      markSlotDelivered: vi.fn().mockResolvedValue(undefined),
    };

    coordinator = new MultiTagCoordinator({
      chatManager: {
        submitChatJob,
        saveUserMessage: vi.fn().mockResolvedValue({ kind: 'saved' }),
      } as unknown as MultiTagCoordinatorDeps['chatManager'],
      jobTracker: {
        trackJob: vi.fn(),
        completeJob: vi.fn(),
      } as unknown as MultiTagCoordinatorDeps['jobTracker'],
      // Real ordering service: channel ordering is part of the chain.
      orderingService: new ResponseOrderingService(false),
      slotDelivery: realSlotDelivery,
      persistence: persistence as unknown as MultiTagCoordinatorDeps['persistence'],
      queue: {
        getJob: vi.fn().mockResolvedValue(null),
      } as unknown as MultiTagCoordinatorDeps['queue'],
    });

    // Real MessageHandler with the real coordinator. The coordinator-owned
    // branch touches only `coordinator`; the other deps are inert stubs.
    handler = new MessageHandler({
      processors: [],
      responseSender: { sendResponse } as unknown as DiscordResponseSender,
      persistence: {} as unknown as ConversationPersistence,
      jobTracker: {} as never,
      slotDelivery: {} as never,
      coordinator,
      personalityService: {} as never,
      client: {} as never,
      maintenanceFlag: { isActive: () => false } as never,
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The deliverJobResult gate, wired to MessageHandler and the shared confirm mock. */
  function deliver(jobId: string, result: LLMGenerationResult) {
    return deliverJobResult(
      {
        handleJobResult: (id, r) => handler.handleJobResult(id, r),
        confirmDelivery: vi.mocked(confirmDelivery),
      },
      jobId,
      result
    );
  }

  function startTwoSlotGroup() {
    return coordinator.startFanOut({
      message,
      channel,
      slots: [
        buildResolvedSlot(buildPersonality('Alice')),
        buildResolvedSlot(buildPersonality('Bob')),
      ],
      content: 'hi everyone',
      truncated: false,
      maxTags: 5,
    });
  }

  it('confirms each slot exactly once, and only after the group is sent', async () => {
    await startTwoSlotGroup();

    // First result: buffered by the coordinator. Nothing sent, nothing confirmed.
    const first = await deliver('job-Alice', okResult('req-A', 'Alice says hi'));
    expect(first).toBe('deferred');
    expect(sendResponse).not.toHaveBeenCalled();
    expect(vi.mocked(confirmDelivery)).not.toHaveBeenCalled();

    // Second result: the group flushes, both slots send, each is confirmed once.
    const second = await deliver('job-Bob', okResult('req-B', 'Bob says hi'));
    expect(second).toBe('deferred');
    expect(sendResponse).toHaveBeenCalledTimes(2);
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Bob');
    // The deliverJobResult gate itself never confirmed (it saw 'deferred').
    expect(coordinator.ownsJob('job-Alice')).toBe(false);
    expect(coordinator.ownsJob('job-Bob')).toBe(false);
  });

  it('confirms only the slot whose send reached Discord when the other send fails', async () => {
    // Bob's send fails; nothing of Bob reaches Discord (no error notice either).
    sendResponse.mockImplementation(async (opts: { personality: { name: string } }) => {
      if (opts.personality.name === 'Bob') {
        throw new Error('Discord 500 for Bob');
      }
      return { chunkMessageIds: ['alice-1'] };
    });

    await startTwoSlotGroup();
    await deliver('job-Alice', okResult('req-A', 'Alice says hi'));
    await deliver('job-Bob', okResult('req-B', 'Bob says hi'));

    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).not.toHaveBeenCalledWith('job-Bob');
    // Bob's failed send wrote no turn row.
    expect(saveAssistantMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(message.reply)).not.toHaveBeenCalled();
  });
});
