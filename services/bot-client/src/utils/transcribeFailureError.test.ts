/**
 * Tests for buildTranscribeFailureError
 */

import { describe, it, expect } from 'vitest';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import {
  AudioTooLargeError,
  AudioTooLongError,
  SttRateLimitError,
  SttUnavailableError,
  TimeoutError,
  UnsupportedAudioFormatError,
} from '@tzurot/common-types/utils/errors';
import { buildTranscribeFailureError } from './transcribeFailureError.js';

describe('buildTranscribeFailureError', () => {
  it('maps timeout to TimeoutError using VOICE_ENGINE_API budget', () => {
    const err = buildTranscribeFailureError('timeout');
    expect(err).toBeInstanceOf(TimeoutError);
    expect((err as TimeoutError).timeoutMs).toBe(TIMEOUTS.VOICE_ENGINE_API);
  });

  it.each([
    { reason: 'too_long' as const, ErrorClass: AudioTooLongError },
    { reason: 'too_large' as const, ErrorClass: AudioTooLargeError },
    { reason: 'unsupported_format' as const, ErrorClass: UnsupportedAudioFormatError },
    { reason: 'unavailable' as const, ErrorClass: SttUnavailableError },
    { reason: 'rate_limited' as const, ErrorClass: SttRateLimitError },
  ])('maps $reason to $ErrorClass.name preserving detail', ({ reason, ErrorClass }) => {
    const err = buildTranscribeFailureError(reason, 'custom detail');
    expect(err).toBeInstanceOf(ErrorClass);
    expect(err?.message).toBe('custom detail');
  });

  it('returns null for other or undefined failureReason', () => {
    expect(buildTranscribeFailureError('other', 'boom')).toBeNull();
    expect(buildTranscribeFailureError(undefined, 'boom')).toBeNull();
  });
});
