import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelType, DiscordAPIError, RESTJSONErrorCodes, type Client } from 'discord.js';
import { sha256Hex } from '@tzurot/common-types/utils/sha256Hex';
import type { RegenInteraction } from '../../utils/editResponse/ttsRegen.js';
import type { RepairInflightRecord } from './rerollInflight.js';
import {
  deleteExtras,
  loadDiscordState,
  oldRowRestorable,
  repairDiscord,
} from './rerollRecoveryDiscord.js';

const mocks = vi.hoisted(() => ({
  regenerateTtsAudio: vi.fn(),
  getWebhook: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../redis.js', () => ({
  redis: {},
  redisService: { storeWebhookMessage: vi.fn() },
}));
vi.mock('../serviceRegistry.js', () => ({
  getWebhookManager: () => ({
    getWebhook: mocks.getWebhook,
  }),
}));
vi.mock('../../utils/editResponse/ttsRegen.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/editResponse/ttsRegen.js')>(
    '../../utils/editResponse/ttsRegen.js'
  );
  return {
    ...actual,
    regenerateTtsAudio: mocks.regenerateTtsAudio,
  };
});
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mocks.warn,
      error: mocks.error,
    }),
  };
});

function apiError(code: number): DiscordAPIError {
  return new DiscordAPIError({ code, message: 'x' }, code, 404, 'GET', 'url', {});
}

function makeMessage(
  id: string,
  content: string,
  options: { webhookId?: string | null; hasAttachment?: boolean } = {}
) {
  return {
    id,
    content,
    webhookId: options.webhookId ?? null,
    author: { username: 'Aria', displayAvatarURL: () => 'https://example.com/avatar.png' },
    attachments: { size: options.hasAttachment === true ? 1 : 0 },
    edit: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
}

const actor: RegenInteraction['user'] = {
  id: 'clicker',
  username: 'lila',
  displayName: 'Lila',
  bot: false,
};

function makeRecord(overrides: Partial<RepairInflightRecord> = {}): RepairInflightRecord {
  return {
    kind: 'repair',
    jobId: 'job-1',
    rowId: 'row-1',
    attemptId: 'attempt-1',
    bootId: 'boot-old',
    actorId: 'clicker',
    routeKey: 'a',
    keepMemoryIds: ['old-mem'],
    channelId: 'chan-1',
    personalityId: 'pers-1',
    rowContent: 'OLD REPLY',
    chunks: [
      { id: 'a', before: 'old a' },
      { id: 'b', before: 'old b' },
    ],
    editedCount: 1,
    extraIds: [],
    newMemoryIds: ['new-mem'],
    newPendingIds: ['new-pend'],
    createdAt: Date.now() - 10 * 60 * 1000,
    writtenAt: Date.now() - 10 * 60 * 1000,
    ...overrides,
  };
}

function makeDmClient(messages: Record<string, ReturnType<typeof makeMessage>>): Client {
  const fetchMessage = vi.fn(async (id: string) => {
    const found = messages[id];
    if (found === undefined) {
      throw apiError(RESTJSONErrorCodes.UnknownMessage);
    }
    return found;
  });
  return {
    channels: {
      fetch: vi.fn().mockResolvedValue({
        isTextBased: () => true,
        isDMBased: () => true,
        send: vi.fn(),
        messages: { fetch: fetchMessage },
      }),
    },
  } as unknown as Client;
}

function makeWebhookClient(
  messages: Record<string, ReturnType<typeof makeMessage>>,
  options: { threadId?: string } = {}
) {
  const webhook = {
    id: 'wh-1',
    editMessage: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(),
  };
  mocks.getWebhook.mockResolvedValue(webhook);
  const fetchMessage = vi.fn(async (id: string) => {
    const found = messages[id];
    if (found === undefined) {
      throw apiError(RESTJSONErrorCodes.UnknownMessage);
    }
    return found;
  });
  const isThread = options.threadId !== undefined;
  const client = {
    channels: {
      fetch: vi.fn().mockResolvedValue({
        id: options.threadId ?? 'chan-1',
        type: isThread ? ChannelType.PublicThread : ChannelType.GuildText,
        isTextBased: () => true,
        isDMBased: () => false,
        isThread: () => isThread,
        messages: { fetch: fetchMessage },
      }),
    },
  } as unknown as Client;
  return { client, webhook };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.regenerateTtsAudio.mockResolvedValue('regenerated');
});

describe('oldRowRestorable', () => {
  it('returns true only when oldRowLive is true and the digest matches rowContent', () => {
    const record = makeRecord({ rowContent: 'OLD REPLY' });
    expect(
      oldRowRestorable({ oldRowLive: true, oldRowContentDigest: sha256Hex('OLD REPLY') }, record)
    ).toBe(true);
    expect(
      oldRowRestorable({ oldRowLive: false, oldRowContentDigest: sha256Hex('OLD REPLY') }, record)
    ).toBe(false);
    expect(
      oldRowRestorable({ oldRowLive: true, oldRowContentDigest: sha256Hex('DIFFERENT') }, record)
    ).toBe(false);
    expect(oldRowRestorable({ oldRowLive: true, oldRowContentDigest: null }, record)).toBe(false);
  });
});

describe('loadDiscordState', () => {
  it('populates begun.messageIds with edited and extra ids and computes preFinishHadVoice from the last original chunk', async () => {
    const messages = {
      a: makeMessage('a', 'NEW a'),
      b: makeMessage('b', 'old b', { hasAttachment: true }),
      x1: makeMessage('x1', 'NEW x1'),
    };
    const client = makeDmClient(messages);

    const state = await loadDiscordState(client, makeRecord({ extraIds: ['x1'] }));

    expect(state.kind).toBe('ready');
    if (state.kind !== 'ready') {
      throw new Error('expected ready');
    }
    expect(state.begun.messageIds).toEqual(['a', 'x1']);
    expect(state.begun.edited.map(e => e.live.id)).toEqual(['a']);
    expect(state.begun.surplus.map(m => m.id)).toEqual(['b']);
    expect(state.begun.extras.map(m => m.id)).toEqual(['x1']);
    expect(state.preFinishHadVoice).toBe(true);
  });

  it('sets preFinishHadVoice false when the last original chunk is unattached or gone', async () => {
    const unattached = await loadDiscordState(
      makeDmClient({
        a: makeMessage('a', 'NEW a', { hasAttachment: true }),
        b: makeMessage('b', 'old b', { hasAttachment: false }),
      }),
      makeRecord()
    );
    expect(unattached.kind).toBe('ready');
    if (unattached.kind === 'ready') {
      expect(unattached.preFinishHadVoice).toBe(false);
    }

    const lastGone = await loadDiscordState(
      makeDmClient({
        a: makeMessage('a', 'NEW a', { hasAttachment: true }),
      }),
      makeRecord()
    );
    expect(lastGone.kind).toBe('ready');
    if (lastGone.kind === 'ready') {
      expect(lastGone.preFinishHadVoice).toBe(false);
    }
  });

  it('returns gone when the channel is gone, non-text, or all chunks are deleted', async () => {
    const goneChannel = {
      channels: { fetch: vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownChannel)) },
    } as unknown as Client;
    await expect(loadDiscordState(goneChannel, makeRecord())).resolves.toEqual({ kind: 'gone' });

    const nonText = {
      channels: { fetch: vi.fn().mockResolvedValue({ isTextBased: () => false }) },
    } as unknown as Client;
    await expect(loadDiscordState(nonText, makeRecord())).resolves.toEqual({ kind: 'gone' });

    await expect(loadDiscordState(makeDmClient({}), makeRecord())).resolves.toEqual({
      kind: 'gone',
    });
  });

  it('returns unresolvable when resolveTarget returns null and rethrows non-gone fetch errors', async () => {
    const unresolvableClient = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          isDMBased: () => false,
          send: vi.fn(),
          messages: { fetch: vi.fn().mockResolvedValue(makeMessage('a', 'NEW a')) },
        }),
      },
    } as unknown as Client;
    await expect(loadDiscordState(unresolvableClient, makeRecord())).resolves.toEqual({
      kind: 'unresolvable',
    });

    const failingClient = {
      channels: {
        fetch: vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.MissingPermissions)),
      },
    } as unknown as Client;
    await expect(loadDiscordState(failingClient, makeRecord())).rejects.toThrow();
  });
});

describe('deleteExtras', () => {
  it('does nothing when extraIds is empty', async () => {
    const fetch = vi.fn();
    const client = { channels: { fetch } } as unknown as Client;

    await deleteExtras(client, makeRecord({ extraIds: [] }));

    expect(fetch).not.toHaveBeenCalled();
  });

  it('deletes existing extras and skips gone messages or channels', async () => {
    const messages = { x1: makeMessage('x1', 'extra') };
    await deleteExtras(makeDmClient(messages), makeRecord({ extraIds: ['x1', 'missing'] }));
    expect(messages.x1.delete).toHaveBeenCalledTimes(1);

    const goneChannel = {
      channels: { fetch: vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownChannel)) },
    } as unknown as Client;
    await expect(
      deleteExtras(goneChannel, makeRecord({ extraIds: ['x1'] }))
    ).resolves.toBeUndefined();
  });

  it('rethrows non-gone Discord errors', async () => {
    const x1 = makeMessage('x1', 'extra');
    x1.delete.mockRejectedValue(apiError(RESTJSONErrorCodes.MissingPermissions));
    await expect(
      deleteExtras(makeDmClient({ x1 }), makeRecord({ extraIds: ['x1'] }))
    ).rejects.toThrow();
  });
});

describe('repairDiscord', () => {
  const committedDetail = { kind: 'committed' as const };
  const abortedRestorable = {
    kind: 'aborted' as const,
    oldRowLive: true,
    oldRowContentDigest: sha256Hex('OLD REPLY'),
  };

  it('committed + hadVoice: true triggers regenerateTtsAudio with exact actor, client, routeKey, lastChunkId, and DM target', async () => {
    const messages = {
      a: makeMessage('a', 'NEW a', { hasAttachment: true }),
      b: makeMessage('b', 'old b'),
    };
    const client = makeDmClient(messages);

    const verdict = await repairDiscord(
      makeRecord({ hadVoice: true, editedCount: 1, extraIds: [] }),
      committedDetail,
      client,
      actor
    );

    expect(verdict).toBe('settled');
    expect(messages.b.delete).toHaveBeenCalledTimes(1);
    expect(messages.a.edit).toHaveBeenCalledWith(expect.objectContaining({ attachments: [] }));
    expect(mocks.regenerateTtsAudio).toHaveBeenCalledTimes(1);
    expect(mocks.regenerateTtsAudio).toHaveBeenCalledWith(
      { user: actor, client },
      {
        messageId: 'a',
        lastChunkId: 'a',
        target: { kind: 'dm', channelId: 'chan-1' },
      }
    );
  });

  it('committed + hadVoice: true passes webhook target with threadId and uses the last extra chunk as lastChunkId', async () => {
    const messages = {
      a: makeMessage('a', 'NEW a', { webhookId: 'wh-1' }),
      b: makeMessage('b', 'NEW b', { webhookId: 'wh-1' }),
      x1: makeMessage('x1', 'NEW x1', { webhookId: 'wh-1' }),
      x2: makeMessage('x2', 'NEW x2', { webhookId: 'wh-1' }),
    };
    const { client, webhook } = makeWebhookClient(messages, { threadId: 'thread-9' });

    const verdict = await repairDiscord(
      makeRecord({
        channelId: 'thread-9',
        hadVoice: true,
        editedCount: 2,
        extraIds: ['x1', 'x2'],
      }),
      committedDetail,
      client,
      actor
    );

    expect(verdict).toBe('settled');
    expect(mocks.regenerateTtsAudio).toHaveBeenCalledTimes(1);
    expect(mocks.regenerateTtsAudio).toHaveBeenCalledWith(
      { user: actor, client },
      {
        messageId: 'a',
        lastChunkId: 'x2',
        target: { kind: 'webhook', webhook, threadId: 'thread-9' },
      }
    );
  });

  it('committed + hadVoice: false skips regenerateTtsAudio even when a live chunk carries an attachment', async () => {
    const messages = {
      a: makeMessage('a', 'NEW a', { hasAttachment: true }),
      b: makeMessage('b', 'old b', { hasAttachment: true }),
    };
    const client = makeDmClient(messages);

    const verdict = await repairDiscord(
      makeRecord({ hadVoice: false }),
      committedDetail,
      client,
      actor
    );

    expect(verdict).toBe('settled');
    expect(mocks.regenerateTtsAudio).not.toHaveBeenCalled();
  });

  it('committed + hadVoice: true + partial: true settles after finishEditedChunks and does NOT call regenerateTtsAudio', async () => {
    const messages = {
      a: makeMessage('a', 'NEW a', { hasAttachment: true }),
      b: makeMessage('b', 'old b'),
    };
    const client = makeDmClient(messages);

    const verdict = await repairDiscord(
      makeRecord({ hadVoice: true, partial: true, editedCount: 1, extraIds: [] }),
      committedDetail,
      client,
      actor
    );

    expect(verdict).toBe('settled');
    expect(messages.b.delete).toHaveBeenCalledTimes(1);
    expect(messages.a.edit).toHaveBeenCalledWith(expect.objectContaining({ attachments: [] }));
    expect(mocks.regenerateTtsAudio).not.toHaveBeenCalled();
  });

  it('committed + legacy hadVoice: undefined falls back to preFinishHadVoice (triggers when last original chunk has attachment, skips when not)', async () => {
    const voicedMessages = {
      a: makeMessage('a', 'NEW a'),
      b: makeMessage('b', 'old b', { hasAttachment: true }),
    };
    const voicedClient = makeDmClient(voicedMessages);

    const voicedVerdict = await repairDiscord(
      makeRecord({ hadVoice: undefined, editedCount: 1 }),
      committedDetail,
      voicedClient,
      actor
    );

    expect(voicedVerdict).toBe('settled');
    expect(mocks.regenerateTtsAudio).toHaveBeenCalledTimes(1);
    expect(mocks.regenerateTtsAudio).toHaveBeenCalledWith(
      { user: actor, client: voicedClient },
      {
        messageId: 'a',
        lastChunkId: 'a',
        target: { kind: 'dm', channelId: 'chan-1' },
      }
    );

    mocks.regenerateTtsAudio.mockClear();
    const unvoicedMessages = {
      a: makeMessage('a', 'NEW a'),
      b: makeMessage('b', 'old b', { hasAttachment: false }),
    };
    const unvoicedVerdict = await repairDiscord(
      makeRecord({ hadVoice: undefined, editedCount: 1 }),
      committedDetail,
      makeDmClient(unvoicedMessages),
      actor
    );

    expect(unvoicedVerdict).toBe('settled');
    expect(mocks.regenerateTtsAudio).not.toHaveBeenCalled();
  });

  it('committed + finishEditedChunks returning ok: false returns retry and does NOT call regenerateTtsAudio', async () => {
    const messages = {
      a: makeMessage('a', 'NEW a'),
      b: makeMessage('b', 'old b'),
    };
    messages.b.delete.mockRejectedValue(apiError(RESTJSONErrorCodes.MissingPermissions));
    const client = makeDmClient(messages);

    const verdict = await repairDiscord(
      makeRecord({ hadVoice: true, editedCount: 1 }),
      committedDetail,
      client,
      actor
    );

    expect(verdict).toBe('retry');
    expect(mocks.regenerateTtsAudio).not.toHaveBeenCalled();
  });

  it('committed + no surviving edited or extra chunks (only surplus remained) skips regenerateTtsAudio and settles', async () => {
    const messages = {
      b: makeMessage('b', 'old b', { hasAttachment: true }),
    };
    const client = makeDmClient(messages);

    const verdict = await repairDiscord(
      makeRecord({ hadVoice: true, editedCount: 1, extraIds: [] }),
      committedDetail,
      client,
      actor
    );

    expect(verdict).toBe('settled');
    expect(messages.b.delete).toHaveBeenCalledTimes(1);
    expect(mocks.regenerateTtsAudio).not.toHaveBeenCalled();
  });

  it('logs a warning with ids only when regenerateTtsAudio resolves failed without changing settled verdict', async () => {
    mocks.regenerateTtsAudio.mockResolvedValue('failed');
    const messages = {
      a: makeMessage('a', 'NEW a'),
    };

    const verdict = await repairDiscord(
      makeRecord({ hadVoice: true, editedCount: 1 }),
      committedDetail,
      makeDmClient(messages),
      actor
    );

    expect(verdict).toBe('settled');
    await vi.waitFor(() => {
      expect(mocks.warn).toHaveBeenCalledWith(
        { jobId: 'job-1', rowId: 'row-1', source: 'recovery' },
        'Reroll recovery TTS regeneration failed; new text stands'
      );
    });
  });

  it('logs a warning with ids only when regenerateTtsAudio rejects without changing settled verdict', async () => {
    mocks.regenerateTtsAudio.mockRejectedValue(new Error('unexpected regen throw'));
    const messages = {
      a: makeMessage('a', 'NEW a'),
    };

    const verdict = await repairDiscord(
      makeRecord({ hadVoice: true, editedCount: 1 }),
      committedDetail,
      makeDmClient(messages),
      actor
    );

    expect(verdict).toBe('settled');
    await vi.waitFor(() => {
      expect(mocks.warn).toHaveBeenCalledWith(
        { err: expect.any(Error), jobId: 'job-1', rowId: 'row-1', source: 'recovery' },
        'Reroll recovery TTS regeneration follow-up failed'
      );
    });
  });

  it('aborted path does NOT call regenerateTtsAudio', async () => {
    const messages = {
      a: makeMessage('a', 'NEW a', { hasAttachment: true }),
      b: makeMessage('b', 'old b', { hasAttachment: true }),
      x1: makeMessage('x1', 'NEW x1'),
    };
    const client = makeDmClient(messages);

    const restoredVerdict = await repairDiscord(
      makeRecord({ hadVoice: true, editedCount: 1, extraIds: ['x1'] }),
      abortedRestorable,
      client,
      actor
    );

    expect(restoredVerdict).toBe('settled');
    expect(messages.a.edit).toHaveBeenCalledWith(expect.objectContaining({ content: 'old a' }));
    expect(messages.x1.delete).toHaveBeenCalledTimes(1);
    expect(mocks.regenerateTtsAudio).not.toHaveBeenCalled();

    const droppedVerdict = await repairDiscord(
      makeRecord({ hadVoice: true, editedCount: 1, extraIds: ['x1'] }),
      { kind: 'aborted', oldRowLive: false, oldRowContentDigest: null },
      client,
      actor
    );

    expect(droppedVerdict).toBe('dropped');
    expect(mocks.regenerateTtsAudio).not.toHaveBeenCalled();
  });
});
