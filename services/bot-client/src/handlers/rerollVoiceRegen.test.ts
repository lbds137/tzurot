import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RerollJobContext } from '../services/JobTracker.js';
import {
  rerollVoiceInput,
  startRerollVoiceRegen,
  type RerollVoiceRegenArgs,
} from './rerollVoiceRegen.js';

const mocks = vi.hoisted(() => ({
  getTTSAudio: vi.fn(),
  requestTtsRegeneration: vi.fn(),
  replySpecSafe: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock('../startup.js', () => ({
  getValidatedServiceSecret: () => 'test-service-secret',
}));
vi.mock('../redis.js', () => ({
  redis: {},
  redisService: { getTTSAudio: mocks.getTTSAudio },
}));
vi.mock('../utils/editResponse/discordEdit.js', () => ({
  // ttsRegen's reattach path reads this constant; it is data, not a seam.
  NO_MENTIONS: { parse: [] },
}));
vi.mock('../utils/gatewayServiceCalls.js', () => ({
  requestTtsRegeneration: mocks.requestTtsRegeneration,
}));
vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    warn: mocks.loggerWarn,
  }),
}));
vi.mock('../ux/render/reply.js', () => ({ replySpecSafe: mocks.replySpecSafe }));

const ROUTE_KEY = '222222222222222222';
const LAST_CHUNK = '333333333333333333';

const interaction = {
  user: { id: 'clicker' },
  client: {},
} as unknown as RerollJobContext['interaction'];

function makeArgs(overrides: Partial<RerollVoiceRegenArgs> = {}): RerollVoiceRegenArgs {
  return {
    voice: { hadVoice: true, target: { kind: 'dm', channelId: 'chan-1' } },
    partial: false,
    committed: true,
    routeKey: ROUTE_KEY,
    channelId: 'chan-1',
    lastChunkId: LAST_CHUNK,
    jobId: 'job-1',
    rowId: 'row-1',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.replySpecSafe.mockResolvedValue(undefined);
});

describe('startRerollVoiceRegen', () => {
  it('calls the regen route with the acting user, the route key and the channel', async () => {
    mocks.requestTtsRegeneration.mockResolvedValue({ status: 'skipped' });

    startRerollVoiceRegen(interaction, makeArgs());

    await vi.waitFor(() => {
      expect(mocks.requestTtsRegeneration).toHaveBeenCalledTimes(1);
    });
    expect(mocks.requestTtsRegeneration).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'clicker' }),
      { messageId: ROUTE_KEY, channelId: 'chan-1' },
      expect.any(String)
    );
  });

  it.each<[string, Partial<RerollVoiceRegenArgs>]>([
    [
      'the reply carried no audio',
      { voice: { hadVoice: false, target: { kind: 'dm', channelId: 'chan-1' } } },
    ],
    ['the reroll was partial', { partial: true }],
    ['the commit did not land', { committed: false }],
    ['there is no surviving last chunk id', { lastChunkId: undefined }],
  ])('does nothing when %s', async (_label, override) => {
    startRerollVoiceRegen(interaction, makeArgs(override));
    await Promise.resolve();

    expect(mocks.requestTtsRegeneration).not.toHaveBeenCalled();
  });

  it('warns best-effort when the regeneration fails', async () => {
    mocks.requestTtsRegeneration.mockRejectedValue(new Error('network down'));

    startRerollVoiceRegen(interaction, makeArgs());

    await vi.waitFor(() => {
      expect(mocks.replySpecSafe).toHaveBeenCalledTimes(1);
    });
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0]?.[1])).toContain(
      "The reply was updated, but the voice clip couldn't be regenerated. The new text stands."
    );
  });

  it('logs ids only when the follow-up callback throws (the chain never goes unhandled)', async () => {
    mocks.requestTtsRegeneration.mockRejectedValue(new Error('network down'));
    mocks.replySpecSafe.mockImplementation(() => {
      throw new Error('interaction expired');
    });

    startRerollVoiceRegen(interaction, makeArgs());

    await vi.waitFor(() => {
      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: 'job-1', rowId: 'row-1' }),
        'TTS regeneration follow-up failed'
      );
    });
  });

  it('reattaches the regenerated audio to the last surviving chunk id', async () => {
    mocks.requestTtsRegeneration.mockResolvedValue({
      status: 'regenerated',
      key: 'tts-audio:job-1',
      contentType: 'audio/ogg',
      personalitySlug: 'lilith',
    });
    mocks.getTTSAudio.mockResolvedValue(Buffer.from('ogg-bytes'));
    const editMessage = vi.fn().mockResolvedValue(undefined);

    startRerollVoiceRegen(
      interaction,
      makeArgs({
        voice: {
          hadVoice: true,
          target: { kind: 'webhook', webhook: { editMessage } as never, threadId: 'thread-9' },
        },
      })
    );

    await vi.waitFor(() => {
      expect(editMessage).toHaveBeenCalledWith(
        LAST_CHUNK,
        expect.objectContaining({
          files: [expect.objectContaining({ name: expect.stringMatching(/\.ogg$/) })],
          threadId: 'thread-9',
        })
      );
    });
    expect(mocks.getTTSAudio).toHaveBeenCalledWith('tts-audio:job-1');
  });
});

describe('rerollVoiceInput', () => {
  const voiced = [{ id: ROUTE_KEY }, { id: LAST_CHUNK, attachments: new Map([['a', {}]]) }];
  const plain = [{ id: ROUTE_KEY }, { id: LAST_CHUNK }];

  it('reads voice presence from the last chunk and keeps a webhook target with its thread', () => {
    const webhook = { editMessage: vi.fn() };
    const target = { kind: 'webhook', webhook, threadId: 'thread-9' } as never;

    expect(rerollVoiceInput(voiced as never, target, 'chan-1')).toEqual({
      hadVoice: true,
      target: { kind: 'webhook', webhook, threadId: 'thread-9' },
    });
    expect(rerollVoiceInput(plain as never, target, 'chan-1').hadVoice).toBe(false);
  });

  it('maps a DM target to the reply channel id', () => {
    const target = { kind: 'dm', channel: {}, personalityId: 'p' } as never;

    expect(rerollVoiceInput(voiced as never, target, 'chan-7').target).toEqual({
      kind: 'dm',
      channelId: 'chan-7',
    });
  });
});
