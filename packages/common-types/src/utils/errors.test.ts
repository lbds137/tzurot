import { describe, it, expect } from 'vitest';
import {
  TimeoutError,
  isTimeoutError,
  AudioTooLongError,
  isTooLongError,
  AudioTooLargeError,
  isTooLargeError,
  UnsupportedAudioFormatError,
  isUnsupportedFormatError,
  SttUnavailableError,
  isSttUnavailableError,
  SttRateLimitError,
  isSttRateLimitError,
  normalizeErrorForLogging,
} from './errors.js';

describe('TimeoutError', () => {
  it('constructs with timeoutMs, operationName, and formatted message', () => {
    const err = new TimeoutError(5000, 'fetch user');
    expect(err.name).toBe('TimeoutError');
    expect(err.timeoutMs).toBe(5000);
    expect(err.operationName).toBe('fetch user');
    expect(err.message).toBe('fetch user timed out after 5000ms');
  });

  it('preserves cause when provided', () => {
    const cause = new Error('abort');
    const err = new TimeoutError(1000, 'op', cause);
    expect(err.cause).toBe(cause);
  });
});

describe('isTimeoutError', () => {
  it('returns true for our TimeoutError class', () => {
    expect(isTimeoutError(new TimeoutError(1, 'op'))).toBe(true);
  });

  it('returns true for native Error with name "TimeoutError" (AbortSignal.timeout pattern)', () => {
    const err = new Error('timeout');
    err.name = 'TimeoutError';
    expect(isTimeoutError(err)).toBe(true);
  });

  it('returns false for generic Error', () => {
    expect(isTimeoutError(new Error('boom'))).toBe(false);
  });

  it('returns false for non-Error values', () => {
    expect(isTimeoutError(null)).toBe(false);
    expect(isTimeoutError('TimeoutError')).toBe(false);
    expect(isTimeoutError({ name: 'TimeoutError' })).toBe(false);
  });
});

describe('AudioTooLongError', () => {
  it('uses the provided detail as the message', () => {
    const err = new AudioTooLongError('Audio too long (800s). Maximum is 720s.');
    expect(err.name).toBe('AudioTooLongError');
    expect(err.message).toBe('Audio too long (800s). Maximum is 720s.');
  });

  it('falls back to a default message when no detail is given', () => {
    const err = new AudioTooLongError();
    expect(err.name).toBe('AudioTooLongError');
    expect(err.message).toBe('Audio exceeds the maximum supported duration');
  });
});

describe('isTooLongError', () => {
  it('returns true for our AudioTooLongError class', () => {
    expect(isTooLongError(new AudioTooLongError())).toBe(true);
  });

  it('returns true for a native Error tagged with name "AudioTooLongError"', () => {
    const err = new Error('too long');
    err.name = 'AudioTooLongError';
    expect(isTooLongError(err)).toBe(true);
  });

  it('returns false for a TimeoutError and generic/non-Error values', () => {
    expect(isTooLongError(new TimeoutError(1, 'op'))).toBe(false);
    expect(isTooLongError(new Error('boom'))).toBe(false);
    expect(isTooLongError(null)).toBe(false);
    expect(isTooLongError({ name: 'AudioTooLongError' })).toBe(false);
  });

  it('returns false for an UnsupportedAudioFormatError', () => {
    expect(isTooLongError(new UnsupportedAudioFormatError())).toBe(false);
  });
});

describe('AudioTooLargeError', () => {
  it('uses the provided detail as the message', () => {
    const err = new AudioTooLargeError('Attachment exceeds 25 MiB cap');
    expect(err.name).toBe('AudioTooLargeError');
    expect(err.message).toBe('Attachment exceeds 25 MiB cap');
  });

  it('falls back to a default message when no detail is given', () => {
    const err = new AudioTooLargeError();
    expect(err.name).toBe('AudioTooLargeError');
    expect(err.message).toBe('Audio file exceeds the maximum supported size');
  });
});

describe('isTooLargeError', () => {
  it('returns true for our AudioTooLargeError class', () => {
    expect(isTooLargeError(new AudioTooLargeError())).toBe(true);
  });

  it('returns true for a native Error tagged with name "AudioTooLargeError"', () => {
    const err = new Error('too large');
    err.name = 'AudioTooLargeError';
    expect(isTooLargeError(err)).toBe(true);
  });

  it('returns false for sibling typed errors and generic/non-Error values', () => {
    expect(isTooLargeError(new AudioTooLongError())).toBe(false);
    expect(isTooLargeError(new TimeoutError(1, 'op'))).toBe(false);
    expect(isTooLargeError(new Error('boom'))).toBe(false);
    expect(isTooLargeError(null)).toBe(false);
    expect(isTooLargeError({ name: 'AudioTooLargeError' })).toBe(false);
  });
});

describe('UnsupportedAudioFormatError', () => {
  it('uses the provided detail as the message', () => {
    const err = new UnsupportedAudioFormatError('Audio format not recognised');
    expect(err.name).toBe('UnsupportedAudioFormatError');
    expect(err.message).toBe('Audio format not recognised');
  });

  it('falls back to a default message when no detail is given', () => {
    const err = new UnsupportedAudioFormatError();
    expect(err.name).toBe('UnsupportedAudioFormatError');
    expect(err.message).toBe('Audio format not recognised');
  });
});

describe('isUnsupportedFormatError', () => {
  it('returns true for our UnsupportedAudioFormatError class', () => {
    expect(isUnsupportedFormatError(new UnsupportedAudioFormatError())).toBe(true);
  });

  it('returns true for a native Error tagged with name "UnsupportedAudioFormatError"', () => {
    const err = new Error('unsupported format');
    err.name = 'UnsupportedAudioFormatError';
    expect(isUnsupportedFormatError(err)).toBe(true);
  });

  it('returns false for an AudioTooLongError and generic/non-Error values', () => {
    expect(isUnsupportedFormatError(new AudioTooLongError())).toBe(false);
    expect(isUnsupportedFormatError(new Error('boom'))).toBe(false);
    expect(isUnsupportedFormatError(null)).toBe(false);
    expect(isUnsupportedFormatError({ name: 'UnsupportedAudioFormatError' })).toBe(false);
  });
});

describe('SttUnavailableError', () => {
  it('uses the provided detail as the message', () => {
    const err = new SttUnavailableError('voice-engine and BYOK cascade both failed');
    expect(err.name).toBe('SttUnavailableError');
    expect(err.message).toBe('voice-engine and BYOK cascade both failed');
  });

  it('falls back to a default message when no detail is given', () => {
    const err = new SttUnavailableError();
    expect(err.name).toBe('SttUnavailableError');
    expect(err.message).toBe('Speech-to-text service unavailable after retries');
  });
});

describe('isSttUnavailableError', () => {
  it('returns true for our SttUnavailableError class', () => {
    expect(isSttUnavailableError(new SttUnavailableError())).toBe(true);
  });

  it('returns true for a native Error tagged with name "SttUnavailableError"', () => {
    const err = new Error('unavailable');
    err.name = 'SttUnavailableError';
    expect(isSttUnavailableError(err)).toBe(true);
  });

  it('returns false for sibling typed errors and generic/non-Error values', () => {
    expect(isSttUnavailableError(new TimeoutError(1, 'op'))).toBe(false);
    expect(isSttUnavailableError(new AudioTooLongError())).toBe(false);
    expect(isSttUnavailableError(new UnsupportedAudioFormatError())).toBe(false);
    expect(isSttUnavailableError(new Error('boom'))).toBe(false);
    expect(isSttUnavailableError(null)).toBe(false);
    expect(isSttUnavailableError({ name: 'SttUnavailableError' })).toBe(false);
  });
});

describe('SttRateLimitError', () => {
  it('uses the provided detail as the message', () => {
    const err = new SttRateLimitError('Hourly voice-engine STT cap exceeded');
    expect(err.name).toBe('SttRateLimitError');
    expect(err.message).toBe('Hourly voice-engine STT cap exceeded');
  });

  it('falls back to a default message when no detail is given', () => {
    const err = new SttRateLimitError();
    expect(err.name).toBe('SttRateLimitError');
    expect(err.message).toBe('Hourly limit reached for free voice transcription');
  });
});

describe('isSttRateLimitError', () => {
  it('returns true for our SttRateLimitError class', () => {
    expect(isSttRateLimitError(new SttRateLimitError())).toBe(true);
  });

  it('returns true for a native Error tagged with name "SttRateLimitError"', () => {
    const err = new Error('rate limited');
    err.name = 'SttRateLimitError';
    expect(isSttRateLimitError(err)).toBe(true);
  });

  it('returns false for sibling typed errors and generic/non-Error values', () => {
    expect(isSttRateLimitError(new SttUnavailableError())).toBe(false);
    expect(isSttRateLimitError(new AudioTooLargeError())).toBe(false);
    expect(isSttRateLimitError(new TimeoutError(1, 'op'))).toBe(false);
    expect(isSttRateLimitError(new Error('boom'))).toBe(false);
    expect(isSttRateLimitError(null)).toBe(false);
    expect(isSttRateLimitError({ name: 'SttRateLimitError' })).toBe(false);
  });
});

describe('normalizeErrorForLogging', () => {
  it('passes Error instances through unchanged', () => {
    const err = new Error('real error');
    expect(normalizeErrorForLogging(err, 'op')).toBe(err);
  });

  it('wraps non-Error objects with JSON-stringified detail', () => {
    const normalized = normalizeErrorForLogging({ foo: 'bar' }, 'LangChain call');
    expect(normalized).toBeInstanceOf(Error);
    expect(normalized.name).toBe('NormalizedError');
    expect(normalized.message).toContain('[LangChain call]');
    expect(normalized.message).toContain('"foo":"bar"');
  });

  it('truncates very long JSON detail to 500 chars + ellipsis', () => {
    const huge = { blob: 'x'.repeat(2000) };
    const normalized = normalizeErrorForLogging(huge, 'op');
    // 500 chars + '...' + '[op] Non-Error object thrown: ' prefix
    expect(normalized.message.endsWith('...')).toBe(true);
  });

  it('falls back to String(error) when JSON.stringify throws (circular ref)', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const normalized = normalizeErrorForLogging(circular, 'op');
    expect(normalized).toBeInstanceOf(Error);
    expect(normalized.name).toBe('NormalizedError');
    // String(circular) is '[object Object]'
    expect(normalized.message).toContain('[object Object]');
  });
});
