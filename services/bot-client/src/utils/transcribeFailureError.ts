/**
 * Reconstruct typed transcription errors from wire-level `SttFailureReason`
 * codes carried across the BullMQ/Redis job boundary.
 */

import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { type SttFailureReason } from '@tzurot/common-types/types/jobs';
import {
  AudioTooLargeError,
  AudioTooLongError,
  SttRateLimitError,
  SttUnavailableError,
  TimeoutError,
  UnsupportedAudioFormatError,
} from '@tzurot/common-types/utils/errors';

const TRANSCRIBE_FAILURE_ERRORS: Partial<Record<SttFailureReason, (detail?: string) => Error>> = {
  // VOICE_ENGINE_API is the timeout that actually fires upstream (the ai-worker's
  // per-call STT budget); STT_GATEWAY is the bot's own wall.
  timeout: () => new TimeoutError(TIMEOUTS.VOICE_ENGINE_API, 'voice transcription'),
  too_long: detail => new AudioTooLongError(detail),
  too_large: detail => new AudioTooLargeError(detail),
  unsupported_format: detail => new UnsupportedAudioFormatError(detail),
  unavailable: detail => new SttUnavailableError(detail),
  rate_limited: detail => new SttRateLimitError(detail),
};

/**
 * Map a structured `failureReason` from a completed-but-failed transcribe job
 * to its typed error instance, or `null` for `'other'` / unset reasons.
 */
export function buildTranscribeFailureError(
  failureReason: SttFailureReason | undefined,
  detail?: string
): Error | null {
  if (failureReason === undefined) {
    return null;
  }
  const builder = TRANSCRIBE_FAILURE_ERRORS[failureReason];
  return builder !== undefined ? builder(detail) : null;
}
