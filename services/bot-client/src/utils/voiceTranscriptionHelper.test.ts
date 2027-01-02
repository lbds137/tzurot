/**
 * Tests for voiceTranscriptionHelper
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  Collection,
  MessageFlags,
  MessageFlagsBitField,
  MessageReferenceType,
  type MessageSnapshot,
} from 'discord.js';
import {
  AudioTooLargeError,
  AudioTooLongError,
  SttRateLimitError,
  SttUnavailableError,
  TimeoutError,
  UnsupportedAudioFormatError,
} from '@tzurot/common-types/utils/errors';

vi.mock('./gatewayServiceCalls.js', () => ({
  transcribe: vi.fn(),
}));

vi.mock('../redis.js', () => ({
  voiceTranscriptCache: {
    get: vi.fn(),
    store: vi.fn().mockResolvedValue(undefined),
  },
}));

import { voiceTranscriptCache } from '../redis.js';
import { buildBotAudioFilename } from './botAudioClassifier.js';
import { transcribe } from './gatewayServiceCalls.js';
import {
  classifyOwnBotVoiceAudio,
  classifyTranscriptionErrorMessage,
  extractAudioFromSnapshot,
  formatProviderAttribution,
  formatTranscriptReplyContent,
  resolveVoiceTranscriptionAttachments,
  transcribeVoiceAttachments,
  type TranscriptionAttachment,
} from './voiceTranscriptionHelper.js';

describe('voiceTranscriptionHelper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(voiceTranscriptCache.get).mockResolvedValue(null);
    vi.mocked(voiceTranscriptCache.store).mockResolvedValue(undefined);
  });

  describe('extractAudioFromSnapshot & resolveVoiceTranscriptionAttachments', () => {
    it('extracts direct audio voice attachments and sets originalUrl === url', () => {
      const attachments = new Map([
        [
          '1',
          {
            url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg',
            contentType: 'audio/ogg',
            name: 'voice-message.ogg',
            size: 4096,
            duration: 12.5,
            waveform: 'abc',
          },
        ],
      ]);

      const result = resolveVoiceTranscriptionAttachments({ attachments });

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg',
        originalUrl: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg',
        contentType: 'audio/ogg',
        name: 'voice-message.ogg',
        size: 4096,
        isVoiceMessage: true,
        duration: 12.5,
        waveform: 'abc',
      });
    });

    it('extracts Vencord video/webm voice messages when IsVoiceMessage flag is set', () => {
      const flags = new MessageFlagsBitField(MessageFlags.IsVoiceMessage);
      const attachments = new Map([
        [
          '1',
          {
            url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg',
            contentType: 'video/webm',
            name: 'voice-message.ogg',
            size: 2048,
            duration: 6.1,
          },
        ],
      ]);

      const result = resolveVoiceTranscriptionAttachments({ attachments, flags });

      expect(result).toHaveLength(1);
      expect(result[0].contentType).toBe('video/webm');
      expect(result[0].isVoiceMessage).toBe(true);
    });

    it('falls back to forwarded message snapshots when direct attachments are empty', () => {
      const snapshotAttachments = new Map([
        [
          's1',
          {
            url: 'https://cdn.discordapp.com/attachments/9/8/fwd.ogg',
            contentType: 'audio/ogg',
            name: 'fwd.ogg',
            size: 1024,
            duration: 3.0,
          },
        ],
      ]);
      const snapshots = new Collection<string, MessageSnapshot>([
        ['snap-1', { attachments: snapshotAttachments } as unknown as MessageSnapshot],
      ]);

      const result = resolveVoiceTranscriptionAttachments({
        attachments: new Map(),
        reference: { type: MessageReferenceType.Forward } as never,
        messageSnapshots: snapshots,
      });

      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('fwd.ogg');
    });

    it('returns empty array for messages without voice attachments', () => {
      expect(extractAudioFromSnapshot({ attachments: new Map() })).toEqual([]);
      expect(
        resolveVoiceTranscriptionAttachments({
          attachments: new Map([
            [
              '1',
              {
                url: 'https://cdn.discordapp.com/attachments/1/2/photo.png',
                contentType: 'image/png',
                name: 'photo.png',
                size: 1000,
              },
            ],
          ]),
        })
      ).toEqual([]);
    });
  });

  describe('classifyOwnBotVoiceAudio', () => {
    const makeAttachment = (name: string): TranscriptionAttachment => ({
      url: `https://cdn.discordapp.com/attachments/1/2/${name}`,
      originalUrl: `https://cdn.discordapp.com/attachments/1/2/${name}`,
      contentType: 'audio/ogg',
      name,
      size: 1024,
      isVoiceMessage: true,
      duration: 5,
      waveform: undefined,
    });

    it('returns personality slugs when all attachments are own-bot TTS', () => {
      const botId = '123456789012345678';
      const filename = buildBotAudioFilename({
        clientId: botId,
        personalitySlug: 'aria',
        extension: 'ogg',
      });
      const slugs = classifyOwnBotVoiceAudio([makeAttachment(filename)], botId);
      expect(slugs).toEqual(['aria']);
    });

    it('returns null for human voice messages or missing clientUserId', () => {
      const botId = '123456789012345678';
      const filename = buildBotAudioFilename({
        clientId: botId,
        personalitySlug: 'aria',
        extension: 'ogg',
      });
      expect(classifyOwnBotVoiceAudio([makeAttachment('voice-message.ogg')], botId)).toBeNull();
      expect(classifyOwnBotVoiceAudio([makeAttachment(filename)], undefined)).toBeNull();
    });
  });

  describe('classifyTranscriptionErrorMessage', () => {
    it('maps every typed transcription error to its distinct user message', () => {
      expect(classifyTranscriptionErrorMessage(new TimeoutError(1000, 'stt'))).toContain(
        'taking too long'
      );
      expect(classifyTranscriptionErrorMessage(new AudioTooLongError())).toContain(
        'too long to transcribe'
      );
      expect(classifyTranscriptionErrorMessage(new AudioTooLargeError())).toBe(
        'Sorry, that voice message file is too large to transcribe.'
      );
      expect(classifyTranscriptionErrorMessage(new UnsupportedAudioFormatError())).toContain(
        "couldn't read that audio format"
      );
      expect(classifyTranscriptionErrorMessage(new SttUnavailableError())).toContain(
        'temporarily unavailable'
      );
      expect(classifyTranscriptionErrorMessage(new SttRateLimitError())).toBe(
        "Sorry, you've hit the hourly limit for free voice transcription. Try again in a little while, or connect your own Mistral or ElevenLabs key with /settings apikey set."
      );
      expect(classifyTranscriptionErrorMessage(new Error('unknown'))).toBe(
        "Sorry, I couldn't transcribe that voice message."
      );
    });
  });

  describe('formatProviderAttribution', () => {
    it('formats clickable subtext when provider is known and footerStyle is not off', () => {
      expect(formatProviderAttribution('mistral', 'compact')).toMatch(/^-# via \[.+\]\(<.+>\)$/);
      expect(formatProviderAttribution('voice-engine', undefined)).toMatch(
        /^-# via \[.+\]\(<.+>\)$/
      );
    });

    it('returns null when provider is undefined or footerStyle is off', () => {
      expect(formatProviderAttribution(undefined, 'compact')).toBeNull();
      expect(formatProviderAttribution('mistral', 'off')).toBeNull();
    });
  });

  describe('formatTranscriptReplyContent', () => {
    it('returns inline content when transcript + attribution fit within maxLength', () => {
      expect(
        formatTranscriptReplyContent('hello', '-# via [Mistral](<https://example.com>)', 100)
      ).toEqual({
        content: 'hello\n-# via [Mistral](<https://example.com>)',
        overflow: false,
      });
      expect(formatTranscriptReplyContent('hello', null, 100)).toEqual({
        content: 'hello',
        overflow: false,
      });
    });

    it('returns overflow summary preserving attribution when combined length exceeds maxLength', () => {
      expect(
        formatTranscriptReplyContent('abcdef', '-# via [Mistral](<https://example.com>)', 10)
      ).toEqual({
        content:
          'Transcript attached (6 characters — too long to post inline).\n-# via [Mistral](<https://example.com>)',
        overflow: true,
      });
      expect(formatTranscriptReplyContent('abcdefghijk', null, 10)).toEqual({
        content: 'Transcript attached (11 characters — too long to post inline).',
        overflow: true,
      });
    });
  });

  describe('transcribeVoiceAttachments', () => {
    const attachment: TranscriptionAttachment = {
      url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg',
      originalUrl: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg',
      contentType: 'audio/ogg',
      name: 'voice.ogg',
      size: 2048,
      isVoiceMessage: true,
      duration: 8,
      waveform: undefined,
    };

    it('returns cached transcript without calling gateway when checkCacheFirst is true and cache hits', async () => {
      vi.mocked(voiceTranscriptCache.get).mockResolvedValueOnce('cached hello');

      const result = await transcribeVoiceAttachments([attachment], {
        userId: 'user-1',
        channelId: 'chan-1',
        checkCacheFirst: true,
      });

      expect(result).toEqual({
        content: 'cached hello',
        provider: undefined,
        sttEngine: undefined,
        sttVersion: undefined,
        footerStyle: undefined,
        fromCache: true,
      });
      expect(transcribe).not.toHaveBeenCalled();
      expect(voiceTranscriptCache.store).not.toHaveBeenCalled();
    });

    it('calls gateway and stores transcript in cache on cache miss', async () => {
      vi.mocked(transcribe).mockResolvedValueOnce({
        content: 'fresh hello',
        provider: 'mistral',
        sttEngine: 'mistral',
        sttVersion: 'voxtral-mini-latest',
        footerStyle: 'compact',
      });

      const result = await transcribeVoiceAttachments([attachment], {
        userId: 'user-1',
        channelId: 'chan-1',
        checkCacheFirst: true,
      });

      expect(result).toEqual({
        content: 'fresh hello',
        provider: 'mistral',
        sttEngine: 'mistral',
        sttVersion: 'voxtral-mini-latest',
        footerStyle: 'compact',
        fromCache: false,
      });
      expect(transcribe).toHaveBeenCalledWith([attachment], 'user-1', 'chan-1');
      expect(voiceTranscriptCache.store).toHaveBeenCalledWith(
        attachment.originalUrl,
        'fresh hello'
      );
    });

    it('skips cache lookup when checkCacheFirst is omitted', async () => {
      vi.mocked(transcribe).mockResolvedValueOnce({
        content: 'direct call',
        provider: 'voice-engine',
      });

      await transcribeVoiceAttachments([attachment], { userId: 'user-1' });

      expect(voiceTranscriptCache.get).not.toHaveBeenCalled();
      expect(transcribe).toHaveBeenCalledWith([attachment], 'user-1', undefined);
    });

    it('forwards enforceQuota: true to transcribe when requested', async () => {
      vi.mocked(transcribe).mockResolvedValueOnce({
        content: 'quota-enforced',
        provider: 'voice-engine',
      });

      await transcribeVoiceAttachments([attachment], {
        userId: 'user-1',
        channelId: 'chan-1',
        enforceQuota: true,
      });

      expect(transcribe).toHaveBeenCalledWith([attachment], 'user-1', 'chan-1', {
        enforceQuota: true,
      });
    });

    it('throws when gateway returns empty or whitespace-only content without writing cache', async () => {
      vi.mocked(transcribe).mockResolvedValueOnce({ content: '' });

      await expect(transcribeVoiceAttachments([attachment], { userId: 'user-1' })).rejects.toThrow(
        'No transcript returned'
      );
      expect(voiceTranscriptCache.store).not.toHaveBeenCalled();

      vi.mocked(transcribe).mockResolvedValueOnce({ content: '   \n\t  ' });

      await expect(transcribeVoiceAttachments([attachment], { userId: 'user-1' })).rejects.toThrow(
        'No transcript returned'
      );
      expect(voiceTranscriptCache.store).not.toHaveBeenCalled();
    });

    it('forwards bypassCache and targetMessageId to transcribe when requested', async () => {
      vi.mocked(transcribe).mockResolvedValueOnce({
        content: 'rerun text',
        provider: 'voice-engine',
        sttEngine: 'parakeet-cpp',
        sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      });

      const result = await transcribeVoiceAttachments([attachment], {
        userId: 'user-1',
        channelId: 'chan-1',
        checkCacheFirst: false,
        enforceQuota: true,
        bypassCache: true,
        targetMessageId: 'msg-999',
      });

      expect(voiceTranscriptCache.get).not.toHaveBeenCalled();
      expect(transcribe).toHaveBeenCalledWith([attachment], 'user-1', 'chan-1', {
        enforceQuota: true,
        bypassCache: true,
        targetMessageId: 'msg-999',
      });
      expect(result.sttEngine).toBe('parakeet-cpp');
      expect(result.sttVersion).toBe('parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0');
    });
  });
});
