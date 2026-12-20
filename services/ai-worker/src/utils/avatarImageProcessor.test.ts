/**
 * Unit tests for avatarImageProcessor
 */

import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { optimizeAvatarBuffer } from './avatarImageProcessor.js';

describe('optimizeAvatarBuffer', () => {
  it('resizes a valid image buffer to a 256x256 PNG', async () => {
    const inputPng = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 64, g: 128, b: 192 } },
    })
      .png()
      .toBuffer();

    const output = await optimizeAvatarBuffer(inputPng);
    const metadata = await sharp(output).metadata();

    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(256);
    expect(metadata.height).toBe(256);
  });

  it('rejects non-image or malformed payloads', async () => {
    const invalidBytes = Buffer.from('not a valid image payload');

    await expect(optimizeAvatarBuffer(invalidBytes)).rejects.toThrow();
  });
});
