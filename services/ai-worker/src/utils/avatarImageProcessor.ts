/**
 * Avatar Image Processor
 *
 * Resizes and encodes avatar buffers as 256x256 PNGs within the configured
 * target byte size.
 */

import sharp from 'sharp';
import { AVATAR_LIMITS } from '@tzurot/common-types/constants/media';

const AVATAR_DIMENSION = 256;
const TARGET_MAX_BYTES = AVATAR_LIMITS.TARGET_SIZE_KB * 1024;
const QUALITY_STEPS = [90, 80, 70, 60, 50] as const;

/**
 * Resize an avatar buffer to 256x256 and encode it as a PNG, stepping down
 * PNG quality from 90 to 50 in increments of 10 until the encoded buffer is
 * at or below AVATAR_LIMITS.TARGET_SIZE_KB.
 *
 * Non-image or malformed inputs reject with the underlying sharp error.
 */
export async function optimizeAvatarBuffer(inputBuffer: Buffer): Promise<Buffer> {
  let processed = Buffer.alloc(0);

  for (const quality of QUALITY_STEPS) {
    processed = await sharp(inputBuffer)
      .resize(AVATAR_DIMENSION, AVATAR_DIMENSION, { fit: 'cover', position: 'center' })
      .png({ quality })
      .toBuffer();

    if (processed.length <= TARGET_MAX_BYTES) {
      return processed;
    }
  }

  return processed;
}
