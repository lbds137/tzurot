import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  VOICE_VERSION_LENGTH,
  computeVoiceVersion,
  buildVoiceKey,
  buildTtsVoiceName,
  parseTtsVoiceName,
} from './ttsVoiceKey.js';

describe('computeVoiceVersion', () => {
  it('is the leading hex chars of the SHA-256 of the bytes', () => {
    const audio = new Uint8Array([1, 2, 3]);

    expect(computeVoiceVersion(audio)).toBe(
      createHash('sha256').update(audio).digest('hex').slice(0, VOICE_VERSION_LENGTH)
    );
    expect(computeVoiceVersion(audio)).toHaveLength(8);
  });

  it('differs for different bytes', () => {
    expect(computeVoiceVersion(new Uint8Array([1]))).not.toBe(
      computeVoiceVersion(new Uint8Array([2]))
    );
  });
});

describe('parseTtsVoiceName', () => {
  it('round-trips a built name', () => {
    expect(buildVoiceKey('foo-bar', '0123abcd')).toBe('foo-bar_0123abcd');
    expect(buildTtsVoiceName('foo-bar', '0123abcd')).toBe('tzurot-foo-bar_0123abcd');
    expect(parseTtsVoiceName(buildTtsVoiceName('foo-bar', '0123abcd'))).toEqual({
      slug: 'foo-bar',
      version: '0123abcd',
    });
  });

  it('reads a name without a version', () => {
    expect(parseTtsVoiceName('tzurot-foo-bar')).toEqual({ slug: 'foo-bar', version: null });
  });

  it('returns null for a name without the prefix', () => {
    expect(parseTtsVoiceName('Rachel')).toBeNull();
    expect(parseTtsVoiceName('foo_0123abcd')).toBeNull();
  });

  it.each(['foo_0123abc', 'foo_0123abcde', 'foo_0123ABCD'])(
    'does not read a version from the tail of %s',
    voiceKey => {
      expect(parseTtsVoiceName(`tzurot-${voiceKey}`)).toEqual({ slug: voiceKey, version: null });
    }
  );
});
