/**
 * Chain test: a generated reply survives a bot crash mid-send.
 *
 * REAL: JobTracker, SingleJobContextRecorder, SingleJobPersistence (over an
 * in-memory Redis double), SingleJobRecovery and MessageHandler. Stood in for:
 * the Discord send (responseSender), the Discord channel fetch, the
 * personality loader, the gateway-side conversation persistence, and the
 * coordinator. Every test uses fake timers and cleans up its tracker.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, type Client } from 'discord.js';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { JobTracker, type SlashJobContext } from './JobTracker.js';
import { SingleJobContextRecorder, SingleJobPersistence } from './SingleJobPersistence.js';
import { SingleJobRecovery } from './SingleJobRecovery.js';
import { MessageHandler, type MessageHandlerDeps } from '../handlers/MessageHandler.js';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';

const JOB_ID = 'job-chain-1';
const CHANNEL_ID = 'chan-chain';
const KEY = `${REDIS_KEY_PREFIXES.SINGLE_JOB_CONTEXT}${JOB_ID}`;

/** An in-memory stand-in for the four Redis commands the single-job mirror issues. */
function createRedisDouble(): {
  store: Map<string, string>;
  set: (key: string, value: string) => Promise<'OK'>;
  del: (key: string) => Promise<number>;
  scan: (cursor: string, match: string, pattern: string) => Promise<[string, string[]]>;
  mget: (...keys: string[]) => Promise<(string | null)[]>;
} {
  const store = new Map<string, string>();
  return {
    store,
    set: async (key, value) => {
      store.set(key, value);
      return 'OK';
    },
    del: async key => (store.delete(key) ? 1 : 0),
    scan: async (_cursor, _match, pattern) => {
      const prefix = pattern.replace(/\*$/, '');
      return ['0', [...store.keys()].filter(key => key.startsWith(prefix))];
    },
    mget: async (...keys) => keys.map(key => store.get(key) ?? null),
  };
}

/** Let the fire-and-forget Redis writes in JobTracker/SingleJobContextRecorder settle. */
async function flushPromises(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

function createChannel() {
  return {
    id: CHANNEL_ID,
    type: ChannelType.DM,
    isTextBased: () => true,
    sendTyping: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(),
  };
}

const PERSONALITY = {
  id: 'pers-chain',
  slug: 'chain-char',
  name: 'Chain Char',
  displayName: 'Chain Char',
} as never;

function createSlashContext(channel: ReturnType<typeof createChannel>): SlashJobContext {
  return {
    kind: 'slash',
    channel,
    guildId: 'guild-chain',
    clientId: 'bot-chain',
    userMessageTime: new Date('2026-05-08T10:00:00Z'),
    personality: PERSONALITY,
    personaId: 'persona-chain',
    characterSlug: 'chain-char',
    isWeighInMode: false,
    userId: 'user-chain',
  } as unknown as SlashJobContext;
}

const RESULT = {
  requestId: 'req-chain',
  success: true,
  content: 'Reply text',
  metadata: {},
} as unknown as LLMGenerationResult;

/** The collaborators one process builds around its own tracker and persistence. */
function buildProcess(
  redis: ReturnType<typeof createRedisDouble>,
  send: (...args: unknown[]) => unknown
) {
  const persistence = new SingleJobPersistence(redis as never);
  const jobTracker = new JobTracker(undefined, new SingleJobContextRecorder(persistence));
  const personalityService = { loadPersonality: vi.fn().mockResolvedValue(PERSONALITY) };
  const channel = createChannel();
  const discordClient = {
    channels: { fetch: vi.fn().mockResolvedValue(channel) },
  } as unknown as Client;
  const recovery = new SingleJobRecovery({
    persistence,
    jobTracker,
    personalityService: personalityService as never,
    discordClient,
    responseSender: { sendResponse: send } as never,
  });
  const handler = new MessageHandler({
    processors: [],
    responseSender: { sendResponse: send } as never,
    persistence: { saveAssistantMessageFromFields: vi.fn().mockResolvedValue(undefined) } as never,
    jobTracker,
    slotDelivery: {} as never,
    coordinator: {
      ownsJob: vi.fn().mockReturnValue(false),
      staleCheckNeeded: false,
      isStale: vi.fn(),
      clearStale: vi.fn(),
    } as never,
    personalityService: personalityService as never,
    client: discordClient,
    maintenanceFlag: {} as never,
  } as unknown as MessageHandlerDeps);
  return { persistence, jobTracker, recovery, handler, channel };
}

describe('a generated reply survives a bot crash mid-send (real chain)', () => {
  let redis: ReturnType<typeof createRedisDouble>;
  const trackers: JobTracker[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    redis = createRedisDouble();
  });

  afterEach(() => {
    for (const tracker of trackers.splice(0)) {
      tracker.cleanup();
    }
    vi.useRealTimers();
  });

  it('keeps the record through a stuck send, and redelivers exactly once after a restart', async () => {
    // Process 1: the send never settles, as if the process dies mid-send.
    const processOneSend = vi.fn(() => new Promise<never>(() => {}));
    const processOne = buildProcess(redis, processOneSend);
    trackers.push(processOne.jobTracker);
    processOne.jobTracker.trackJob(JOB_ID, createSlashContext(processOne.channel));
    await flushPromises();

    // (a) The reply is in flight and the record is still in Redis.
    void processOne.handler.handleJobResult(JOB_ID, RESULT);
    await flushPromises();
    expect(processOneSend).toHaveBeenCalledTimes(1);
    expect(redis.store.has(KEY)).toBe(true);
    expect(redis.store.get(KEY)).toContain(JOB_ID);

    // Process 2: a fresh tracker, recovery and handler over the same Redis.
    const processTwoSend = vi.fn().mockResolvedValue({ chunkMessageIds: ['m-2'] });
    const processTwo = buildProcess(redis, processTwoSend);
    trackers.push(processTwo.jobTracker);
    const recovered = await processTwo.recovery.run();
    expect(recovered.entriesResumed).toBe(1);
    expect(processTwo.jobTracker.isTracking(JOB_ID)).toBe(true);

    // (b) Redelivering the same result sends the reply and reports it delivered.
    const disposition = await processTwo.handler.handleJobResult(JOB_ID, RESULT);
    await flushPromises();
    expect(disposition).toBe('delivered');
    expect(processTwoSend).toHaveBeenCalledTimes(1);
    expect(processTwoSend).toHaveBeenCalledWith(expect.objectContaining({ content: 'Reply text' }));

    // (c) After that send the record is gone, and a third recovery resumes nothing.
    expect(redis.store.has(KEY)).toBe(false);
    const processThree = buildProcess(redis, vi.fn());
    trackers.push(processThree.jobTracker);
    const afterDelivery = await processThree.recovery.run();
    expect(afterDelivery.entriesResumed).toBe(0);
    expect(processThree.jobTracker.isTracking(JOB_ID)).toBe(false);
  });
});
