/**
 * ttsAttachment unit tests.
 *
 * Pins the shared audio→attachment conversion: the 8 MiB over-size
 * substitution (notice text file, exact wording — the user-visible contract),
 * the content-type→extension map, and the filename shape the receive-side
 * STT classifier keys on.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { buildTtsAttachmentFile } from './ttsAttachment.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return { ...actual, createLogger: () => mockLogger };
});

vi.mock('../utils/botAudioClassifier.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/botAudioClassifier.js')>(
    '../utils/botAudioClassifier.js'
  );
  return { ...actual };
});

describe('buildTtsAttachmentFile', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  });

  it('maps audio/ogg to the ogg extension', () => {
    const files = buildTtsAttachmentFile({
      audioBuffer: Buffer.from('ogg-data'),
      contentType: 'audio/ogg',
      personalitySlug: 'my-char',
      clientId: 'client-1',
    });
    expect(files).toHaveLength(1);
    expect(files[0].name).toMatch(/^client-1-my-char-[0-9a-z]+\.ogg$/);
    expect(files[0].attachment).toEqual(Buffer.from('ogg-data'));
  });

  it('maps audio/mpeg to the mp3 extension', () => {
    const files = buildTtsAttachmentFile({
      audioBuffer: Buffer.from('mp3-data'),
      contentType: 'audio/mpeg',
      personalitySlug: 'my-char',
      clientId: 'client-1',
    });
    expect(files[0].name.endsWith('.mp3')).toBe(true);
  });

  it('falls back to wav for unknown content types', () => {
    const files = buildTtsAttachmentFile({
      audioBuffer: Buffer.from('wav-data'),
      contentType: 'audio/x-mystery',
      personalitySlug: 'my-char',
      clientId: 'client-1',
    });
    expect(files[0].name.endsWith('.wav')).toBe(true);
  });

  it('falls back to voice.{ext} when the client id is unavailable', () => {
    const files = buildTtsAttachmentFile({
      audioBuffer: Buffer.from('ogg-data'),
      contentType: 'audio/ogg',
      personalitySlug: 'my-char',
      clientId: undefined,
    });
    expect(files[0].name).toBe('voice.ogg');
  });

  it('substitutes a notice attachment when the audio exceeds 8 MiB', () => {
    const oversized = Buffer.alloc(DISCORD_LIMITS.FILE_UPLOAD_MAX_BYTES + 1, 0x61);
    const files = buildTtsAttachmentFile({
      audioBuffer: oversized,
      contentType: 'audio/ogg',
      personalitySlug: 'my-char',
      clientId: 'client-1',
    });

    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('voice_omitted_too_long.txt');
    expect(files[0].attachment.toString('utf-8')).toContain('too long to attach');
    expect(files[0].attachment.toString('utf-8')).toContain('The text response was delivered');
  });

  it('includes the ttsAudioKey in the over-size warning', () => {
    buildTtsAttachmentFile({
      audioBuffer: Buffer.alloc(DISCORD_LIMITS.FILE_UPLOAD_MAX_BYTES + 1),
      contentType: 'audio/ogg',
      personalitySlug: 'my-char',
      clientId: 'client-1',
      ttsAudioKey: 'tts:key-1',
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ ttsAudioKey: 'tts:key-1' }),
      expect.stringContaining('exceeds Discord file size limit')
    );
  });

  it('keeps audio exactly at the 8 MiB limit', () => {
    const atLimit = Buffer.alloc(DISCORD_LIMITS.FILE_UPLOAD_MAX_BYTES);
    const files = buildTtsAttachmentFile({
      audioBuffer: atLimit,
      contentType: 'audio/ogg',
      personalitySlug: 'my-char',
      clientId: 'client-1',
    });
    expect(files[0].name.endsWith('.ogg')).toBe(true);
  });
});
