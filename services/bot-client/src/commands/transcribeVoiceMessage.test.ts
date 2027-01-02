/**
 * Tests for the "Transcribe Voice Message" user-installable context-menu command.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AttachmentBuilder,
  Collection,
  MessageFlags,
  MessageFlagsBitField,
  MessageReferenceType,
  type MessageContextMenuCommandInteraction,
  type MessageSnapshot,
} from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import {
  AudioTooLargeError,
  AudioTooLongError,
  SttRateLimitError,
  SttUnavailableError,
  TimeoutError,
  UnsupportedAudioFormatError,
} from '@tzurot/common-types/utils/errors';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

vi.mock('../utils/gatewayServiceCalls.js', () => ({
  transcribe: vi.fn(),
}));

vi.mock('../redis.js', () => ({
  voiceTranscriptCache: {
    get: vi.fn(),
    store: vi.fn().mockResolvedValue(undefined),
  },
}));

import { voiceTranscriptCache } from '../redis.js';
import { buildBotAudioFilename } from '../utils/botAudioClassifier.js';
import { transcribe } from '../utils/gatewayServiceCalls.js';
import transcribeVoiceMessageCommand from './transcribeVoiceMessage.js';

interface MockTargetAttachment {
  url: string;
  contentType: string | null;
  name: string;
  size: number;
  duration: number | null;
  waveform?: string | null;
}

function makeInteraction(opts: {
  invokerId?: string;
  targetAuthorId?: string;
  botUserId?: string;
  channelId?: string;
  channel?: unknown;
  attachments?: MockTargetAttachment[];
  flags?: MessageFlagsBitField;
  forwardedAttachments?: MockTargetAttachment[];
}) {
  const attachmentMap = new Map<string, MockTargetAttachment>(
    (opts.attachments ?? []).map((att, idx) => [`att-${idx}`, att])
  );
  const snapshots =
    opts.forwardedAttachments !== undefined
      ? new Collection<string, MessageSnapshot>([
          [
            'snap-0',
            {
              attachments: new Map(
                opts.forwardedAttachments.map((att, idx) => [`fwd-${idx}`, att])
              ),
            } as unknown as MessageSnapshot,
          ],
        ])
      : undefined;

  const interaction = {
    user: { id: opts.invokerId ?? 'invoker-user-1' },
    client: { user: { id: opts.botUserId ?? 'bot-user-999' } },
    channelId: opts.channelId ?? 'dm-channel-42',
    channel: 'channel' in opts ? opts.channel : null,
    targetMessage: {
      id: 'target-msg-777',
      author: { id: opts.targetAuthorId ?? 'sender-user-2' },
      attachments: attachmentMap,
      flags: opts.flags,
      reference:
        opts.forwardedAttachments !== undefined
          ? { type: MessageReferenceType.Forward }
          : undefined,
      messageSnapshots: snapshots,
    },
    reply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };

  return interaction;
}

const VOICE_ATTACHMENT: MockTargetAttachment = {
  url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg',
  contentType: 'audio/ogg',
  name: 'voice-message.ogg',
  size: 4096,
  duration: 14.2,
  waveform: 'AAAA',
};

describe('transcribeVoiceMessage context-menu command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(voiceTranscriptCache.get).mockResolvedValue(null);
    vi.mocked(voiceTranscriptCache.store).mockResolvedValue(undefined);
  });

  it('builds user-installable message context-menu JSON with Guild/BotDM/PrivateChannel contexts', () => {
    expect(transcribeVoiceMessageCommand.userInstallable).toBe(true);
    expect(transcribeVoiceMessageCommand.deferralMode).toBe('none');
    expect(transcribeVoiceMessageCommand.data.toJSON()).toEqual({
      name: 'Transcribe Voice Message',
      type: 3,
      integration_types: [0, 1],
      contexts: [0, 1, 2],
    });
  });

  it('replies ephemerally without deferring when target message has no voice attachment', async () => {
    const interaction = makeInteraction({
      attachments: [
        {
          url: 'https://cdn.discordapp.com/attachments/1/2/pic.png',
          contentType: 'image/png',
          name: 'pic.png',
          size: 512,
          duration: null,
        },
      ],
    });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: '❌ That message does not contain a voice message.',
      flags: MessageFlags.Ephemeral,
    });
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('replies ephemerally without deferring for bot own direct voice message', async () => {
    const interaction = makeInteraction({
      botUserId: 'bot-999',
      targetAuthorId: 'bot-999',
      attachments: [VOICE_ATTACHMENT],
    });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        "ℹ️ That voice message was spoken by one of my characters — I don't re-transcribe my own audio.",
      flags: MessageFlags.Ephemeral,
    });
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('replies ephemerally without deferring for forwarded own-bot TTS voice message', async () => {
    const botId = '123456789012345678';
    const interaction = makeInteraction({
      botUserId: botId,
      targetAuthorId: 'human-2',
      forwardedAttachments: [
        {
          ...VOICE_ATTACHMENT,
          name: buildBotAudioFilename({
            clientId: botId,
            personalitySlug: 'luna',
            extension: 'ogg',
          }),
        },
      ],
    });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        "ℹ️ That voice message was spoken by one of my characters — I don't re-transcribe my own audio.",
      flags: MessageFlags.Ephemeral,
    });
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('transcribes a direct voice message, bills the invoker (not target author), and posts publicly with allowedMentions disabled', async () => {
    vi.mocked(transcribe).mockResolvedValueOnce({
      content: 'SECRET_TRANSCRIPT_TEXT hello everyone',
      provider: 'mistral',
      sttEngine: 'mistral',
      sttVersion: 'voxtral-mini-latest',
      footerStyle: 'compact',
    });

    const interaction = makeInteraction({
      invokerId: 'invoker-77',
      targetAuthorId: 'sender-88',
      channelId: 'private-dm-55',
      channel: null,
      attachments: [VOICE_ATTACHMENT],
    });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    expect(interaction.deferReply).toHaveBeenCalledWith();
    expect(interaction.followUp).not.toHaveBeenCalled();

    // Seam assertion: billed to interaction.user.id (NOT target.author.id), bypasses cache, targets message id
    expect(transcribe).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          url: VOICE_ATTACHMENT.url,
          originalUrl: VOICE_ATTACHMENT.url,
          isVoiceMessage: true,
        }),
      ]),
      'invoker-77',
      'private-dm-55',
      { enforceQuota: true, bypassCache: true, targetMessageId: 'target-msg-777' }
    );

    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const replyPayload = interaction.editReply.mock.calls[0][0] as {
      content: string;
      allowedMentions: { parse: string[] };
    };
    expect(replyPayload.content).toContain('SECRET_TRANSCRIPT_TEXT hello everyone');
    expect(replyPayload.content).toContain('-# via [Mistral](<');
    expect(replyPayload.content).not.toContain('voxtral-mini-latest');
    expect(replyPayload.allowedMentions).toEqual({ parse: [] });

    // Privacy invariant: logger never receives transcript text
    const allLogs = JSON.stringify([
      ...mockLogger.info.mock.calls,
      ...mockLogger.debug.mock.calls,
      ...mockLogger.warn.mock.calls,
      ...mockLogger.error.mock.calls,
    ]);
    expect(allLogs).not.toContain('SECRET_TRANSCRIPT_TEXT');
  });

  it('transcribes forwarded voice messages and Vencord video/webm voice messages', async () => {
    vi.mocked(transcribe).mockResolvedValue({
      content: 'transcribed ok',
      provider: 'voice-engine',
      footerStyle: 'off',
    });

    const forwardedInteraction = makeInteraction({
      forwardedAttachments: [VOICE_ATTACHMENT],
    });
    await transcribeVoiceMessageCommand.execute(
      forwardedInteraction as unknown as MessageContextMenuCommandInteraction
    );
    expect(forwardedInteraction.editReply).toHaveBeenCalledWith({
      content: 'transcribed ok',
      allowedMentions: { parse: [] },
    });

    const vencordInteraction = makeInteraction({
      flags: new MessageFlagsBitField(MessageFlags.IsVoiceMessage),
      attachments: [
        {
          ...VOICE_ATTACHMENT,
          contentType: 'video/webm',
        },
      ],
    });
    await transcribeVoiceMessageCommand.execute(
      vencordInteraction as unknown as MessageContextMenuCommandInteraction
    );
    expect(vencordInteraction.editReply).toHaveBeenCalledWith({
      content: 'transcribed ok',
      allowedMentions: { parse: [] },
    });
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it('bypasses Redis cache read on manual rerun, calls gateway with bypassCache and targetMessageId, and refreshes cache', async () => {
    vi.mocked(voiceTranscriptCache.get).mockResolvedValueOnce('stale cached transcript');
    vi.mocked(transcribe).mockResolvedValueOnce({
      content: 'fresh rerun transcript',
      provider: 'voice-engine',
      sttEngine: 'parakeet-cpp',
      sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      footerStyle: 'off',
    });
    const interaction = makeInteraction({ attachments: [VOICE_ATTACHMENT] });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(voiceTranscriptCache.get).not.toHaveBeenCalled();
    expect(transcribe).toHaveBeenCalledWith(expect.any(Array), 'invoker-user-1', 'dm-channel-42', {
      enforceQuota: true,
      bypassCache: true,
      targetMessageId: 'target-msg-777',
    });
    expect(voiceTranscriptCache.store).toHaveBeenCalledWith(
      VOICE_ATTACHMENT.url,
      'fresh rerun transcript'
    );
    expect(interaction.deferReply).toHaveBeenCalledWith();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'fresh rerun transcript',
      allowedMentions: { parse: [] },
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it('attaches transcript.txt on the same editReply with zero followUp when transcript exceeds 2000 chars', async () => {
    const longText = 'a'.repeat(DISCORD_LIMITS.MESSAGE_LENGTH + 50);
    vi.mocked(transcribe).mockResolvedValueOnce({
      content: longText,
      provider: 'mistral',
      footerStyle: 'compact',
    });
    const interaction = makeInteraction({ attachments: [VOICE_ATTACHMENT] });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls[0][0] as {
      content: string;
      files: AttachmentBuilder[];
      allowedMentions: { parse: string[] };
    };
    expect(payload.content).toContain(
      `Transcript attached (${longText.length} characters — too long to post inline).`
    );
    expect(payload.content).toContain('-# via [Mistral](<');
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0]).toBeInstanceOf(AttachmentBuilder);
    expect(payload.files[0].name).toBe('transcript.txt');
    expect((payload.files[0].attachment as Buffer).toString('utf-8')).toBe(longText);
  });

  it('overflows to transcript.txt when raw transcript is <= 2000 chars but attribution pushes it over 2000', async () => {
    const nearLimitText = 'b'.repeat(DISCORD_LIMITS.MESSAGE_LENGTH - 5);
    vi.mocked(transcribe).mockResolvedValueOnce({
      content: nearLimitText,
      provider: 'mistral',
      footerStyle: 'compact',
    });
    const interaction = makeInteraction({ attachments: [VOICE_ATTACHMENT] });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(interaction.followUp).not.toHaveBeenCalled();
    const payload = interaction.editReply.mock.calls[0][0] as {
      content: string;
      files: AttachmentBuilder[];
    };
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0].name).toBe('transcript.txt');
    expect(payload.content).toContain('Transcript attached');
  });

  it.each([
    {
      name: 'SttRateLimitError',
      error: new SttRateLimitError(),
      expected:
        "❌ Sorry, you've hit the hourly limit for free voice transcription. Try again in a little while, or connect your own Mistral or ElevenLabs key with /settings apikey set.",
    },
    {
      name: 'AudioTooLargeError',
      error: new AudioTooLargeError(),
      expected: '❌ Sorry, that voice message file is too large to transcribe.',
    },
    {
      name: 'AudioTooLongError',
      error: new AudioTooLongError(),
      expected:
        '❌ Sorry, that voice message is too long to transcribe. Please try sending a shorter one.',
    },
    {
      name: 'TimeoutError',
      error: new TimeoutError(1000, 'stt'),
      expected:
        '❌ Sorry, transcription is taking too long — the voice service may be starting up. Please try again in a moment.',
    },
    {
      name: 'UnsupportedAudioFormatError',
      error: new UnsupportedAudioFormatError(),
      expected:
        "❌ Sorry, I couldn't read that audio format. Please try again with a WAV, MP3, OGG, or FLAC file.",
    },
    {
      name: 'SttUnavailableError',
      error: new SttUnavailableError(),
      expected:
        '❌ Sorry, the voice service is temporarily unavailable — it was retried several times without luck. Please try again shortly.',
    },
    {
      name: 'generic Error',
      error: new Error('unexpected'),
      expected: "❌ Sorry, I couldn't transcribe that voice message.",
    },
  ])('maps $name to user-facing error copy', async ({ error, expected }) => {
    vi.mocked(transcribe).mockRejectedValueOnce(error);
    const interaction = makeInteraction({ attachments: [VOICE_ATTACHMENT] });

    await transcribeVoiceMessageCommand.execute(
      interaction as unknown as MessageContextMenuCommandInteraction
    );

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expected,
      allowedMentions: { parse: [] },
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });
});
