/**
 * Tests for prepareVoiceAudioForStt and toArrayBuffer.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import {
  hexToArrayBuffer,
  CHROMIUM_AUDIO_WEBM_PREFIX_HEX,
} from '../../test/mocks/fixtures/webmHeaders.js';

const mockTranscodeWebmToOgg = vi.fn();
vi.mock('../voice/audioNormalizer.js', () => ({
  transcodeWebmToOgg: (...args: unknown[]) => mockTranscodeWebmToOgg(...args),
}));

import { prepareVoiceAudioForStt, toArrayBuffer } from './prepareVoiceAudio.js';

describe('prepareVoiceAudio', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('toArrayBuffer slices an independent ArrayBuffer matching the Buffer bytes', () => {
    const buf = Buffer.from([10, 20, 30, 40]);
    const ab = toArrayBuffer(buf);

    expect(ab).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(ab)).toEqual(new Uint8Array([10, 20, 30, 40]));
  });

  it('passes plain audio attachments through unchanged without invoking transcodeWebmToOgg', async () => {
    const attachment: AttachmentMetadata = {
      url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg',
      name: 'voice.ogg',
      contentType: CONTENT_TYPES.AUDIO_OGG,
      size: 16,
    };
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;

    const prepared = await prepareVoiceAudioForStt(attachment, bytes);

    expect(prepared.attachment).toEqual(attachment);
    expect(prepared.audioBuffer).toBe(bytes);
    expect(mockTranscodeWebmToOgg).not.toHaveBeenCalled();
  });

  it('transcodes relabeled WebM voice attachments to Ogg and falls back on transcode failure', async () => {
    const attachment: AttachmentMetadata = {
      url: 'https://cdn.discordapp.com/attachments/1/2/voice.webm',
      name: 'voice.webm',
      contentType: CONTENT_TYPES.VIDEO_WEBM,
      size: 128,
      isVoiceMessage: true,
    };
    const webmBytes = hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX);
    mockTranscodeWebmToOgg.mockResolvedValueOnce(Buffer.from('OggS-transcoded'));

    const transcoded = await prepareVoiceAudioForStt(attachment, webmBytes);
    expect(transcoded.attachment.contentType).toBe(CONTENT_TYPES.AUDIO_OGG);
    expect(transcoded.attachment.name).toBe('voice.ogg');
    expect(Buffer.from(transcoded.audioBuffer).toString()).toBe('OggS-transcoded');

    mockTranscodeWebmToOgg.mockRejectedValueOnce(new Error('ffmpeg failed'));
    const fallback = await prepareVoiceAudioForStt(attachment, webmBytes);
    expect(fallback.attachment.contentType).toBe(CONTENT_TYPES.AUDIO_WEBM);
    expect(fallback.audioBuffer).toBe(webmBytes);
  });
});
