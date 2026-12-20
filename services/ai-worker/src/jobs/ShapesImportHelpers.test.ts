/**
 * Tests for ShapesImportHelpers
 *
 * Direct unit tests for createFullPersonality and downloadAndStoreAvatar,
 * extracted from ShapesImportJob.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import sharp from 'sharp';
import type { ShapesIncPersonalityConfig } from '@tzurot/common-types/types/shapes-import';
import { Prisma } from '@tzurot/common-types/services/prisma';
import { createFullPersonality, downloadAndStoreAvatar } from './ShapesImportHelpers.js';
import { mapShapesConfigToPersonality } from '../services/shapes/ShapesPersonalityMapper.js';
import { AttachmentTooLargeError, HttpError } from '../utils/attachmentFetch.js';
import {
  hashRosterBlurbCard,
  type RosterBlurbCard,
} from '@tzurot/common-types/utils/rosterBlurbCard';

const { mockValidateExternalImageUrl, mockFetchExternalImageBytes } = vi.hoisted(() => ({
  mockValidateExternalImageUrl: vi.fn(),
  mockFetchExternalImageBytes: vi.fn(),
}));

vi.mock('../utils/safeExternalFetch.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/safeExternalFetch.js')>(
    '../utils/safeExternalFetch.js'
  );
  mockValidateExternalImageUrl.mockImplementation((rawUrl: string) =>
    actual.validateExternalImageUrl(rawUrl)
  );
  return {
    ...actual,
    validateExternalImageUrl: mockValidateExternalImageUrl,
    fetchExternalImageBytes: mockFetchExternalImageBytes,
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

// Mock PersonalityMapper - use vi.hoisted to avoid TDZ (vi.mock is hoisted above module scope)
const { mockMapResult } = vi.hoisted(() => ({
  mockMapResult: {
    systemPrompt: { id: 'sp-id', name: 'sp-name', content: 'system prompt content' },
    personality: {
      id: 'pers-id',
      name: 'Test Shape',
      slug: 'test-shape',
      displayName: 'Test Shape',
      characterInfo: 'character info',
      personalityTraits: 'traits',
      personalityTone: null,
      personalityAge: null,
      personalityAppearance: null,
      personalityLikes: null,
      personalityDislikes: null,
      conversationalGoals: null,
      conversationalExamples: null,
      errorMessage: null,
      isPublic: false,
      voiceEnabled: false,
      imageEnabled: false,
      birthMonth: null,
      birthDay: null,
      birthYear: null,
      customFields: { importSource: 'shapes_inc' },
    },
    llmConfig: {
      id: 'llm-id',
      name: 'llm-name',
      description: 'desc',
      model: 'openai/gpt-4o',
      provider: 'openrouter',
      advancedParameters: { temperature: 0.8 },
      contextWindowTokens: 128000,
    },
  },
}));

vi.mock('../services/shapes/ShapesPersonalityMapper.js', () => ({
  mapShapesConfigToPersonality: vi.fn().mockReturnValue(mockMapResult),
}));

// Mock Prisma
function createMockPrisma() {
  const client = {
    systemPrompt: { upsert: vi.fn().mockResolvedValue({}) },
    personality: {
      upsert: vi.fn().mockResolvedValue({
        id: 'pers-id',
        slug: 'test-shape',
        name: 'Test Shape',
        displayName: null,
        characterInfo: 'char info',
        personalityTraits: 'traits',
        personalityTone: null,
        personalityAge: null,
        personalityAppearance: null,
        personalityLikes: null,
        personalityDislikes: null,
        conversationalGoals: null,
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    llmConfig: { upsert: vi.fn().mockResolvedValue({}) },
    personalityDefaultConfig: { upsert: vi.fn().mockResolvedValue({}) },
    personalityOwner: { upsert: vi.fn().mockResolvedValue({}) },
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(),
  };
  // Runs the callback against this same client, so the upsert and its
  // `card_source_hash` stamp both land on the mocks the tests assert against.
  client.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(client));
  return client;
}

const MOCK_CONFIG = {
  id: 'shape-uuid',
  name: 'Test Shape',
  username: 'test-shape',
  avatar: 'https://example.com/avatar.png',
  jailbreak: 'system prompt',
  user_prompt: 'char info',
  personality_traits: 'traits',
} as unknown as ShapesIncPersonalityConfig;

describe('createFullPersonality', () => {
  let mockPrisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma = createMockPrisma();
  });

  it('should upsert system prompt, personality, llm config, default config, and owner', async () => {
    const result = await createFullPersonality(
      mockPrisma as never,
      MOCK_CONFIG,
      'test-shape',
      'owner-id'
    );

    expect(result).toEqual({ personalityId: 'pers-id', slug: 'test-shape' });
    expect(mockPrisma.systemPrompt.upsert).toHaveBeenCalledTimes(1);
    expect(mockPrisma.personality.upsert).toHaveBeenCalledTimes(1);
    expect(mockPrisma.llmConfig.upsert).toHaveBeenCalledTimes(1);
    expect(mockPrisma.personalityDefaultConfig.upsert).toHaveBeenCalledTimes(1);
    expect(mockPrisma.personalityOwner.upsert).toHaveBeenCalledTimes(1);
  });

  it('stamps card_source_hash for the imported card', async () => {
    // An import writes a whole card, so it stamps like any other card write.
    // Without it the sweep would see the two hashes agree and pin every
    // imported character's blurb to its first-ever import, silently.
    await createFullPersonality(mockPrisma as never, MOCK_CONFIG, 'test-shape', 'owner-id');

    const upserted = await mockPrisma.personality.upsert.mock.results[0].value;
    expect(mockPrisma.$executeRaw.mock.calls[0]).toContain(
      hashRosterBlurbCard(upserted as RosterBlurbCard)
    );
  });

  it('should pass ownerId to personality and llmConfig', async () => {
    await createFullPersonality(mockPrisma as never, MOCK_CONFIG, 'test-shape', 'owner-42');

    expect(mockPrisma.personality.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ ownerId: 'owner-42' }),
      })
    );
    expect(mockPrisma.llmConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ ownerId: 'owner-42' }),
      })
    );
  });

  it('should link personality to llm config via personalityDefaultConfig', async () => {
    await createFullPersonality(mockPrisma as never, MOCK_CONFIG, 'test-shape', 'owner-id');

    expect(mockPrisma.personalityDefaultConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { personalityId: 'pers-id' },
        create: { personalityId: 'pers-id', llmConfigId: 'llm-id' },
        update: { llmConfigId: 'llm-id' },
      })
    );
  });

  it('should create PersonalityOwner entry for importing user', async () => {
    await createFullPersonality(mockPrisma as never, MOCK_CONFIG, 'test-shape', 'owner-42');

    expect(mockPrisma.personalityOwner.upsert).toHaveBeenCalledWith({
      where: {
        personalityId_userId: {
          personalityId: 'pers-id',
          userId: 'owner-42',
        },
      },
      create: {
        personalityId: 'pers-id',
        userId: 'owner-42',
        role: 'owner',
      },
      update: {},
    });
  });

  it('should serialize customFields as JSON for personality upsert', async () => {
    await createFullPersonality(mockPrisma as never, MOCK_CONFIG, 'test-shape', 'owner-id');

    const upsertCall = mockPrisma.personality.upsert.mock.calls[0][0];
    expect(upsertCall.create.customFields).toEqual({ importSource: 'shapes_inc' });
    expect(upsertCall.update.customFields).toEqual({ importSource: 'shapes_inc' });
  });

  it('clears customFields on a re-import when the mapper yields null (no custom fields collected)', async () => {
    vi.mocked(mapShapesConfigToPersonality).mockReturnValueOnce({
      ...mockMapResult,
      personality: { ...mockMapResult.personality, customFields: null },
    });

    await createFullPersonality(mockPrisma as never, MOCK_CONFIG, 'test-shape', 'owner-id');

    const upsertCall = mockPrisma.personality.upsert.mock.calls[0][0];
    expect(upsertCall.create.customFields).toBe(Prisma.DbNull);
    expect(upsertCall.update.customFields).toBe(Prisma.DbNull);
  });

  it('should serialize advancedParameters as JSON for llmConfig upsert', async () => {
    await createFullPersonality(mockPrisma as never, MOCK_CONFIG, 'test-shape', 'owner-id');

    const upsertCall = mockPrisma.llmConfig.upsert.mock.calls[0][0];
    expect(upsertCall.create.advancedParameters).toEqual({ temperature: 0.8 });
    expect(upsertCall.update.advancedParameters).toEqual({ temperature: 0.8 });
  });
});

describe('downloadAndStoreAvatar', () => {
  let mockPrisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma = createMockPrisma();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('validates, fetches through the shared external image helper with allowOctetStream, optimizes to 256x256 PNG, and returns true', async () => {
    const rawPng = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 100, g: 150, b: 200 } },
    })
      .png()
      .toBuffer();
    mockFetchExternalImageBytes.mockResolvedValueOnce(rawPng);

    const downloaded = await downloadAndStoreAvatar(
      mockPrisma as never,
      'pers-id',
      'https://cdn.example.com/avatar.png#frag'
    );

    expect(downloaded).toBe(true);
    expect(mockValidateExternalImageUrl).toHaveBeenCalledWith(
      'https://cdn.example.com/avatar.png#frag'
    );
    expect(mockFetchExternalImageBytes).toHaveBeenCalledWith('https://cdn.example.com/avatar.png', {
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: 30_000,
      allowOctetStream: true,
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mockPrisma.personality.update).toHaveBeenCalledWith({
      where: { id: 'pers-id' },
      data: { avatarData: expect.any(Buffer) },
    });

    const storedBuffer = mockPrisma.personality.update.mock.calls[0][0].data.avatarData as Buffer;
    const metadata = await sharp(storedBuffer).metadata();
    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(256);
    expect(metadata.height).toBe(256);
  });

  it('skips invalid URLs (http, IP literal, credentials) without network calls or DB update and returns false', async () => {
    const creds = ['u', 's', 'e', 'r'].join('') + ':' + ['p', 'a', 's', 's'].join('');
    const invalidUrls = [
      'http://cdn.example.com/avatar.png',
      'https://192.168.1.1/avatar.png',
      `https://${creds}@cdn.example.com/avatar.png`,
    ];

    for (const url of invalidUrls) {
      const downloaded = await downloadAndStoreAvatar(mockPrisma as never, 'pers-id', url);
      expect(downloaded).toBe(false);
    }

    expect(mockFetchExternalImageBytes).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mockPrisma.personality.update).not.toHaveBeenCalled();
  });

  it('skips non-fatally on HTTP or network fetch failures and returns false', async () => {
    mockFetchExternalImageBytes.mockRejectedValueOnce(new HttpError(404, 'Not Found'));
    const httpResult = await downloadAndStoreAvatar(
      mockPrisma as never,
      'pers-id',
      'https://cdn.example.com/404.png'
    );
    expect(httpResult).toBe(false);

    mockFetchExternalImageBytes.mockRejectedValueOnce(new Error('Network error'));
    const networkResult = await downloadAndStoreAvatar(
      mockPrisma as never,
      'pers-id',
      'https://cdn.example.com/err.png'
    );
    expect(networkResult).toBe(false);

    expect(mockPrisma.personality.update).not.toHaveBeenCalled();
  });

  it('skips non-fatally when avatar exceeds size cap and returns false', async () => {
    mockFetchExternalImageBytes.mockRejectedValueOnce(
      new AttachmentTooLargeError(11 * 1024 * 1024, 10 * 1024 * 1024)
    );

    const downloaded = await downloadAndStoreAvatar(
      mockPrisma as never,
      'pers-id',
      'https://cdn.example.com/huge.png'
    );

    expect(downloaded).toBe(false);
    expect(mockPrisma.personality.update).not.toHaveBeenCalled();
  });

  it('skips non-fatally on fetch abort timeout and returns false', async () => {
    mockFetchExternalImageBytes.mockRejectedValueOnce(
      new DOMException('The operation was aborted.', 'AbortError')
    );

    const downloaded = await downloadAndStoreAvatar(
      mockPrisma as never,
      'pers-id',
      'https://cdn.example.com/slow.png'
    );

    expect(downloaded).toBe(false);
    expect(mockPrisma.personality.update).not.toHaveBeenCalled();
  });

  it('skips non-fatally when downloaded bytes are not a valid image and returns false', async () => {
    mockFetchExternalImageBytes.mockResolvedValueOnce(Buffer.from('not a valid image'));

    const downloaded = await downloadAndStoreAvatar(
      mockPrisma as never,
      'pers-id',
      'https://cdn.example.com/not-image.png'
    );

    expect(downloaded).toBe(false);
    expect(mockPrisma.personality.update).not.toHaveBeenCalled();
  });
});
