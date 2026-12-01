/**
 * TTS audio → Discord attachment conversion, shared by every reattach path.
 *
 * Extracted from DiscordResponseSender (which still consumes it for the
 * generation flow) so the Edit Response TTS-regeneration reattach sizes,
 * names and formats its file through the SAME mechanism — the receive-side
 * STT classifier keys on the filename shape, so a regenerated clip must look
 * exactly like a generated one.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { buildBotAudioFilename } from '../utils/botAudioClassifier.js';

const logger = createLogger('ttsAttachment');

export interface TtsAttachmentInput {
  audioBuffer: Buffer;
  /** HTTP content type of the stored audio (e.g. 'audio/ogg'). */
  contentType: string | undefined;
  personalitySlug: string;
  clientId: string | undefined;
  /** Redis key of the stored audio; carried into the over-size warning for log correlation. */
  ttsAudioKey?: string;
}

/**
 * Convert a TTS audio buffer into the Discord attachment payload.
 *
 * When the audio exceeds Discord's 8 MiB attachment limit, returns a tiny text
 * attachment in its place so the user has a visible signal that voice was
 * attempted but couldn't be delivered — rather than a silent drop where the
 * text arrives without audio and the user assumes the bot is broken.
 *
 * The audio attachment filename encodes the bot's clientId and personality
 * slug (`{clientId}-{slug}-{timestamp}.{ext}`) so the receive-side STT path
 * can recognize forwards of our own TTS output and skip transcription —
 * Discord's `MessageSnapshot` strips author metadata from forwards, but
 * preserves attachment names. See `botAudioClassifier.ts` for full rationale.
 */
export function buildTtsAttachmentFile({
  audioBuffer,
  contentType,
  personalitySlug,
  clientId,
  ttsAudioKey,
}: TtsAttachmentInput): { attachment: Buffer; name: string }[] {
  // Discord non-Nitro servers have an 8 MiB file upload limit. In the common case
  // this never fires post-transcode (Opus at 64 kbps = ~17 min of speech under 8 MiB).
  // The fallback attachment is for residual cases: transcoding disabled / failed,
  // or text long enough to exceed the limit even compressed.
  if (audioBuffer.length > DISCORD_LIMITS.FILE_UPLOAD_MAX_BYTES) {
    const audioMb = (audioBuffer.length / (1024 * 1024)).toFixed(2);
    logger.warn(
      {
        ttsAudioKey,
        audioSize: audioBuffer.length,
        audioMb,
        limit: DISCORD_LIMITS.FILE_UPLOAD_MAX_BYTES,
        contentType,
      },
      'TTS audio exceeds Discord file size limit, attaching over-size notice instead'
    );
    const notice = Buffer.from(
      `Voice response was too long to attach (${audioMb} MB, Discord limit 8 MB).\n` +
        `The text response was delivered successfully.`,
      'utf-8'
    );
    return [{ attachment: notice, name: 'voice_omitted_too_long.txt' }];
  }
  // Determine file extension from content type. Voice-engine now returns Opus-in-Ogg
  // (audio/ogg) by default; ElevenLabs returns MP3; both are compressed and typically
  // fit well under 8 MiB. WAV fallback remains for the multi-chunk synthesis path.
  const extension =
    contentType === 'audio/mpeg' ? 'mp3' : contentType === 'audio/ogg' ? 'ogg' : 'wav';
  // When the client identity isn't available (shouldn't happen post-login,
  // but typed as optional on discord.js), fall back to the legacy `voice.{ext}`
  // shape. The receive-side classifier won't recognize it, so a forward of
  // such a message would re-transcribe — strictly safer than blocking the
  // upload.
  const name =
    clientId !== undefined
      ? buildBotAudioFilename({ clientId, personalitySlug, extension })
      : `voice.${extension}`;
  return [{ attachment: audioBuffer, name }];
}
