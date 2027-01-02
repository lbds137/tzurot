/**
 * Real-chain test for the "Transcribe Voice Message" context-menu command:
 *   transcribeVoiceMessage.execute
 *     → resolveVoiceTranscriptionAttachments
 *     → transcribeVoiceAttachments
 *     → real VoiceTranscriptCache (in-process Map Redis double)
 *     → real gatewayServiceCalls.transcribe / transcribeOnce
 *     → real buildTranscribeFailureError / classifyTranscriptionErrorMessage
 *     → real formatProviderAttribution / formatTranscriptReplyContent
 *
 * Only the external boundaries are faked: the Discord interaction object,
 * process config (GATEWAY_URL + service secret), and global `fetch` (the HTTP
 * boundary to api-gateway). Neither `VoiceTranscriptCache` nor any helper in
 * the transcription chain is mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Redis } from 'ioredis';
import type { MessageContextMenuCommandInteraction } from 'discord.js';
import { JobStatus } from '@tzurot/common-types/constants/queue';
import { INTERVALS } from '@tzurot/common-types/constants/timing';

const { fakeCacheRedis } = vi.hoisted(() => {
  const entries = new Map<string, string>();
  const ttls = new Map<string, number>();

  const redisDouble = {
    entries,
    ttls,
    get: vi.fn(async (key: string) => entries.get(key) ?? null),
    setex: vi.fn(async (key: string, ttlSeconds: number, value: string) => {
      entries.set(key, value);
      ttls.set(key, ttlSeconds);
      return 'OK';
    }),
  };

  return { fakeCacheRedis: redisDouble };
});

vi.mock('@tzurot/common-types/config/config', () => ({
  getConfig: () => ({
    GATEWAY_URL: 'http://gateway.test',
    INTERNAL_SERVICE_SECRET: 'fake-internal-secret',
  }),
}));

vi.mock('../redis.js', async () => {
  const { VoiceTranscriptCache } =
    await import('@tzurot/common-types/services/VoiceTranscriptCache');
  return {
    voiceTranscriptCache: new VoiceTranscriptCache(fakeCacheRedis as unknown as Redis),
  };
});

import transcribeVoiceMessageCommand from './transcribeVoiceMessage.js';

interface FakeInteraction {
  user: { id: string };
  client: { user: { id: string } };
  channelId: string;
  channel: null;
  targetMessage: {
    id: string;
    author: { id: string };
    attachments: Map<
      string,
      {
        url: string;
        contentType: string;
        name: string;
        size: number;
        duration: number;
        waveform: string;
      }
    >;
    flags: undefined;
    reference: undefined;
    messageSnapshots: undefined;
  };
  reply: ReturnType<typeof vi.fn>;
  deferReply: ReturnType<typeof vi.fn>;
  editReply: ReturnType<typeof vi.fn>;
  followUp: ReturnType<typeof vi.fn>;
}

function makeVoiceInteraction(attachmentUrl: string): FakeInteraction {
  return {
    user: { id: 'invoker-user-42' },
    client: { user: { id: 'bot-user-999' } },
    channelId: 'private-dm-100',
    channel: null,
    targetMessage: {
      id: 'target-msg-500',
      author: { id: 'friend-user-77' },
      attachments: new Map([
        [
          'att-0',
          {
            url: attachmentUrl,
            contentType: 'audio/ogg',
            name: 'voice-message.ogg',
            size: 4096,
            duration: 9.4,
            waveform: 'AAAA',
          },
        ],
      ]),
      flags: undefined,
      reference: undefined,
      messageSnapshots: undefined,
    },
    reply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
}

describe('transcribeVoiceMessage real chain (in-process Redis double)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakeCacheRedis.entries.clear();
    fakeCacheRedis.ttls.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POSTs enforceQuota + bypassCache + targetMessageId, bypasses cache read on rerun, refreshes plain-text cache, and omits engine/version from reply', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jobId: 'audio-job-1',
          requestId: 'req-1',
          status: JobStatus.Completed,
          result: {
            requestId: 'req-1',
            success: true,
            content: 'Hello from a private DM voice note.',
            provider: 'voice-engine',
            sttEngine: 'nemo',
            sttVersion: 'nvidia/parakeet-tdt-0.6b-v3',
            footerStyle: 'compact',
          },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jobId: 'audio-job-2',
          requestId: 'req-2',
          status: JobStatus.Completed,
          result: {
            requestId: 'req-2',
            success: true,
            content: 'Freshly re-transcribed voice note.',
            provider: 'voice-engine',
            sttEngine: 'parakeet-cpp',
            sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
            footerStyle: 'compact',
          },
        }),
      } as Response);

    const firstUrl =
      'https://cdn.discordapp.com/attachments/111/222/voice-message.ogg?ex=111&is=aaa&hm=111';
    const firstInteraction = makeVoiceInteraction(firstUrl);

    await transcribeVoiceMessageCommand.execute(
      firstInteraction as unknown as MessageContextMenuCommandInteraction
    );

    // (a) 1st invocation hits gateway with enforceQuota + bypassCache + targetMessageId, writes plain-text cache with TTL 3600
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://gateway.test/api/internal/ai/transcribe?wait=true');
    expect(init?.method).toBe('POST');
    const requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(requestBody).toMatchObject({
      userId: 'invoker-user-42',
      channelId: 'private-dm-100',
      enforceQuota: true,
      bypassCache: true,
      targetMessageId: 'target-msg-500',
    });

    expect(fakeCacheRedis.entries.size).toBe(1);
    const [storedKey] = Array.from(fakeCacheRedis.entries.keys());
    expect(fakeCacheRedis.entries.get(storedKey)).toBe('Hello from a private DM voice note.');
    expect(fakeCacheRedis.ttls.get(storedKey)).toBe(INTERVALS.VOICE_TRANSCRIPT_TTL);
    expect(INTERVALS.VOICE_TRANSCRIPT_TTL).toBe(3600);

    expect(firstInteraction.deferReply).toHaveBeenCalledTimes(1);
    expect(firstInteraction.editReply).toHaveBeenCalledTimes(1);
    const firstReply = firstInteraction.editReply.mock.calls[0][0] as {
      content: string;
      allowedMentions: { parse: string[] };
    };
    expect(firstReply.content).toContain('Hello from a private DM voice note.');
    expect(firstReply.content).toContain('-# via [');
    expect(firstReply.content).not.toContain('nvidia/parakeet-tdt-0.6b-v3');
    expect(firstReply.allowedMentions).toEqual({ parse: [] });

    // (b) 2nd invocation on the same base URL with a refreshed Discord CDN signature bypasses cache read and refreshes cache
    const resignedUrl =
      'https://cdn.discordapp.com/attachments/111/222/voice-message.ogg?ex=222&hm=bbb';
    const secondInteraction = makeVoiceInteraction(resignedUrl);

    await transcribeVoiceMessageCommand.execute(
      secondInteraction as unknown as MessageContextMenuCommandInteraction
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondRequestBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as Record<
      string,
      unknown
    >;
    expect(secondRequestBody).toMatchObject({
      userId: 'invoker-user-42',
      channelId: 'private-dm-100',
      enforceQuota: true,
      bypassCache: true,
      targetMessageId: 'target-msg-500',
    });
    expect(fakeCacheRedis.get).not.toHaveBeenCalled();
    expect(fakeCacheRedis.entries.size).toBe(1);
    expect(fakeCacheRedis.entries.get(storedKey)).toBe('Freshly re-transcribed voice note.');

    const secondReply = secondInteraction.editReply.mock.calls[0][0] as {
      content: string;
      allowedMentions: { parse: string[] };
    };
    expect(secondReply.content).toContain('Freshly re-transcribed voice note.');
    expect(secondReply.content).not.toContain('parakeet-cpp');
    expect(secondReply.content).not.toContain('tdt-0.6b-v3-q8_0');
    expect(secondReply.allowedMentions).toEqual({ parse: [] });
  });

  it('preserves the prior cached transcript intact when a manual rerun fails or returns whitespace', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jobId: 'audio-job-good',
          requestId: 'req-good',
          status: JobStatus.Completed,
          result: {
            requestId: 'req-good',
            success: true,
            content: 'Good existing transcript.',
            provider: 'voice-engine',
            footerStyle: 'off',
          },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jobId: 'audio-job-blank',
          requestId: 'req-blank',
          status: JobStatus.Completed,
          result: {
            requestId: 'req-blank',
            success: true,
            content: '   \n\t  ',
            provider: 'voice-engine',
            footerStyle: 'off',
          },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jobId: 'audio-job-fail',
          requestId: 'req-fail',
          status: JobStatus.Completed,
          result: {
            requestId: 'req-fail',
            success: false,
            error: 'STT timeout',
            failureReason: 'timeout',
          },
        }),
      } as Response);

    const url = 'https://cdn.discordapp.com/attachments/555/666/voice-message.ogg?ex=1&hm=1';
    await transcribeVoiceMessageCommand.execute(
      makeVoiceInteraction(url) as unknown as MessageContextMenuCommandInteraction
    );
    const [storedKey] = Array.from(fakeCacheRedis.entries.keys());
    expect(fakeCacheRedis.entries.get(storedKey)).toBe('Good existing transcript.');

    await transcribeVoiceMessageCommand.execute(
      makeVoiceInteraction(url) as unknown as MessageContextMenuCommandInteraction
    );
    expect(fakeCacheRedis.entries.get(storedKey)).toBe('Good existing transcript.');

    await transcribeVoiceMessageCommand.execute(
      makeVoiceInteraction(url) as unknown as MessageContextMenuCommandInteraction
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fakeCacheRedis.entries.get(storedKey)).toBe('Good existing transcript.');
  });

  it('surfaces the rate-limit user copy when the gateway returns failureReason="rate_limited"', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'audio-job-limited',
        requestId: 'req-limited',
        status: JobStatus.Completed,
        result: {
          requestId: 'req-limited',
          success: false,
          error: 'Hourly limit reached for free voice transcription',
          failureReason: 'rate_limited',
        },
      }),
    } as Response);

    const interaction = makeVoiceInteraction(
      'https://cdn.discordapp.com/attachments/333/444/voice-message.ogg?ex=999&hm=zzz'
    );

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fakeCacheRedis.entries.size).toBe(0);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        "❌ Sorry, you've hit the hourly limit for free voice transcription. Try again in a little while, or connect your own Mistral or ElevenLabs key with /settings apikey set.",
      allowedMentions: { parse: [] },
    });
  });
});
