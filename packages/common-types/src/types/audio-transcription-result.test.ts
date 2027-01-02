/**
 * Tests for audioTranscriptionResultSchema.
 */

import { describe, it, expect } from 'vitest';
import {
  audioTranscriptionResultSchema,
  type AudioTranscriptionResult,
} from './audio-transcription-result.js';

describe('audioTranscriptionResultSchema', () => {
  it('validates a successful result carrying provider, sttEngine, and sttVersion', () => {
    const payload: AudioTranscriptionResult = {
      requestId: 'req-1',
      success: true,
      content: 'hello world',
      provider: 'voice-engine',
      sttEngine: 'parakeet-cpp',
      sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
    };

    const parsed = audioTranscriptionResultSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(payload);
    }
  });

  it('rejects empty sttEngine, empty sttVersion, or unknown provider', () => {
    expect(
      audioTranscriptionResultSchema.safeParse({
        requestId: 'req-2',
        success: true,
        sttEngine: '',
      }).success
    ).toBe(false);
    expect(
      audioTranscriptionResultSchema.safeParse({
        requestId: 'req-3',
        success: true,
        sttVersion: '',
      }).success
    ).toBe(false);
    expect(
      audioTranscriptionResultSchema.safeParse({
        requestId: 'req-4',
        success: true,
        provider: 'unknown-provider',
      }).success
    ).toBe(false);
  });
});
