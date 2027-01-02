/**
 * Audio container sniffing and WebM-to-Ogg normalization before STT dispatch.
 *
 * Extracted from `AudioProcessor.ts` so container preparation stays isolated
 * from provider dispatch and retry orchestration.
 */

import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { transcodeWebmToOgg } from '../voice/audioNormalizer.js';
import { resolveVoiceAudioLabel, withAudioExtension } from './voiceContainerSniff.js';

const logger = createLogger('AudioProcessor');

/** Convert a Buffer to a standalone ArrayBuffer (never a view into Node's pooled allocator). */
export function toArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength
  ) as ArrayBuffer;
}

/**
 * Sniff and prepare the effective attachment + bytes for STT.
 *
 * A Vencord/Vesktop voice message declares `video/webm`, as does a plain
 * audio-only WebM upload; `resolveVoiceAudioLabel` sniffs the downloaded bytes
 * and relabels it. When the sniff recognizes EBML/WebM specifically, the bytes
 * are ALSO transcoded to Ogg so voice-engine's librosa decoder can read them.
 * A transcode failure falls back to the relabeled WebM bytes so BYOK providers
 * still get a chance at it.
 */
export async function prepareVoiceAudioForStt(
  attachment: AttachmentMetadata,
  audioBuffer: ArrayBuffer
): Promise<{ attachment: AttachmentMetadata; audioBuffer: ArrayBuffer }> {
  const label = resolveVoiceAudioLabel(attachment, new Uint8Array(audioBuffer));
  if (label.outcome === 'relabeled') {
    logger.info(
      { declaredContentType: attachment.contentType, contentType: label.contentType },
      'Relabeled voice attachment from its container bytes'
    );
  } else if (label.outcome === 'unrecognized') {
    logger.info(
      { declaredContentType: attachment.contentType, byteLength: audioBuffer.byteLength },
      'Voice attachment container not recognized; keeping declared content type'
    );
  }

  const relabeled: AttachmentMetadata = {
    ...attachment,
    contentType: label.contentType,
    name: label.name,
  };

  if (label.outcome !== 'relabeled' || label.contentType !== CONTENT_TYPES.AUDIO_WEBM) {
    return { attachment: relabeled, audioBuffer };
  }

  try {
    const transcoded = await transcodeWebmToOgg(Buffer.from(audioBuffer));
    logger.info(
      {
        declaredContentType: attachment.contentType,
        inputBytes: audioBuffer.byteLength,
        outputBytes: transcoded.length,
      },
      'Transcoded WebM voice attachment to Ogg for STT'
    );
    return {
      attachment: {
        ...attachment,
        contentType: CONTENT_TYPES.AUDIO_OGG,
        name: withAudioExtension(attachment.name, '.ogg'),
      },
      audioBuffer: toArrayBuffer(transcoded),
    };
  } catch (error) {
    logger.warn(
      { err: error, declaredContentType: attachment.contentType },
      'WebM-to-Ogg transcode failed; sending the relabeled WebM to STT'
    );
    return { attachment: relabeled, audioBuffer };
  }
}
