/**
 * Superseded voice copies in a BYOK provider account.
 *
 * Shared by the ElevenLabs and Mistral clone paths so both delete by the same
 * rule before they clone.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import { parseTtsVoiceName } from '@tzurot/common-types/utils/ttsVoiceKey';

const logger = createLogger('supersededVoices');

export interface DeleteSupersededVoicesOptions<T extends { name: string }> {
  /** The account's voices, as already listed by the caller. */
  voices: T[];
  slug: string;
  /** Name of the voice about to be cloned; never deleted. */
  currentName: string;
  deleteVoice: (voice: T) => Promise<void>;
}

/**
 * Delete the account's other voices for this slug: other versions, and names
 * without a version. A slug matches only by equality after parsing, so `foo`
 * does not touch `foo-bar`.
 *
 * Best effort: a 404 counts as deleted; any other failure is logged and the
 * voice is kept in the result.
 *
 * @returns the voices still in the account
 */
export async function deleteSupersededVoices<T extends { name: string }>(
  options: DeleteSupersededVoicesOptions<T>
): Promise<T[]> {
  const { voices, slug, currentName, deleteVoice } = options;
  const remaining: T[] = [];

  for (const voice of voices) {
    if (voice.name === currentName || parseTtsVoiceName(voice.name)?.slug !== slug) {
      remaining.push(voice);
      continue;
    }
    try {
      await deleteVoice(voice);
      logger.info({ slug, voiceName: voice.name }, 'Deleted superseded voice');
    } catch (error) {
      if (!isNotFound(error)) {
        logger.warn(
          { err: error, slug, voiceName: voice.name },
          'Failed to delete superseded voice, cloning anyway'
        );
        remaining.push(voice);
      }
    }
  }

  return remaining;
}

/** Both providers' API errors carry the HTTP status on `status`. */
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 404;
}
