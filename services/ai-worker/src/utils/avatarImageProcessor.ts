/**
 * Avatar Image Processor
 *
 * Resizes and encodes avatar buffers as square PNGs within the configured
 * target byte size using shared AVATAR_LIMITS parameters.
 */

import sharp from 'sharp';
import { AVATAR_LIMITS } from '@tzurot/common-types/constants/media';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('avatar-image-processor');

/**
 * Resize an avatar buffer to AVATAR_LIMITS.TARGET_DIMENSION square and encode
 * it as a PNG, stepping down PNG quality from AVATAR_LIMITS.INITIAL_QUALITY to
 * AVATAR_LIMITS.MIN_QUALITY in decrements of AVATAR_LIMITS.QUALITY_STEP until
 * the encoded buffer is at or below `targetMaxBytes`.
 *
 * Non-image or malformed inputs reject with the underlying sharp error.
 */
export async function optimizeAvatarBuffer(
  inputBuffer: Buffer,
  targetMaxBytes = AVATAR_LIMITS.TARGET_SIZE_KB * 1024
): Promise<Buffer> {
  let processed = Buffer.alloc(0);
  let finalQuality: number = AVATAR_LIMITS.INITIAL_QUALITY;

  for (
    let quality: number = AVATAR_LIMITS.INITIAL_QUALITY;
    quality >= AVATAR_LIMITS.MIN_QUALITY;
    quality -= AVATAR_LIMITS.QUALITY_STEP
  ) {
    finalQuality = quality;
    processed = await sharp(inputBuffer)
      .resize(AVATAR_LIMITS.TARGET_DIMENSION, AVATAR_LIMITS.TARGET_DIMENSION, {
        fit: 'cover',
        position: 'center',
      })
      .png({ quality })
      .toBuffer();

    if (processed.length <= targetMaxBytes) {
      return processed;
    }
  }

  logger.warn(
    {
      processedSizeKB: Number((processed.length / 1024).toFixed(2)),
      targetSizeKB: Number((targetMaxBytes / 1024).toFixed(2)),
      quality: finalQuality,
    },
    'Avatar still exceeds target size after reaching minimum quality'
  );

  return processed;
}
