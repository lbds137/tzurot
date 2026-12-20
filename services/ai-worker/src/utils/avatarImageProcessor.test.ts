/**
 * Unit tests for avatarImageProcessor
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import sharp from 'sharp';
import { AVATAR_LIMITS } from '@tzurot/common-types/constants/media';

const { mockWarn } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: mockWarn,
    error: vi.fn(),
  }),
}));

import { optimizeAvatarBuffer } from './avatarImageProcessor.js';

describe('optimizeAvatarBuffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resizes a valid image buffer to a 256x256 PNG', async () => {
    const inputPng = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 64, g: 128, b: 192 } },
    })
      .png()
      .toBuffer();

    const output = await optimizeAvatarBuffer(inputPng);
    const metadata = await sharp(output).metadata();

    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(AVATAR_LIMITS.TARGET_DIMENSION);
    expect(metadata.height).toBe(AVATAR_LIMITS.TARGET_DIMENSION);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('returns a valid 256x256 PNG and logs a warning when output still exceeds targetMaxBytes at minimum quality', async () => {
    const inputPng = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 64, g: 128, b: 192 } },
    })
      .png()
      .toBuffer();

    const output = await optimizeAvatarBuffer(inputPng, 1);
    const metadata = await sharp(output).metadata();

    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(AVATAR_LIMITS.TARGET_DIMENSION);
    expect(metadata.height).toBe(AVATAR_LIMITS.TARGET_DIMENSION);
    expect(output.length).toBeGreaterThan(1);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ quality: AVATAR_LIMITS.MIN_QUALITY }),
      'Avatar still exceeds target size after reaching minimum quality'
    );
  });

  it('rejects non-image or malformed payloads', async () => {
    const invalidBytes = Buffer.from('not a valid image payload');

    await expect(optimizeAvatarBuffer(invalidBytes)).rejects.toThrow();
  });
});
