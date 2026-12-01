/**
 * TTS-Regenerate API Schema Tests
 *
 * Validates the request/response schemas for the /user/history/tts-regenerate
 * endpoint (Edit Response's voice reattach).
 */

import { describe, it, expect } from 'vitest';
import { TtsRegenerateRequestSchema, TtsRegenerateResponseSchema } from './tts-regenerate.js';

describe('TtsRegenerateRequestSchema', () => {
  const CHANNEL_ID = '123456789012345671';

  it('accepts a valid messageId and channelId', () => {
    const result = TtsRegenerateRequestSchema.safeParse({
      messageId: '123456789012345678',
      channelId: CHANNEL_ID,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a missing messageId', () => {
    const result = TtsRegenerateRequestSchema.safeParse({ channelId: CHANNEL_ID });
    expect(result.success).toBe(false);
  });

  it('rejects an empty messageId', () => {
    const result = TtsRegenerateRequestSchema.safeParse({ messageId: '', channelId: CHANNEL_ID });
    expect(result.success).toBe(false);
  });

  it('rejects a messageId that is not a Discord snowflake', () => {
    const result = TtsRegenerateRequestSchema.safeParse({
      messageId: 'msg-1',
      channelId: CHANNEL_ID,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a missing channelId', () => {
    const result = TtsRegenerateRequestSchema.safeParse({ messageId: '123456789012345678' });
    expect(result.success).toBe(false);
  });

  it('rejects a channelId that is not a Discord snowflake', () => {
    const result = TtsRegenerateRequestSchema.safeParse({
      messageId: '123456789012345678',
      channelId: 'general',
    });
    expect(result.success).toBe(false);
  });
});

describe('TtsRegenerateResponseSchema', () => {
  it('accepts a regenerated payload with key, contentType and slug', () => {
    const result = TtsRegenerateResponseSchema.safeParse({
      status: 'regenerated',
      key: 'tts-audio:job-1',
      contentType: 'audio/ogg',
      personalitySlug: 'my-character',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBe('regenerated');
    }
  });

  it('accepts optional provider attribution on a regenerated payload', () => {
    const result = TtsRegenerateResponseSchema.safeParse({
      status: 'regenerated',
      key: 'tts-audio:job-1',
      contentType: 'audio/mpeg',
      personalitySlug: 'my-character',
      providerUsed: 'mistral',
      usedFallback: true,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a regenerated payload without a key', () => {
    const result = TtsRegenerateResponseSchema.safeParse({
      status: 'regenerated',
      contentType: 'audio/ogg',
      personalitySlug: 'my-character',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a regenerated payload without a personalitySlug (the filename needs it)', () => {
    const result = TtsRegenerateResponseSchema.safeParse({
      status: 'regenerated',
      key: 'tts-audio:job-1',
      contentType: 'audio/ogg',
    });
    expect(result.success).toBe(false);
  });

  it('accepts the skipped variant', () => {
    const result = TtsRegenerateResponseSchema.safeParse({ status: 'skipped' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBe('skipped');
    }
  });

  it('rejects an unknown status', () => {
    const result = TtsRegenerateResponseSchema.safeParse({ status: 'failed' });
    expect(result.success).toBe(false);
  });

  it('rejects a skipped variant carrying synthesis fields', () => {
    const result = TtsRegenerateResponseSchema.safeParse({
      status: 'skipped',
      key: 'tts-audio:job-1',
    });
    expect(result.success).toBe(false);
  });
});
