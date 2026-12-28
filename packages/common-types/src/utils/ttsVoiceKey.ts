/**
 * Versioned voice keys for cloned and registered TTS voices.
 *
 * A voice copy is keyed by the personality slug AND a version derived from the
 * sample bytes, so a replaced sample gets a new key instead of reusing the copy
 * made from the old one.
 *
 * `_` separates the two: a slug cannot contain it (`validateSlug` and
 * `SLUG_PATTERN` allow only lowercase letters, digits and hyphens), so the
 * separator is unambiguous.
 */

import { TTS_VOICE_NAME_PREFIX } from '../constants/ai.js';
import { sha256Hex } from './sha256Hex.js';

/** Number of leading SHA-256 hex chars of the sample that form its version. */
export const VOICE_VERSION_LENGTH = 8;

/** Shape of a voice version: exactly `VOICE_VERSION_LENGTH` lowercase hex chars. */
const VOICE_VERSION_PATTERN = new RegExp(`^[0-9a-f]{${String(VOICE_VERSION_LENGTH)}}$`);

/** Whether `value` has the shape of a voice version. */
export function isVoiceVersion(value: string): boolean {
  return VOICE_VERSION_PATTERN.test(value);
}

/** Version of a voice sample: the first hex chars of its SHA-256. */
export function computeVoiceVersion(audio: Uint8Array): string {
  return sha256Hex(audio, { length: VOICE_VERSION_LENGTH });
}

/** Key of one version of a character's voice: `{slug}_{version}`. */
export function buildVoiceKey(slug: string, version: string): string {
  return `${slug}_${version}`;
}

/** Name of a cloned voice in a provider account: `tzurot-{slug}_{version}`. */
export function buildTtsVoiceName(slug: string, version: string): string {
  return `${TTS_VOICE_NAME_PREFIX}${buildVoiceKey(slug, version)}`;
}

/**
 * Split a provider voice name into slug and version.
 *
 * @returns null for a name without the Tzurot prefix; `version` is null for a
 *   name that carries no version (`tzurot-{slug}`)
 */
export function parseTtsVoiceName(name: string): { slug: string; version: string | null } | null {
  if (!name.startsWith(TTS_VOICE_NAME_PREFIX)) {
    return null;
  }
  const voiceKey = name.slice(TTS_VOICE_NAME_PREFIX.length);
  const separatorAt = voiceKey.length - VOICE_VERSION_LENGTH - 1;
  const tail = voiceKey.slice(separatorAt + 1);
  if (separatorAt > 0 && voiceKey[separatorAt] === '_' && VOICE_VERSION_PATTERN.test(tail)) {
    return { slug: voiceKey.slice(0, separatorAt), version: tail };
  }
  return { slug: voiceKey, version: null };
}
