/**
 * Transcribe API Input Schema Tests
 *
 * Validates schemas for transcribe endpoint request bodies.
 */

import { describe, it, expect } from 'vitest';
import { TranscribeRequestSchema } from './transcribe.js';

describe('TranscribeRequestSchema', () => {
  it('should accept valid single attachment', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
    });
    expect(result.success).toBe(true);
  });

  it('should accept attachment with optional fields', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [
        {
          url: 'https://cdn.example.com/audio.ogg',
          contentType: 'audio/ogg',
          name: 'recording.ogg',
          size: 12345,
        },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.attachments[0].name).toBe('recording.ogg');
      expect(result.data.attachments[0].size).toBe(12345);
    }
  });

  it('should accept multiple attachments', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [
        { url: 'https://cdn.example.com/a.ogg', contentType: 'audio/ogg' },
        { url: 'https://cdn.example.com/b.mp3', contentType: 'audio/mp3' },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.attachments).toHaveLength(2);
    }
  });

  it('should reject empty attachments array', () => {
    const result = TranscribeRequestSchema.safeParse({ attachments: [] });
    expect(result.success).toBe(false);
  });

  it('should reject missing attachments', () => {
    const result = TranscribeRequestSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('should reject attachment with empty url', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ url: '', contentType: 'audio/ogg' }],
    });
    expect(result.success).toBe(false);
  });

  it('should reject attachment with empty contentType', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: '' }],
    });
    expect(result.success).toBe(false);
  });

  it('should reject attachment with missing url', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ contentType: 'audio/ogg' }],
    });
    expect(result.success).toBe(false);
  });

  it('should reject non-integer size', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [
        { url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg', size: 1.5 },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('should reject negative size', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [
        { url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg', size: -1 },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('should accept optional userId', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
      userId: '123456789',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.userId).toBe('123456789');
    }
  });

  it('should accept request without userId', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.userId).toBeUndefined();
    }
  });

  it('should reject empty userId', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
      userId: '',
    });
    expect(result.success).toBe(false);
  });

  it('preserves isVoiceMessage through the parse', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [
        {
          url: 'https://cdn.example.com/voice-message.ogg',
          contentType: 'video/webm',
          isVoiceMessage: true,
        },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.attachments[0].isVoiceMessage).toBe(true);
    }
  });

  it('rejects a non-boolean isVoiceMessage', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [
        {
          url: 'https://cdn.example.com/voice-message.ogg',
          contentType: 'video/webm',
          isVoiceMessage: 'true',
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('preserves enforceQuota when true and leaves it undefined when omitted', () => {
    const withQuota = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
      enforceQuota: true,
    });
    expect(withQuota.success).toBe(true);
    if (withQuota.success) {
      expect(withQuota.data.enforceQuota).toBe(true);
    }

    const withoutQuota = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
    });
    expect(withoutQuota.success).toBe(true);
    if (withoutQuota.success) {
      expect(withoutQuota.data.enforceQuota).toBeUndefined();
    }
  });

  it('rejects a non-boolean enforceQuota', () => {
    const result = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
      enforceQuota: 'true',
    });
    expect(result.success).toBe(false);
  });

  it('preserves bypassCache and targetMessageId when valid and rejects invalid shapes', () => {
    const valid = TranscribeRequestSchema.safeParse({
      attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
      bypassCache: true,
      targetMessageId: '123456789012345678',
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.bypassCache).toBe(true);
      expect(valid.data.targetMessageId).toBe('123456789012345678');
    }

    expect(
      TranscribeRequestSchema.safeParse({
        attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
        bypassCache: 'true',
      }).success
    ).toBe(false);
    expect(
      TranscribeRequestSchema.safeParse({
        attachments: [{ url: 'https://cdn.example.com/audio.ogg', contentType: 'audio/ogg' }],
        targetMessageId: '',
      }).success
    ).toBe(false);
  });
});
