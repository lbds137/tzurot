/**
 * Chain test: the privacy mode a reroll runs under, from submit to commit.
 * Runs the real submit path, context builder, job tracker, result handler and
 * commit body; only Discord, Redis and the gateway clients are stood in for.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, Collection, type MessageContextMenuCommandInteraction } from 'discord.js';
import { asActor, UserClient } from '@tzurot/clients';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import { MessageContextBuilder } from '../services/MessageContextBuilder.js';
import { JobTracker, type RerollJobContext } from '../services/JobTracker.js';
import { registerServices } from '../services/serviceRegistry.js';
import { submitRerollTurn, type RerollPreflight } from '../services/character/rerollTurn.js';
import { handleRerollJobResult } from './rerollResultHandler.js';
import { redis } from '../redis.js';

const gateway = vi.hoisted(() => ({
  routingContextCreate: vi.fn(),
  aiGenerate: vi.fn(),
  updateDiagnosticResponseIds: vi.fn(),
  resolveUserLlmConfig: vi.fn(),
  getNsfwStatus: vi.fn(),
  check: vi.fn(),
  commit: vi.fn(),
  abort: vi.fn(),
}));

/** The Redis commands this path issues, held in memory. */
vi.mock('../redis.js', () => {
  const store = new Map<string, string>();
  const redisDouble = {
    set: async (key: string, value: string, ...flags: unknown[]) => {
      if (flags.includes('NX') && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return 'OK';
    },
    get: async (key: string) => store.get(key) ?? null,
    del: async (key: string) => (store.delete(key) ? 1 : 0),
  };
  return {
    redis: redisDouble,
    redisService: {
      getWebhookPersonality: async () => null,
      storeWebhookMessage: async () => undefined,
    },
    voiceTranscriptCache: { get: async () => null },
  };
});

vi.mock('../utils/gatewayClients.js', () => ({
  getServiceClient: () => ({
    aiGenerate: gateway.aiGenerate,
    updateDiagnosticResponseIds: gateway.updateDiagnosticResponseIds,
  }),
  clientsForUser: () => ({
    userClient: {
      actor: 'owner-discord',
      resolveUserLlmConfig: gateway.resolveUserLlmConfig,
      getNsfwStatus: gateway.getNsfwStatus,
      checkRerollAssistantMessage: gateway.check,
      rerollAssistantMessage: gateway.commit,
      abortRerollAssistantMessage: gateway.abort,
    },
  }),
}));

const OWNER = { id: 'owner-discord', username: 'owner', globalName: 'Owner', bot: false };
const TRIGGER_ID = '111111111111111111';
const REPLY_ID = '222222222222222222';

const allOn: TurnMode = { usesPast: true, leavesTrace: true, knowsYou: true };
const noPast: TurnMode = { usesPast: false, leavesTrace: true, knowsYou: true };
const noTrace: TurnMode = { usesPast: true, leavesTrace: false, knowsYou: true };
const allOff: TurnMode = { usesPast: false, leavesTrace: false, knowsYou: false };

const personality = {
  id: 'pers-1',
  name: 'Lila',
  displayName: 'Lila',
  slug: 'lila',
  model: 'model-a',
} as unknown as LoadedPersonality;

/** A DM holding the trigger message and the old reply. */
function makeDiscord() {
  const client = {
    user: { id: 'bot-1', tag: 'Bot#0001' },
    users: { fetch: async () => OWNER },
    channels: { cache: new Collection(), fetch: async (): Promise<unknown> => channel },
  };
  const channel = {
    type: ChannelType.DM,
    id: 'chan-1',
    client,
    isTextBased: () => true,
    isDMBased: () => true,
    isThread: () => false,
    send: vi.fn(),
    sendTyping: vi.fn().mockResolvedValue(undefined),
    messages: {
      fetch: async (query: unknown): Promise<unknown> => {
        // A forced re-read passes an options object instead of the bare id.
        const id = (query as { message?: string }).message ?? query;
        if (id === TRIGGER_ID) {
          return trigger;
        }
        return id === REPLY_ID ? reply : new Collection();
      },
    },
  };
  const trigger = {
    id: TRIGGER_ID,
    channel,
    channelId: channel.id,
    client,
    guild: null,
    guildId: null,
    author: OWNER,
    member: null,
    content: 'hello',
    attachments: new Collection(),
    embeds: [],
    messageSnapshots: new Collection(),
    reference: null,
    mentions: { users: new Collection() },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
  const reply = {
    id: REPLY_ID,
    webhookId: null,
    content: 'old reply',
    attachments: new Collection(),
    author: client.user,
    edit: vi.fn().mockResolvedValue(undefined),
  };
  const interaction = {
    user: OWNER,
    channel,
    client,
    guildId: null,
    deferred: true,
    replied: false,
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  } as unknown as MessageContextMenuCommandInteraction;
  return { interaction, reply };
}

function makePreflight(overrides: Partial<RerollPreflight>): RerollPreflight {
  return {
    rowId: 'row-1',
    personalityId: 'pers-1',
    personaId: 'persona-1',
    ownerDiscordId: OWNER.id,
    incognito: false,
    content: 'old reply',
    discordMessageIds: [REPLY_ID],
    trigger: {
      discordMessageId: TRIGGER_ID,
      content: 'hello',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    memoryPlan: { kind: 'remove', memoryIds: [], pendingIds: [] },
    ...overrides,
  };
}

describe('a reroll keeps its privacy mode from submit to commit', () => {
  let tracker: JobTracker;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    tracker = new JobTracker();
    registerServices({
      jobTracker: tracker,
      messageContextBuilder: new MessageContextBuilder({
        routingContextCreate: gateway.routingContextCreate,
      } as never),
    } as unknown as Parameters<typeof registerServices>[0]);
    gateway.resolveUserLlmConfig.mockResolvedValue({ ok: false, error: 'unavailable' });
    gateway.getNsfwStatus.mockResolvedValue({ ok: true, data: { nsfwVerified: true } });
    gateway.aiGenerate.mockResolvedValue({
      ok: true,
      data: { jobId: 'job-1', requestId: 'req-1' },
    });
    gateway.updateDiagnosticResponseIds.mockResolvedValue({ ok: true });
    gateway.commit.mockResolvedValue({ ok: true, data: { id: 'row-1', removedMemories: 0 } });
  });

  afterEach(() => {
    tracker.completeJob('job-1');
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // The clients above are stand-ins, so this pins the parse the real typed
  // client applies to the check response before the bot reads it.
  it("keeps the reply's mode through the typed client", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(makePreflight({ turnMode: noPast })), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    const client = new UserClient({
      baseUrl: 'https://example.test',
      serviceSecret: 'secret',
      actor: asActor(OWNER.id),
      user: { discordId: OWNER.id, username: 'owner', displayName: 'Owner', isBot: false },
    });

    const result = await client.checkRerollAssistantMessage(REPLY_ID, {});

    expect(result.ok ? result.data.turnMode : result.error).toEqual(noPast);
  });

  it.each([
    {
      name: 'a row without the past, rerolled by an owner now in the normal mode',
      row: { turnMode: noPast },
      ownerNow: allOn,
      sent: noPast,
      committed: noPast,
    },
    {
      name: 'a normal row, rerolled by an owner now leaving no trace',
      row: { turnMode: allOn },
      ownerNow: noTrace,
      sent: noTrace,
      committed: noTrace,
    },
    {
      // The job context keeps the owner's mode: the worker's anonymous path
      // does not read it. The commit stores the attempt as all off.
      name: 'an anonymous summon row',
      row: {
        turnMode: allOff,
        incognito: true,
        incognitoKind: 'summon' as const,
        trigger: null,
      },
      ownerNow: allOn,
      sent: allOff,
      committed: allOff,
    },
    {
      // The private session has ended, so only the row still says no trace.
      name: 'a private-session row, rerolled after the session by an owner now all on',
      row: { turnMode: noTrace, incognito: true, incognitoKind: 'session' as const },
      ownerNow: allOn,
      sent: noTrace,
      committed: noTrace,
      marks: { incognito: true, incognitoKind: 'session' },
    },
  ])('$name', async ({ row, ownerNow, sent, committed, marks }) => {
    gateway.routingContextCreate.mockResolvedValue({
      ok: true,
      data: {
        userId: 'user-uuid',
        personaId: 'persona-1',
        personaName: 'Persona',
        timezone: 'UTC',
        contextEpoch: null,
        turnMode: ownerNow,
      },
    });
    const preflight = makePreflight(row);
    gateway.check.mockResolvedValue({ ok: true, data: preflight });
    const { interaction, reply } = makeDiscord();

    const submitting = submitRerollTurn({
      interaction,
      preflight,
      personality,
      attemptId: 'attempt-1',
      incognito: preflight.incognito,
    });
    // Reference extraction waits on a timer before re-reading the trigger.
    await vi.advanceTimersByTimeAsync(10_000);
    const outcome = await submitting;
    expect(outcome).toEqual({ kind: 'submitted', attemptId: 'attempt-1' });
    expect(gateway.aiGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ turnMode: sent }) })
    );

    await handleRerollJobResult(
      'job-1',
      {
        requestId: 'req-1',
        success: true,
        content: 'new reply',
        metadata: {},
      } as unknown as LLMGenerationResult,
      tracker.getContext('job-1') as RerollJobContext,
      { redis }
    );

    expect(reply.edit).toHaveBeenCalled();
    expect(gateway.commit).toHaveBeenCalledWith(
      REPLY_ID,
      expect.objectContaining({ content: 'new reply', turnMode: committed, ...marks })
    );
  });
});
