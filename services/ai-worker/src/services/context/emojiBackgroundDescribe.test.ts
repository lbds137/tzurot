/**
 * Tests for the emoji background describe trigger: the fire-and-forget batch
 * that mints cold-start captions through the fallback-chain describe entry.
 * The extractor/renderer live in `emojiAssetLegend.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  describeEmojiRefsInBackground,
  EMOJI_DESCRIBE_BATCH_CAP,
  type EmojiDescribeDeps,
} from './emojiBackgroundDescribe.js';

const STATIC_ID = '123456789012345678';
const ANIMATED_ID = '133456789012345679';
const THIRD_ID = '143456789012345670';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const mockDescribeWithFallback = vi.hoisted(() => vi.fn());
vi.mock('../multimodal/describeImageWithFallback.js', () => ({
  describeImageWithFallback: mockDescribeWithFallback,
}));

const mockHasHonouredCachedFailure = vi.hoisted(() => vi.fn());
vi.mock('../multimodal/visionDescribeGates.js', () => ({
  hasHonouredCachedFailure: mockHasHonouredCachedFailure,
}));

const mockSharedAssetVisionModel = vi.hoisted(() => vi.fn());
vi.mock('../MultimodalProcessor.js', () => ({
  sharedAssetVisionModel: mockSharedAssetVisionModel,
}));

const personality = {
  id: 'personality-1',
  name: 'TestBot',
} as LoadedPersonality;

function makeDeps(): EmojiDescribeDeps {
  return {
    // The trigger only passes this through to the describe walk; a marked
    // object keeps the seam assertions unambiguous.
    apiKeyResolver: { __mock: 'resolver' } as unknown as EmojiDescribeDeps['apiKeyResolver'],
    personality,
    jobId: 'job-1',
  };
}

describe('describeEmojiRefsInBackground', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockDescribeWithFallback.mockResolvedValue({
      description: 'caption',
      attribution: null,
    });
    mockHasHonouredCachedFailure.mockResolvedValue(false);
    mockSharedAssetVisionModel.mockReturnValue('pinned-vision-model');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('describes an undescribed ref through the fallback-chain entry, on the pinned model', async () => {
    const deps = makeDeps();
    describeEmojiRefsInBackground([{ animated: false, name: 'BlobCat', id: STATIC_ID }], deps);

    await vi.runAllTimersAsync();

    expect(mockDescribeWithFallback).toHaveBeenCalledTimes(1);
    const [attachment, calledPersonality, authOptions, describeOptions] =
      mockDescribeWithFallback.mock.calls[0];
    expect(attachment).toMatchObject({
      id: STATIC_ID,
      url: `https://cdn.discordapp.com/emojis/${STATIC_ID}.png`,
      isEmoji: true,
    });
    expect(calledPersonality).toBe(personality);
    // Instance-funded auth: no user identity in play, so the walk resolves the
    // SYSTEM key and never a user's.
    expect(authOptions).toMatchObject({
      isGuestMode: true,
      userId: undefined,
      mainApiKey: undefined,
      mainProvider: undefined,
    });
    expect(authOptions.apiKeyResolver).toBe(deps.apiKeyResolver);
    // The operator's fallback vision model is pinned explicitly — never
    // selected, and no user API key is passed anywhere on this path.
    expect(describeOptions.model).toBe('pinned-vision-model');
    expect(describeOptions.loggingContext).toMatchObject({ apiKeySource: 'system' });
    expect(Object.hasOwn(describeOptions, 'userApiKey')).toBe(false);
  });

  it('caps the batch at EMOJI_DESCRIBE_BATCH_CAP, describing the most recent refs first', async () => {
    const refs = [
      { animated: false, name: 'A', id: STATIC_ID },
      { animated: true, name: 'B', id: ANIMATED_ID },
      { animated: false, name: 'C', id: THIRD_ID },
      { animated: false, name: 'D', id: '153456789012345671' },
      { animated: false, name: 'E', id: '163456789012345672' },
    ];

    describeEmojiRefsInBackground(refs, makeDeps());
    await vi.runAllTimersAsync();

    expect(mockDescribeWithFallback).toHaveBeenCalledTimes(EMOJI_DESCRIBE_BATCH_CAP);
    const describedIds = mockDescribeWithFallback.mock.calls.map(
      (call: unknown[]) => (call[0] as { id: string }).id
    );
    expect(describedIds).toEqual([STATIC_ID, ANIMATED_ID, THIRD_ID]);
  });

  it('skips a ref whose model already has an honoured cached failure', async () => {
    mockHasHonouredCachedFailure.mockImplementation(
      async (attachment: { id: string }) => attachment.id === STATIC_ID
    );

    describeEmojiRefsInBackground(
      [
        { animated: false, name: 'A', id: STATIC_ID },
        { animated: false, name: 'B', id: ANIMATED_ID },
      ],
      makeDeps()
    );
    await vi.runAllTimersAsync();

    expect(mockDescribeWithFallback).toHaveBeenCalledTimes(1);
    expect(mockDescribeWithFallback.mock.calls[0]?.[0]).toMatchObject({ id: ANIMATED_ID });
  });

  it('a negative-cache CHECK failure skips only that ref; the rest of the batch still describes', async () => {
    // One Redis error inside hasHonouredCachedFailure rejects for the first
    // ref only — the batch loop must keep going, still describing the healthy
    // ref (the guard sits INSIDE the per-ref try).
    mockHasHonouredCachedFailure.mockImplementation(async (attachment: { id: string }) => {
      if (attachment.id === STATIC_ID) {
        throw new Error('redis unavailable');
      }
      return false;
    });

    expect(() =>
      describeEmojiRefsInBackground(
        [
          { animated: false, name: 'A', id: STATIC_ID },
          { animated: false, name: 'B', id: ANIMATED_ID },
        ],
        makeDeps()
      )
    ).not.toThrow();

    await vi.runAllTimersAsync();

    expect(mockDescribeWithFallback).toHaveBeenCalledTimes(1);
    expect(mockDescribeWithFallback.mock.calls[0]?.[0]).toMatchObject({ id: ANIMATED_ID });
    const warnFields = mockLogger.warn.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(warnFields.snowflake).toBe(STATIC_ID);
    expect(warnFields.kind).toBe('emoji');
  });

  it('swallows a describe failure and keeps the rest of the batch going', async () => {
    mockDescribeWithFallback.mockImplementation(async (attachment: { id: string }) => {
      if (attachment.id === STATIC_ID) {
        throw new Error('provider down');
      }
      return { description: 'caption', attribution: null };
    });

    expect(() =>
      describeEmojiRefsInBackground(
        [
          { animated: false, name: 'A', id: STATIC_ID },
          { animated: false, name: 'B', id: ANIMATED_ID },
        ],
        makeDeps()
      )
    ).not.toThrow();

    await vi.runAllTimersAsync();

    expect(mockDescribeWithFallback).toHaveBeenCalledTimes(2);
    // Identity only in the failure log — never the emoji name or caption.
    const warnFields = mockLogger.warn.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(warnFields.snowflake).toBe(STATIC_ID);
    expect(warnFields.kind).toBe('emoji');
    expect(JSON.stringify(warnFields)).not.toContain('BlobCat');
    expect(JSON.stringify(warnFields)).not.toContain('caption');
  });

  it('describes nothing for an empty ref list', () => {
    describeEmojiRefsInBackground([], makeDeps());

    expect(mockDescribeWithFallback).not.toHaveBeenCalled();
  });
});
