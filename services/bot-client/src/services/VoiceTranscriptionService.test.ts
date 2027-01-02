/**
 * VoiceTranscriptionService Unit Tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VoiceTranscriptionService } from './VoiceTranscriptionService.js';
import type { Message } from 'discord.js';
import { MessageFlags, MessageFlagsBitField, MessageReferenceType } from 'discord.js';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';

// Mock dependencies
vi.mock('../utils/gatewayServiceCalls.js', () => ({
  transcribe: vi.fn(),
}));

vi.mock('../redis.js', () => ({
  voiceTranscriptCache: {
    store: vi.fn().mockResolvedValue(undefined),
    get: vi.fn(),
  },
}));

vi.mock('@tzurot/common-types/utils/discord', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/discord')>(
    '@tzurot/common-types/utils/discord'
  );
  return {
    ...actual,
    splitMessage: vi.fn((content: string) => {
      // Simple mock: split on 2000 char boundaries
      const chunks: string[] = [];
      for (let i = 0; i < content.length; i += 2000) {
        chunks.push(content.slice(i, i + 2000));
      }
      return chunks.length > 0 ? chunks : [content];
    }),
  };
});

import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { splitMessage } from '@tzurot/common-types/utils/discord';
import {
  AudioTooLongError,
  TimeoutError,
  UnsupportedAudioFormatError,
  SttUnavailableError,
} from '@tzurot/common-types/utils/errors';
import { voiceTranscriptCache } from '../redis.js';
import { transcribe } from '../utils/gatewayServiceCalls.js';

describe('VoiceTranscriptionService', () => {
  let service: VoiceTranscriptionService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();

    service = new VoiceTranscriptionService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('hasVoiceAttachment', () => {
    it('detects a voice message (audio content-type + duration)', () => {
      const message = createMockMessage({
        attachments: [
          {
            contentType: 'audio/ogg',
            duration: 5.2,
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(true);
    });

    it('does NOT treat a duration on a non-audio attachment as voice (guards against video)', () => {
      // A duration alone is not enough — a non-audio attachment that happens to
      // carry a duration (video, binary) is not a voice message.
      const message = createMockMessage({
        attachments: [
          {
            contentType: 'application/octet-stream',
            duration: 5.2,
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('does NOT transcribe a video attachment despite its duration (the MP4 false-positive)', () => {
      // A video carries a duration but a video/* content-type, so it must not be
      // treated as a voice message — the gate requires audio content-type AND duration.
      const message = createMockMessage({
        attachments: [
          {
            contentType: 'video/mp4',
            duration: 30,
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('should return false for non-voice attachments', () => {
      const message = createMockMessage({
        attachments: [
          {
            contentType: 'image/png',
            duration: null,
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('should return false when no attachments', () => {
      const message = createMockMessage({ attachments: [] });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('should detect voice attachment in forwarded message snapshot', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/forwarded.ogg',
                contentType: 'audio/ogg',
                name: 'voice.ogg',
                size: 50000,
                duration: 5.2,
              },
            ],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(true);
    });

    it('does NOT treat a forwarded duration-only (non-audio) snapshot attachment as voice', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/forwarded.bin',
                contentType: 'application/octet-stream',
                name: 'voice.bin',
                size: 50000,
                duration: 10.0,
              },
            ],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('does NOT treat a forwarded video snapshot attachment as voice (MP4 false-positive)', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/video/forwarded.mp4',
                contentType: 'video/mp4',
                name: 'clip.mp4',
                size: 500000,
                duration: 30.0,
              },
            ],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('should return false when forwarded snapshot has no audio', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/image.png',
                contentType: 'image/png',
                name: 'image.png',
                size: 50000,
                duration: null,
              },
            ],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('should return false when forwarded snapshot has empty attachments', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('should return false when forwarded snapshot has null attachments', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: null,
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    // The forwarded branch delegates to `hasForwardedVoiceAttachment`, which reads a
    // precomputed `isVoiceMessage` flag rather than re-running the predicate over raw
    // snapshot attachments. These pin the inputs where the two mechanisms could
    // plausibly disagree.

    it('detects a forwarded voice snapshot with an OMITTED content-type (duration fallback)', () => {
      // The one case the two mechanisms most plausibly diverge on: with no
      // content-type there is no audio/* discriminator, so detection rests entirely
      // on the duration fallback. It survives only because the flag is computed from
      // the RAW attachment, before a null content-type is normalized to octet-stream.
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/forwarded-no-ct.ogg',
                contentType: null,
                name: 'voice.ogg',
                size: 50000,
                duration: 5.2,
              },
            ],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(true);
    });

    it('does NOT treat a forwarded content-type-less snapshot attachment WITHOUT duration as voice', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/forwarded-no-ct.bin',
                contentType: null,
                name: 'file.bin',
                size: 50000,
                duration: null,
              },
            ],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('detects voice in a LATER snapshot, not just the first (multi-snapshot walk)', () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/image.png',
                contentType: 'image/png',
                name: 'image.png',
                size: 50000,
                duration: null,
              },
            ],
          },
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/second.ogg',
                contentType: 'audio/ogg',
                name: 'voice.ogg',
                size: 50000,
                duration: 5.2,
              },
            ],
          },
        ],
      });

      expect(service.hasVoiceAttachment(message)).toBe(true);
    });

    it('returns false for a forward whose snapshots Discord did not populate', () => {
      // `reference.type === Forward` with no snapshots: the old walk bailed on
      // `hasForwardedSnapshots`, the shared detector instead falls back to the MAIN
      // message's attachments — which the direct check above has already cleared.
      const message = createMockMessage({
        attachments: [
          {
            contentType: 'image/png',
            duration: null,
          },
        ],
        forwardReferenceWithoutSnapshots: true,
      });

      expect(service.hasVoiceAttachment(message)).toBe(false);
    });
  });

  describe('transcribe', () => {
    it('should skip transcription of bot own voice messages', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            duration: 5.2,
          },
        ],
        authorId: 'bot-user-999',
      });

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
      expect(vi.mocked(transcribe)).not.toHaveBeenCalled();
    });

    it('should transcribe voice message and send to Discord', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice-message.ogg',
            size: 50000,
            duration: 5.2,
            waveform: 'base64data',
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'This is the transcribed text',
      });

      const result = await service.transcribe(message, false, false);

      expect(result).toEqual({
        transcript: 'This is the transcribed text',
        continueToPersonalityHandler: false,
      });

      // Should send typing indicator
      expect((message.channel as { sendTyping?: unknown }).sendTyping).toHaveBeenCalledOnce();

      // Should call gateway transcribe with attachment metadata, userId, and channelId
      expect(vi.mocked(transcribe)).toHaveBeenCalledWith(
        [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            originalUrl: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice-message.ogg',
            size: 50000,
            isVoiceMessage: true,
            duration: 5.2,
            waveform: 'base64data',
          },
        ],
        'test-user-123',
        'test-channel-456'
      );

      // Should reply with transcript (without pinging user)
      expect(message.reply).toHaveBeenCalledWith({
        content: 'This is the transcribed text',
        allowedMentions: { parse: [], repliedUser: false },
      });

      // Should cache in Redis
      expect(voiceTranscriptCache.store).toHaveBeenCalledWith(
        'https://cdn.discord.com/voice/123.ogg',
        'This is the transcribed text'
      );
    });

    it('detects and transcribes a video/webm voice message when the message carries IsVoiceMessage', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.webm',
            contentType: 'video/webm',
            name: 'voice-message.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
        flags: new MessageFlagsBitField(MessageFlags.IsVoiceMessage),
      });

      expect(service.hasVoiceAttachment(message)).toBe(true);

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Hello from a Vencord voice message',
      });

      await service.transcribe(message, false, false);

      expect(vi.mocked(transcribe)).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            contentType: 'video/webm',
            isVoiceMessage: true,
          }),
        ],
        'test-user-123',
        'test-channel-456'
      );
    });

    it('does not treat a video/webm attachment without IsVoiceMessage as a voice message', () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.webm',
            contentType: 'video/webm',
            name: 'clip.webm',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      // VoiceMessageProcessor gates the call to `transcribe()` on this check —
      // the production callsite never reaches the gateway for a plain file.
      expect(service.hasVoiceAttachment(message)).toBe(false);
    });

    it('appends a Discord subtext attribution to the last chunk when provider is known', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });
      vi.mocked(transcribe).mockResolvedValue({
        content: 'Hello there',
        provider: 'mistral',
      });

      await service.transcribe(message, false, false);

      // Single chunk → attribution appended to the only reply
      expect(message.reply).toHaveBeenCalledWith({
        content: 'Hello there\n-# via [Mistral](<https://mistral.ai/news/voxtral>)',
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('omits attribution when provider is unknown (silent rather than ugly)', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });
      vi.mocked(transcribe).mockResolvedValue({
        content: 'Hello there',
        // no provider field
      });

      await service.transcribe(message, false, false);

      expect(message.reply).toHaveBeenCalledWith({
        content: 'Hello there',
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('omits attribution when footerStyle=off (user opted out)', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });
      vi.mocked(transcribe).mockResolvedValue({
        content: 'Hello there',
        provider: 'mistral',
        footerStyle: 'off', // explicit user-default opt-out
      });

      await service.transcribe(message, false, false);

      expect(message.reply).toHaveBeenCalledWith({
        content: 'Hello there',
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('renders attribution when footerStyle=compact (explicit)', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });
      vi.mocked(transcribe).mockResolvedValue({
        content: 'Hello there',
        provider: 'mistral',
        footerStyle: 'compact',
      });

      await service.transcribe(message, false, false);

      expect(message.reply).toHaveBeenCalledWith({
        content: 'Hello there\n-# via [Mistral](<https://mistral.ai/news/voxtral>)',
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('renders attribution when footerStyle is undefined (deploy-window back-compat)', async () => {
      // During a deploy-window mismatch where api-gateway hasn't deployed yet,
      // the bot-client may see responses without the footerStyle field.
      // Footer should keep rendering — preserving the pre-toggle behavior.
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });
      vi.mocked(transcribe).mockResolvedValue({
        content: 'Hello there',
        provider: 'mistral',
        // footerStyle intentionally omitted
      });

      await service.transcribe(message, false, false);

      expect(message.reply).toHaveBeenCalledWith({
        content: 'Hello there\n-# via [Mistral](<https://mistral.ai/news/voxtral>)',
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('should set continueToPersonalityHandler=true when hasMention=true', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcript with mention',
      });

      const result = await service.transcribe(message, true, false);

      expect(result?.continueToPersonalityHandler).toBe(true);
    });

    it('should set continueToPersonalityHandler=true when isReply=true', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcript as reply',
      });

      const result = await service.transcribe(message, false, true);

      expect(result?.continueToPersonalityHandler).toBe(true);
    });

    it('should handle chunked transcripts', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 30.0,
          },
        ],
      });

      // Long transcript that will be chunked
      const longTranscript = 'x'.repeat(3000);
      vi.mocked(transcribe).mockResolvedValue({
        content: longTranscript,
      });

      await service.transcribe(message, false, false);

      // Should call splitMessage for chunking
      expect(splitMessage).toHaveBeenCalledWith(longTranscript);

      // Should send multiple replies (mocked to create 2 chunks)
      expect(message.reply).toHaveBeenCalledTimes(2);
    });

    it('falls back to a separate attribution message when inline would exceed the 2000-char limit', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 30.0,
          },
        ],
      });

      // 4000-char transcript → splits into [2000, 2000]. Inlining attribution
      // on the last chunk would yield 2045+ chars, tripping Discord's 50035
      // error. Verify the helper falls back to a separate follow-up reply.
      const longTranscript = 'x'.repeat(4000);
      vi.mocked(transcribe).mockResolvedValue({
        content: longTranscript,
        provider: 'voice-engine', // longest display name → worst-case overflow
      });

      await service.transcribe(message, false, false);

      // Expect 3 replies: chunk1 (2000), chunk2 (2000, raw), attribution (~46)
      expect(message.reply).toHaveBeenCalledTimes(3);
      const calls = (message.reply as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls[0][0].content).toBe('x'.repeat(2000));
      expect(calls[1][0].content).toBe('x'.repeat(2000));
      expect(calls[1][0].content).not.toContain('-# via ');
      expect(calls[2][0].content).toBe(
        '-# via [Self-hosted (Parakeet TDT)](<https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2>)'
      );
    });

    it('attaches the provider attribution only to the LAST chunk on multi-chunk transcripts', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 30.0,
          },
        ],
      });

      // 3000-char transcript splits into two 2000-char chunks via the mocked
      // splitMessage at the top of this file. Pin the invariant that the
      // attribution rides only on the final chunk so future loop changes
      // can't silently put it on every chunk or skip it entirely.
      const longTranscript = 'x'.repeat(3000);
      vi.mocked(transcribe).mockResolvedValue({
        content: longTranscript,
        provider: 'mistral',
      });

      await service.transcribe(message, false, false);

      expect(message.reply).toHaveBeenCalledTimes(2);
      const calls = (message.reply as ReturnType<typeof vi.fn>).mock.calls;

      // First chunk: raw, no attribution
      expect(calls[0][0].content).toBe('x'.repeat(2000));
      expect(calls[0][0].content).not.toContain('-# via ');

      // Last chunk: ends with the attribution line
      expect(calls[1][0].content).toBe(
        `${'x'.repeat(1000)}\n-# via [Mistral](<https://mistral.ai/news/voxtral>)`
      );
    });

    it('should handle missing contentType gracefully', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.bin',
            contentType: null,
            name: 'voice.bin',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcribed text',
      });

      await service.transcribe(message, false, false);

      // Should use CONTENT_TYPES.BINARY as fallback
      const call = vi.mocked(transcribe).mock.calls[0][0];
      expect(call[0].contentType).toBe(CONTENT_TYPES.BINARY);
    });

    it('should return null and send error message when transcription fails', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockRejectedValue(new Error('Transcription failed'));

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
      expect(message.reply).toHaveBeenCalledWith({
        content: "Sorry, I couldn't transcribe that voice message.",
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('should send timeout-specific error when transcription times out', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      // AbortSignal.timeout() throws DOMException with name 'TimeoutError'
      const timeoutError = new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError'
      );
      vi.mocked(transcribe).mockRejectedValue(timeoutError);

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
      expect(message.reply).toHaveBeenCalledWith({
        content: expect.stringContaining('taking too long'),
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('should show a "too long" message when transcription rejects with AudioTooLongError', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 800,
          },
        ],
      });

      vi.mocked(transcribe).mockRejectedValue(new AudioTooLongError('Audio too long (800s).'));

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
      expect(message.reply).toHaveBeenCalledWith({
        content: expect.stringContaining('too long'),
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('should show a format message when transcription rejects with UnsupportedAudioFormatError', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5,
          },
        ],
      });

      vi.mocked(transcribe).mockRejectedValue(
        new UnsupportedAudioFormatError('Audio format not recognised')
      );

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
      expect(message.reply).toHaveBeenCalledWith({
        content:
          "Sorry, I couldn't read that audio format. Please try again with a WAV, MP3, OGG, or FLAC file.",
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('should return null when gateway returns empty response', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue(
        null as unknown as Awaited<ReturnType<typeof transcribe>>
      );

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
      expect(message.reply).toHaveBeenCalledWith({
        content: "Sorry, I couldn't transcribe that voice message.",
        allowedMentions: { parse: [], repliedUser: false },
      });
    });

    it('should return null when gateway returns response without content', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({ content: '' });

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
    });

    it('should not throw if error reply fails', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockRejectedValue(new Error('Transcription failed'));
      (message.reply as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Channel deleted'));

      // Should not throw
      const result = await service.transcribe(message, false, false);
      expect(result).toBeNull();
    });

    it('should refresh typing indicator every 8s during long transcriptions', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 30.0,
          },
        ],
      });

      // Make transcription take time so intervals fire
      vi.mocked(transcribe).mockImplementation(
        () =>
          new Promise(resolve => {
            // eslint-disable-next-line no-restricted-syntax -- Mocked 20s transcription latency under vi.useFakeTimers(); driven by advanceTimersByTimeAsync below to prove the typing-refresh interval fires during a long transcription, not a real delay
            setTimeout(() => resolve({ content: 'Transcript' }), 20000);
          })
      );

      const promise = service.transcribe(message, false, false);

      // Initial sendTyping called immediately
      expect((message.channel as any).sendTyping).toHaveBeenCalledTimes(1);

      // Advance 8s — interval fires
      await vi.advanceTimersByTimeAsync(8000);
      expect((message.channel as any).sendTyping).toHaveBeenCalledTimes(2);

      // Advance another 8s — interval fires again
      await vi.advanceTimersByTimeAsync(8000);
      expect((message.channel as any).sendTyping).toHaveBeenCalledTimes(3);

      // Advance past the setTimeout (4s more to reach 20s total)
      await vi.advanceTimersByTimeAsync(4000);

      const result = await promise;
      expect(result?.transcript).toBe('Transcript');
    });

    it('should clear typing interval on success', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcript',
      });

      await service.transcribe(message, false, false);

      // After completion, advancing time should NOT trigger more sendTyping calls
      const callCount = (message.channel as any).sendTyping.mock.calls.length;
      await vi.advanceTimersByTimeAsync(16000);
      expect((message.channel as any).sendTyping).toHaveBeenCalledTimes(callCount);
    });

    it('should clear typing interval on error', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockRejectedValue(new Error('Network error'));

      await service.transcribe(message, false, false);

      // After error, advancing time should NOT trigger more sendTyping calls
      const callCount = (message.channel as any).sendTyping.mock.calls.length;
      await vi.advanceTimersByTimeAsync(16000);
      expect((message.channel as any).sendTyping).toHaveBeenCalledTimes(callCount);
    });

    describe('taking-longer notice', () => {
      const VOICE_ATTACHMENT = {
        url: 'https://cdn.discord.com/voice/123.ogg',
        contentType: 'audio/ogg',
        name: 'voice.ogg',
        size: 50000,
        duration: 5.2,
      };

      function transcribeResolvingAfter(ms: number, outcome: 'resolve' | 'reject'): void {
        vi.mocked(transcribe).mockImplementation(
          () =>
            new Promise((resolve, reject) => {
              setTimeout(() => {
                if (outcome === 'resolve') {
                  resolve({ content: 'Slow but successful transcript' });
                } else {
                  reject(new Error('slow failure'));
                }
              }, ms);
            })
        );
      }

      it('sends the notice ONCE past the threshold and deletes it on success', async () => {
        const message = createMockMessage({ attachments: [VOICE_ATTACHMENT], channelSend: true });
        transcribeResolvingAfter(40_000, 'resolve');

        const promise = service.transcribe(message, false, false);
        // Interval ticks at 8/16/24/32s — threshold (20s) crossed at the 24s tick.
        await vi.advanceTimersByTimeAsync(35_000);
        const send = (message.channel as any).send;
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0]).toContain('taking longer than expected');

        await vi.advanceTimersByTimeAsync(10_000); // completes the transcription
        const result = await promise;
        expect(result?.transcript).toBe('Slow but successful transcript');

        // The notice must not linger next to the delivered transcript.
        const sentNotice = await send.mock.results[0].value;
        expect(sentNotice.delete).toHaveBeenCalledTimes(1);
      });

      it('never sends the notice on the fast path', async () => {
        const message = createMockMessage({ attachments: [VOICE_ATTACHMENT], channelSend: true });
        vi.mocked(transcribe).mockResolvedValue({ content: 'Fast transcript' });

        await service.transcribe(message, false, false);
        await vi.advanceTimersByTimeAsync(60_000); // interval already cleared

        expect((message.channel as any).send).not.toHaveBeenCalled();
      });

      it('deletes a notice whose send resolves AFTER the transcription finishes (race guard)', async () => {
        // The trickiest branch: finish() fires while channel.send is still in
        // flight. The late-resolving notice must be deleted on arrival, not
        // stranded as a false "still stuck" signal.
        const message = createMockMessage({ attachments: [VOICE_ATTACHMENT], channelSend: true });
        const lateDelete = vi.fn().mockResolvedValue(undefined);
        // Fake-timer delay (suite runs under vi.useFakeTimers): the send
        // resolves 30s after being triggered (~24s) = ~54s, well past the
        // transcription completing at 26s.
        const sendResolveDelayMs = 30_000;
        (message.channel as any).send = vi.fn().mockImplementation(
          () =>
            new Promise(resolve => {
              setTimeout(
                () => resolve({ id: 'late-notice', delete: lateDelete }),
                sendResolveDelayMs
              );
            })
        );
        transcribeResolvingAfter(26_000, 'resolve');

        const promise = service.transcribe(message, false, false);
        await vi.advanceTimersByTimeAsync(26_000); // notice triggered at 24s; transcription done at 26s
        const result = await promise;
        expect(result?.transcript).toBe('Slow but successful transcript');
        expect(lateDelete).not.toHaveBeenCalled(); // send still in flight

        await vi.advanceTimersByTimeAsync(30_000); // the late send resolves
        expect(lateDelete).toHaveBeenCalledTimes(1);
      });

      it('survives a failed notice send (transcript still delivered)', async () => {
        const message = createMockMessage({ attachments: [VOICE_ATTACHMENT], channelSend: true });
        (message.channel as any).send = vi.fn().mockRejectedValue(new Error('Missing Permissions'));
        transcribeResolvingAfter(30_000, 'resolve');

        const promise = service.transcribe(message, false, false);
        await vi.advanceTimersByTimeAsync(35_000);
        const result = await promise;

        expect((message.channel as any).send).toHaveBeenCalledTimes(1);
        expect(result?.transcript).toBe('Slow but successful transcript');
      });

      it('deletes the notice on error too (three-state UX: typing → notice → error)', async () => {
        const message = createMockMessage({ attachments: [VOICE_ATTACHMENT], channelSend: true });
        transcribeResolvingAfter(30_000, 'reject');

        const promise = service.transcribe(message, false, false);
        await vi.advanceTimersByTimeAsync(24_000);
        const send = (message.channel as any).send;
        expect(send).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(10_000);
        const result = await promise;
        expect(result).toBeNull(); // error path replies + returns null

        const sentNotice = await send.mock.results[0].value;
        expect(sentNotice.delete).toHaveBeenCalledTimes(1);
      });
    });

    it('shows the retry-aware message for SttUnavailableError', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
      });

      vi.mocked(transcribe).mockRejectedValue(new SttUnavailableError());

      const result = await service.transcribe(message, false, false);

      expect(result).toBeNull();
      expect(message.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('temporarily unavailable'),
        })
      );
    });

    it('should skip typing indicator if channel does not support it', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/123.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 50000,
            duration: 5.2,
          },
        ],
        noTypingSupport: true,
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcript',
      });

      await service.transcribe(message, false, false);

      // Should not have called sendTyping
      expect((message.channel as { sendTyping?: unknown }).sendTyping).toBeUndefined();
    });

    it('should transcribe voice from forwarded message snapshot when no direct attachments', async () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/forwarded.ogg',
                contentType: 'audio/ogg',
                name: 'forwarded-voice.ogg',
                size: 45000,
                duration: 8.5,
                waveform: 'forwardedWaveformData',
              },
            ],
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcribed from forwarded message',
      });

      const result = await service.transcribe(message, false, false);

      expect(result).toEqual({
        transcript: 'Transcribed from forwarded message',
        continueToPersonalityHandler: false,
      });

      // Should call gateway transcribe with forwarded attachment metadata, userId, and channelId
      expect(vi.mocked(transcribe)).toHaveBeenCalledWith(
        [
          {
            url: 'https://cdn.discord.com/voice/forwarded.ogg',
            originalUrl: 'https://cdn.discord.com/voice/forwarded.ogg',
            contentType: 'audio/ogg',
            name: 'forwarded-voice.ogg',
            size: 45000,
            isVoiceMessage: true,
            duration: 8.5,
            waveform: 'forwardedWaveformData',
          },
        ],
        'test-user-123',
        'test-channel-456'
      );

      // Should cache in Redis with forwarded attachment URL
      expect(voiceTranscriptCache.store).toHaveBeenCalledWith(
        'https://cdn.discord.com/voice/forwarded.ogg',
        'Transcribed from forwarded message'
      );
    });

    it('should handle forwarded snapshot with null contentType', async () => {
      const message = createMockMessage({
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/forwarded.bin',
                contentType: null,
                name: 'forwarded-voice.bin',
                size: 45000,
                duration: 5.0,
              },
            ],
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcribed with fallback content type',
      });

      await service.transcribe(message, false, false);

      // Should use CONTENT_TYPES.BINARY as fallback
      const call = vi.mocked(transcribe).mock.calls[0][0];
      expect(call[0].contentType).toBe(CONTENT_TYPES.BINARY);
    });

    it('should prefer direct attachments over forwarded snapshots', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/direct.ogg',
            contentType: 'audio/ogg',
            name: 'direct-voice.ogg',
            size: 30000,
            duration: 3.0,
          },
        ],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/forwarded.ogg',
                contentType: 'audio/ogg',
                name: 'forwarded-voice.ogg',
                size: 45000,
                duration: 8.5,
              },
            ],
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Transcribed direct attachment',
      });

      await service.transcribe(message, false, false);

      // Should use direct attachment, not forwarded
      const call = vi.mocked(transcribe).mock.calls[0][0];
      expect(call[0].url).toBe('https://cdn.discord.com/voice/direct.ogg');
    });

    it('should filter out non-audio attachments from direct attachments', async () => {
      const message = createMockMessage({
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/audio.ogg',
            contentType: 'audio/ogg',
            name: 'voice-message.ogg',
            size: 30000,
            duration: 3.0,
          },
          {
            url: 'https://cdn.discord.com/images/photo.png',
            contentType: 'image/png',
            name: 'photo.png',
            size: 500000,
            duration: null,
          },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({
        content: 'Audio only transcript',
      });

      await service.transcribe(message, false, false);

      // Should only send the audio attachment, not the image
      const call = vi.mocked(transcribe).mock.calls[0][0];
      expect(call).toHaveLength(1);
      expect(call[0].url).toBe('https://cdn.discord.com/voice/audio.ogg');
    });

    describe('bot-authored audio (forwarded persona voice messages)', () => {
      // Bot's clientId is 'bot-user-999' per createMockMessage's default.
      // Filenames matching `bot-user-999-{slug}-{ts}.{ext}` are recognized
      // as our own TTS output and should bypass STT entirely.
      const ownFilename = 'bot-user-999-lila-zot-lilit-mon8lv05.ogg';

      it('skips gateway STT call when forwarded snapshot audio is bot-authored', async () => {
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/forwarded.ogg',
                  contentType: 'audio/ogg',
                  name: ownFilename,
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });

        const result = await service.transcribe(message, false, false);

        expect(vi.mocked(transcribe)).not.toHaveBeenCalled();
        expect(result?.transcript).toContain('Forwarded voice message');
        expect(result?.transcript).toContain('lila-zot-lilit');
      });

      it('caches the placeholder so re-forwards reuse the same text', async () => {
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/forwarded.ogg',
                  contentType: 'audio/ogg',
                  name: ownFilename,
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });

        await service.transcribe(message, false, false);

        expect(voiceTranscriptCache.store).toHaveBeenCalledWith(
          'https://cdn.discord.com/voice/forwarded.ogg',
          expect.stringContaining('Forwarded voice message')
        );
      });

      it('does NOT post a visible reply — the skip is silent (log-only)', async () => {
        // The "we didn't re-transcribe our own TTS" notice is an implementation
        // detail; users shouldn't see it. We cache the placeholder for the
        // model's context but post nothing to the channel.
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/forwarded.ogg',
                  contentType: 'audio/ogg',
                  name: ownFilename,
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });

        await service.transcribe(message, false, false);

        const replyMock = (message as unknown as { reply: ReturnType<typeof vi.fn> }).reply;
        expect(replyMock).not.toHaveBeenCalled();
      });

      it('preserves continueToPersonalityHandler when forward has a mention/reply', async () => {
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/forwarded.ogg',
                  contentType: 'audio/ogg',
                  name: ownFilename,
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });

        const result = await service.transcribe(message, true, false);

        expect(result?.continueToPersonalityHandler).toBe(true);
      });

      it('does NOT skip STT when filename is from a different bot identity', async () => {
        // Filename is well-formed but uses someone else's clientId. This bot
        // should treat it as a regular forwarded audio (transcribe normally).
        const otherBotFilename = '111111111111111111-lila-zot-lilit-mon8lv05.ogg';
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/forwarded.ogg',
                  contentType: 'audio/ogg',
                  name: otherBotFilename,
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });
        vi.mocked(transcribe).mockResolvedValue({ content: 'transcribed text' });

        await service.transcribe(message, false, false);

        expect(vi.mocked(transcribe)).toHaveBeenCalledTimes(1);
      });

      it('falls through to normal STT when batch has mixed bot/human attachments', async () => {
        // Documented edge case in `classifyAsOwnBotAudio`: only short-circuits
        // when ALL attachments are bot-authored. A mixed batch (rare in
        // practice — voice messages are typically single-attachment) preserves
        // the human-authored audio's transcription by going through the
        // normal STT path.
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/bot.ogg',
                  contentType: 'audio/ogg',
                  name: ownFilename,
                  size: 50000,
                  duration: 5.2,
                },
                {
                  url: 'https://cdn.discord.com/voice/human.ogg',
                  contentType: 'audio/ogg',
                  name: 'human-recording.ogg',
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });
        vi.mocked(transcribe).mockResolvedValue({ content: 'transcribed text' });

        await service.transcribe(message, false, false);

        expect(vi.mocked(transcribe)).toHaveBeenCalledTimes(1);
      });

      it('falls through to normal STT when message.client.user is undefined', async () => {
        // discord.js types `client.user` as optional. Symmetric with the
        // send-side fallback in DiscordResponseSender: if we can't read the
        // bot's clientId, we can't classify, so we degrade to normal STT.
        // The fallback path is otherwise covered implicitly by the
        // `attachments.length === 0` guard, but this test makes the
        // contract explicit.
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/forwarded.ogg',
                  contentType: 'audio/ogg',
                  name: ownFilename,
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });
        // Override the default mock client.user.id to undefined.
        (message as unknown as { client: { user: undefined } }).client = { user: undefined };
        vi.mocked(transcribe).mockResolvedValue({ content: 'transcribed text' });

        await service.transcribe(message, false, false);

        expect(vi.mocked(transcribe)).toHaveBeenCalledTimes(1);
      });

      it('does NOT skip STT for legacy voice.ogg filenames', async () => {
        // Pre-fix uploads used `voice.{ext}`. Forwards of those should fall
        // through to normal STT (no clientId match in the filename).
        const message = createMockMessage({
          attachments: [],
          messageSnapshots: [
            {
              attachments: [
                {
                  url: 'https://cdn.discord.com/voice/legacy.ogg',
                  contentType: 'audio/ogg',
                  name: 'voice.ogg',
                  size: 50000,
                  duration: 5.2,
                },
              ],
            },
          ],
        });
        vi.mocked(transcribe).mockResolvedValue({ content: 'transcribed text' });

        await service.transcribe(message, false, false);

        expect(vi.mocked(transcribe)).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('transcript reply ordering', () => {
    const extractReplyText = (payload: unknown): string => {
      if (typeof payload === 'string') {
        return payload;
      }
      if (typeof payload === 'object' && payload !== null && 'content' in payload) {
        return String((payload as { content?: unknown }).content);
      }
      return String(payload);
    };

    it('posts replies in message send order even when the second finishes transcribing first', async () => {
      const replyOrder: string[] = [];
      let resolveFirst!: (value: { content: string }) => void;
      let resolveSecond!: (value: { content: string }) => void;

      vi.mocked(transcribe)
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveSecond = resolve;
            })
        );

      const first = createMockMessage({
        id: '1001',
        channelId: 'chan-order-1',
        createdTimestamp: 1_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/1.ogg', contentType: 'audio/ogg', duration: 5 },
        ],
      });
      const second = createMockMessage({
        id: '1002',
        channelId: 'chan-order-1',
        createdTimestamp: 2_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/2.ogg', contentType: 'audio/ogg', duration: 2 },
        ],
      });

      vi.mocked(first.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-1' } as never;
      });
      vi.mocked(second.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-2' } as never;
      });

      const p1 = service.transcribe(first, false, false);
      const p2 = service.transcribe(second, false, false);

      expect(vi.mocked(transcribe)).toHaveBeenCalledTimes(2);

      // Second finishes first, first finishes second.
      resolveSecond({ content: 'second' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      resolveFirst({ content: 'first' });
      await Promise.all([p1, p2]);

      expect(replyOrder).toEqual(['first', 'second']);
    });

    it('holds a fast clip behind a cold-starting retry clip without a duplicate taking-longer notice and caches immediately', async () => {
      const replyOrder: string[] = [];
      let resolveFirst!: (value: { content: string }) => void;
      let resolveSecond!: (value: { content: string }) => void;

      vi.mocked(transcribe)
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveSecond = resolve;
            })
        );

      const first = createMockMessage({
        id: '2001',
        channelId: 'chan-cold-start',
        createdTimestamp: 1_000,
        channelSend: true,
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/cold-1.ogg',
            contentType: 'audio/ogg',
            duration: 5,
          },
        ],
      });
      const second = createMockMessage({
        id: '2002',
        channelId: 'chan-cold-start',
        createdTimestamp: 2_000,
        channelSend: true,
        attachments: [
          {
            url: 'https://cdn.discord.com/voice/cold-2.ogg',
            contentType: 'audio/ogg',
            duration: 2,
          },
        ],
      });

      const firstSendNotice = (first.channel as unknown as { send: ReturnType<typeof vi.fn> }).send;
      const secondSendNotice = (second.channel as unknown as { send: ReturnType<typeof vi.fn> })
        .send;

      vi.mocked(first.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-1' } as never;
      });
      vi.mocked(second.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-2' } as never;
      });

      const p1 = service.transcribe(first, false, false);
      const p2 = service.transcribe(second, false, false);

      // Second clip hits the awake engine and finishes in 2s.
      await vi.advanceTimersByTimeAsync(2_000);
      resolveSecond({ content: 'awake-second' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Cached immediately while posting is held back.
      expect(voiceTranscriptCache.store).toHaveBeenCalledWith(
        'https://cdn.discord.com/voice/cold-2.ogg',
        'awake-second'
      );
      expect(replyOrder).toEqual([]);

      // Advance past the 24s notice tick while clip 1 is still cold-starting + retrying (130s total).
      await vi.advanceTimersByTimeAsync(128_000);
      expect(firstSendNotice).toHaveBeenCalledTimes(1);
      expect(secondSendNotice).not.toHaveBeenCalled();
      expect(replyOrder).toEqual([]);

      resolveFirst({ content: 'cold-first' });
      await Promise.all([p1, p2]);

      expect(replyOrder).toEqual(['cold-first', 'awake-second']);
      const sentNotice = await firstSendNotice.mock.results[0].value;
      expect(sentNotice.delete).toHaveBeenCalledTimes(1);
    });

    it('unblocks later clips immediately when an earlier clip fails or times out', async () => {
      const replyOrder: string[] = [];
      let rejectFirst!: (err: unknown) => void;
      let resolveSecond!: (value: { content: string }) => void;

      vi.mocked(transcribe)
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirst = reject;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveSecond = resolve;
            })
        );

      const first = createMockMessage({
        id: '3001',
        channelId: 'chan-error',
        createdTimestamp: 1_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/err-1.ogg', contentType: 'audio/ogg', duration: 5 },
        ],
      });
      const second = createMockMessage({
        id: '3002',
        channelId: 'chan-error',
        createdTimestamp: 2_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/err-2.ogg', contentType: 'audio/ogg', duration: 2 },
        ],
      });

      vi.mocked(first.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-err-1' } as never;
      });
      vi.mocked(second.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-2' } as never;
      });

      const p1 = service.transcribe(first, false, false);
      const p2 = service.transcribe(second, false, false);

      resolveSecond({ content: 'second-ok' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(replyOrder).toEqual([]);

      rejectFirst(new TimeoutError(TIMEOUTS.VOICE_ENGINE_API, 'voice transcription'));
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1).toBeNull();
      expect(r2?.transcript).toBe('second-ok');
      expect(replyOrder).toHaveLength(2);
      expect(replyOrder[0]).toContain('taking too long');
      expect(replyOrder[1]).toBe('second-ok');
    });

    it('releases a waiting clip after VOICE_TRANSCRIPT_ORDERING_MAX_WAIT and still posts the late predecessor', async () => {
      const replyOrder: string[] = [];
      let resolveFirst!: (value: { content: string }) => void;
      let resolveSecond!: (value: { content: string }) => void;

      vi.mocked(transcribe)
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveSecond = resolve;
            })
        );

      const first = createMockMessage({
        id: '4001',
        channelId: 'chan-timeout',
        createdTimestamp: 1_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/to-1.ogg', contentType: 'audio/ogg', duration: 5 },
        ],
      });
      const second = createMockMessage({
        id: '4002',
        channelId: 'chan-timeout',
        createdTimestamp: 2_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/to-2.ogg', contentType: 'audio/ogg', duration: 2 },
        ],
      });

      vi.mocked(first.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-1' } as never;
      });
      vi.mocked(second.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-2' } as never;
      });

      const p1 = service.transcribe(first, false, false);
      const p2 = service.transcribe(second, false, false);

      resolveSecond({ content: 'second-fast' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(TIMEOUTS.VOICE_TRANSCRIPT_ORDERING_MAX_WAIT - 1);
      expect(replyOrder).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await p2;
      expect(replyOrder).toEqual(['second-fast']);

      resolveFirst({ content: 'first-late' });
      await p1;
      expect(replyOrder).toEqual(['second-fast', 'first-late']);
    });

    it('orders clips in the same DM while keeping a different DM unblocked', async () => {
      const replyOrder: string[] = [];
      let resolveDm1First!: (value: { content: string }) => void;
      let resolveDm1Second!: (value: { content: string }) => void;
      let resolveDm2First!: (value: { content: string }) => void;

      vi.mocked(transcribe)
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveDm1First = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveDm1Second = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveDm2First = resolve;
            })
        );

      const dm1First = createMockMessage({
        id: '5001',
        channelId: 'dm-user-1',
        createdTimestamp: 1_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/dm1-1.ogg', contentType: 'audio/ogg', duration: 5 },
        ],
      });
      const dm1Second = createMockMessage({
        id: '5002',
        channelId: 'dm-user-1',
        createdTimestamp: 2_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/dm1-2.ogg', contentType: 'audio/ogg', duration: 2 },
        ],
      });
      const dm2First = createMockMessage({
        id: '5003',
        channelId: 'dm-user-2',
        createdTimestamp: 3_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/dm2-1.ogg', contentType: 'audio/ogg', duration: 2 },
        ],
      });

      for (const msg of [dm1First, dm1Second, dm2First]) {
        vi.mocked(msg.reply).mockImplementation(async payload => {
          replyOrder.push(extractReplyText(payload));
          return { id: 'reply' } as never;
        });
      }

      const p1 = service.transcribe(dm1First, false, false);
      const p2 = service.transcribe(dm1Second, false, false);
      const p3 = service.transcribe(dm2First, false, false);

      resolveDm1Second({ content: 'dm1-second' });
      resolveDm2First({ content: 'dm2-first' });
      await p3;
      expect(replyOrder).toEqual(['dm2-first']);

      resolveDm1First({ content: 'dm1-first' });
      await Promise.all([p1, p2]);
      expect(replyOrder).toEqual(['dm2-first', 'dm1-first', 'dm1-second']);
    });

    it('keeps all chunks of an earlier multi-chunk transcript ahead of a faster later clip', async () => {
      const replyOrder: string[] = [];
      let resolveFirst!: (value: { content: string }) => void;
      let resolveSecond!: (value: { content: string }) => void;

      vi.mocked(transcribe)
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveSecond = resolve;
            })
        );

      const first = createMockMessage({
        id: '6001',
        channelId: 'chan-chunks',
        createdTimestamp: 1_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/ch-1.ogg', contentType: 'audio/ogg', duration: 5 },
        ],
      });
      const second = createMockMessage({
        id: '6002',
        channelId: 'chan-chunks',
        createdTimestamp: 2_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/ch-2.ogg', contentType: 'audio/ogg', duration: 2 },
        ],
      });

      vi.mocked(first.reply).mockImplementation(async payload => {
        const text = extractReplyText(payload);
        replyOrder.push(`first:${text.length}`);
        return { id: 'reply-1' } as never;
      });
      vi.mocked(second.reply).mockImplementation(async payload => {
        replyOrder.push(extractReplyText(payload));
        return { id: 'reply-2' } as never;
      });

      const p1 = service.transcribe(first, false, false);
      const p2 = service.transcribe(second, false, false);

      resolveSecond({ content: 'second-short' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(replyOrder).toEqual([]);

      resolveFirst({ content: 'a'.repeat(2_500) });
      await Promise.all([p1, p2]);

      expect(replyOrder).toEqual(['first:2000', 'first:500', 'second-short']);
    });

    it('does not let skipped own-bot forwarded audio block a subsequent human voice transcript', async () => {
      const botAudio = createMockMessage({
        id: '7001',
        channelId: 'chan-bot-skip',
        createdTimestamp: 1_000,
        attachments: [],
        messageSnapshots: [
          {
            attachments: [
              {
                url: 'https://cdn.discord.com/voice/bot-tts.ogg',
                contentType: 'audio/ogg',
                name: 'bot-user-999-aria-mon8lv05.ogg',
                size: 50000,
                duration: 4.0,
              },
            ],
          },
        ],
      });
      const human = createMockMessage({
        id: '7002',
        channelId: 'chan-bot-skip',
        createdTimestamp: 2_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/human.ogg', contentType: 'audio/ogg', duration: 2 },
        ],
      });

      vi.mocked(transcribe).mockResolvedValue({ content: 'human transcript' });

      const rBot = await service.transcribe(botAudio, false, false);
      const rHuman = await service.transcribe(human, false, false);

      expect(rBot?.transcript).toContain('not re-transcribed');
      expect(rHuman?.transcript).toBe('human transcript');
      expect(human.reply).toHaveBeenCalledTimes(1);
      expect(botAudio.reply).not.toHaveBeenCalled();
    });

    it('returns sttEngine and sttVersion on the result without rendering them in the Discord reply', async () => {
      const message = createMockMessage({
        id: '7010',
        channelId: 'chan-stt-meta',
        createdTimestamp: 1_000,
        attachments: [
          { url: 'https://cdn.discord.com/voice/meta.ogg', contentType: 'audio/ogg', duration: 3 },
        ],
      });
      vi.mocked(transcribe).mockResolvedValueOnce({
        content: 'hello with metadata',
        provider: 'voice-engine',
        sttEngine: 'parakeet-cpp',
        sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
        footerStyle: 'compact',
      });

      const result = await service.transcribe(message, false, false);

      expect(result).toEqual({
        transcript: 'hello with metadata',
        continueToPersonalityHandler: false,
        sttEngine: 'parakeet-cpp',
        sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      });
      const replyContent = (message.reply as ReturnType<typeof vi.fn>).mock.calls[0][0]
        .content as string;
      expect(replyContent).toContain('hello with metadata');
      expect(replyContent).not.toContain('parakeet-cpp');
      expect(replyContent).not.toContain('tdt-0.6b-v3-q8_0');
    });
  });
});

// Helper function to create mock Discord message
interface MockAttachment {
  url?: string;
  contentType?: string | null;
  name?: string;
  size?: number;
  duration?: number | null;
  waveform?: string | null;
}

interface MockSnapshotAttachment {
  url: string;
  contentType: string | null;
  name: string;
  size: number;
  duration: number | null;
  waveform?: string | null;
}

interface MockMessageSnapshot {
  attachments: MockSnapshotAttachment[] | null;
}

interface MockMessageOptions {
  id?: string;
  channelId?: string;
  createdTimestamp?: number;
  attachments?: MockAttachment[];
  messageSnapshots?: MockMessageSnapshot[];
  /** Discord's IsVoiceMessage message flag, for the Vencord/Vesktop video/webm case. */
  flags?: MessageFlagsBitField;
  noTypingSupport?: boolean;
  authorId?: string;
  /** Give the mock channel a `send` method (the taking-longer notice path). */
  channelSend?: boolean;
  /**
   * Mark the message as a forward (`reference.type === Forward`) while leaving
   * `messageSnapshots` absent — the shape Discord produces when it declines to
   * populate snapshots. `isForwardedMessage` says yes on the reference alone, so
   * this reaches the snapshot walk with nothing to walk; it needs its own fixture
   * to pin that the empty walk yields false rather than throwing.
   */
  forwardReferenceWithoutSnapshots?: boolean;
}

/**
 * Discord.js hands back a `Collection`, which extends Map with helpers the shared
 * forwarded-message utilities call — `some` on attachment collections, `first` on
 * snapshot collections. A bare Map silently lacks both, so each fixture used to
 * monkey-patch only the subset its own caller happened to touch. Building one
 * shape that carries both keeps a fixture honest to the real Collection instead
 * of to one call path, which is what let a detector reach a fixture missing the
 * very method it needed.
 */
type MockCollection<V> = Map<string, V> & {
  some: (predicate: (value: V) => boolean) => boolean;
  first: () => V | undefined;
};

function createMockCollection<V>(entries: Iterable<readonly [string, V]>): MockCollection<V> {
  const collection = new Map<string, V>(entries) as MockCollection<V>;

  collection.some = function (predicate: (value: V) => boolean): boolean {
    for (const value of this.values()) {
      if (predicate(value)) {
        return true;
      }
    }
    return false;
  };

  collection.first = function (): V | undefined {
    return this.values().next().value;
  };

  return collection;
}

function createMockAttachmentsMap(
  attachmentsList: MockSnapshotAttachment[] | null
): MockCollection<MockSnapshotAttachment> {
  return createMockCollection(
    (attachmentsList ?? []).map((att, index) => [`snapshot-att-${index}`, att] as const)
  );
}

function createMockMessage(options: MockMessageOptions = {}): Message {
  const attachments = createMockCollection(
    (options.attachments || []).map(
      (att, index) =>
        [
          `attachment-${index}`,
          {
            url: att.url || `https://cdn.discord.com/file-${index}`,
            contentType:
              att.contentType === undefined ? 'application/octet-stream' : att.contentType,
            name: att.name || `file-${index}`,
            size: att.size || 1000,
            duration: att.duration === undefined ? null : att.duration,
            waveform: att.waveform,
          },
        ] as const
    )
  );

  // Create messageSnapshots if provided
  let messageSnapshots:
    MockCollection<{ attachments: MockCollection<MockSnapshotAttachment> }> | undefined;
  if (options.messageSnapshots && options.messageSnapshots.length > 0) {
    messageSnapshots = createMockCollection(
      options.messageSnapshots.map(
        (snapshot, index) =>
          [
            `snapshot-${index}`,
            { attachments: createMockAttachmentsMap(snapshot.attachments) },
          ] as const
      )
    );
  }

  const channel: any = options.noTypingSupport
    ? {}
    : {
        sendTyping: vi.fn().mockResolvedValue(undefined),
        ...(options.channelSend === true && {
          send: vi
            .fn()
            .mockImplementation(() =>
              Promise.resolve({ id: 'notice-123', delete: vi.fn().mockResolvedValue(undefined) })
            ),
        }),
      };

  // If messageSnapshots is provided, include forward reference type
  // This is required by the centralized forwardedMessageUtils detection
  const reference =
    messageSnapshots !== undefined || options.forwardReferenceWithoutSnapshots === true
      ? { type: MessageReferenceType.Forward }
      : null;

  return {
    ...(options.id !== undefined && { id: options.id }),
    ...(options.createdTimestamp !== undefined && { createdTimestamp: options.createdTimestamp }),
    attachments,
    messageSnapshots,
    reference,
    flags: options.flags,
    channel,
    channelId: options.channelId ?? 'test-channel-456',
    author: { id: options.authorId ?? 'test-user-123' },
    client: { user: { id: 'bot-user-999' } },
    reply: vi.fn().mockResolvedValue({ id: 'reply-123' }),
  } as unknown as Message;
}
