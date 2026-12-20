/**
 * Tests for ShapesImportJob
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { ShapesImportJobData } from '@tzurot/common-types/types/shapes-import';
import { processShapesImportJob } from './ShapesImportJob.js';

// Mock common-types
const { mockNormalizeSlugForUser } = vi.hoisted(() => ({
  mockNormalizeSlugForUser: vi.fn((slug: string) => slug),
}));
vi.mock('@tzurot/common-types/utils/encryption', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/encryption')>(
    '@tzurot/common-types/utils/encryption'
  );
  return {
    ...actual,
    decryptApiKey: vi
      .fn()
      .mockReturnValue(
        '__Secure-better-auth.session_token=TEST-FIXTURE-not-a-real-session-token-abcdef'
      ),
    encryptApiKey: vi
      .fn()
      .mockReturnValue({ iv: 'new-iv', content: 'new-content', tag: 'new-tag' }),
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

vi.mock('@tzurot/common-types/utils/slugUtils', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/slugUtils')>(
    '@tzurot/common-types/utils/slugUtils'
  );
  return {
    ...actual,
    normalizeSlugForUser: mockNormalizeSlugForUser,
  };
});

// Mock ShapesDataFetcher - use vi.hoisted to ensure mock fns exist before vi.mock hoisting
const { mockFetchShapeData, mockGetUpdatedCookie } = vi.hoisted(() => ({
  mockFetchShapeData: vi.fn(),
  mockGetUpdatedCookie: vi.fn().mockReturnValue('updated-cookie'),
}));
vi.mock('../services/shapes/ShapesDataFetcher.js', () => ({
  ShapesDataFetcher: vi.fn().mockImplementation(function () {
    return { fetchShapeData: mockFetchShapeData, getUpdatedCookie: mockGetUpdatedCookie };
  }),
}));

// Mock ShapesImportResolver
const { mockResolvePersonality, mockDownloadAndStoreAvatar } = vi.hoisted(() => ({
  mockResolvePersonality: vi
    .fn()
    .mockResolvedValue({ personalityId: 'pers-id', slug: 'test-shape' }),
  mockDownloadAndStoreAvatar: vi.fn().mockResolvedValue(true),
}));
vi.mock('./ShapesImportResolver.js', () => ({
  resolvePersonality: mockResolvePersonality,
}));
vi.mock('./ShapesImportHelpers.js', () => ({
  downloadAndStoreAvatar: mockDownloadAndStoreAvatar,
}));

// Mock PersonalityMapper
vi.mock('../services/shapes/ShapesPersonalityMapper.js', () => ({
  mapShapesConfigToPersonality: vi.fn().mockReturnValue({
    systemPrompt: { id: 'sp-id', name: 'sp-name', content: 'content' },
    personality: {
      id: 'pers-id',
      name: 'Test Shape',
      slug: 'test-shape',
      displayName: 'Test Shape',
      characterInfo: 'info',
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
      advancedParameters: {},
      contextWindowTokens: 128000,
    },
  }),
}));

// Mock Prisma
const mockPrisma = {
  userCredential: {
    findFirst: vi.fn().mockResolvedValue({
      iv: 'iv',
      content: 'content',
      tag: 'tag',
    }),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  importJob: {
    update: vi.fn().mockResolvedValue({}),
  },
  systemPrompt: {
    upsert: vi.fn().mockResolvedValue({}),
  },
  personality: {
    upsert: vi.fn().mockResolvedValue({ id: 'pers-id', slug: 'test-shape' }),
    findFirst: vi.fn().mockResolvedValue(null),
  },
  llmConfig: {
    upsert: vi.fn().mockResolvedValue({}),
  },
  personalityDefaultConfig: {
    upsert: vi.fn().mockResolvedValue({}),
  },
  personalityOwner: {
    upsert: vi.fn().mockResolvedValue({}),
  },
  user: {
    findUnique: vi.fn().mockResolvedValue({
      username: 'testuser',
      discordId: 'discord-123',
      defaultPersonaId: 'default-persona-id',
    }),
  },
  memory: {
    count: vi.fn().mockResolvedValue(0),
    findMany: vi.fn().mockResolvedValue([]),
  },
};

// Mock MemoryAdapter
const mockMemoryAdapter = {
  addMemory: vi.fn().mockResolvedValue(undefined),
};

function createMockJob(
  overrides: Partial<ShapesImportJobData> = {},
  jobOpts: { attemptsMade?: number; attempts?: number } = {}
): Job<ShapesImportJobData> {
  return {
    id: 'test-job-id',
    attemptsMade: jobOpts.attemptsMade ?? 0,
    opts: { attempts: jobOpts.attempts ?? 3 },
    data: {
      userId: 'user-uuid-123',
      discordUserId: 'discord-123',
      sourceSlug: 'test-shape',
      importJobId: 'import-job-123',
      importType: 'full',
      ...overrides,
    },
  } as unknown as Job<ShapesImportJobData>;
}

describe('processShapesImportJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: successful fetch
    mockFetchShapeData.mockResolvedValue({
      config: {
        id: 'shape-uuid',
        name: 'Test Shape',
        username: 'test-shape',
        avatar: '',
        jailbreak: 'system prompt',
        user_prompt: 'char info',
        personality_traits: 'traits',
        engine_model: 'openai/gpt-4o',
        engine_temperature: 0.8,
        stm_window: 10,
        ltm_enabled: true,
        ltm_threshold: 0.3,
        ltm_max_retrieved_summaries: 5,
      },
      memories: [
        {
          id: 'mem-1',
          shape_id: 'shape-uuid',
          senders: ['user-1'],
          result: 'Test memory content',
          summary_type: 'automatic',
          deleted: false,
          metadata: {
            start_ts: 1700000000,
            end_ts: 1700001000,
            created_at: 1700001000,
            senders: ['user-1'],
            discord_channel_id: '123456',
            discord_guild_id: '789012',
            msg_ids: ['msg-1', 'msg-2'],
          },
        },
      ],
      stories: [],
      userPersonalization: null,
      stats: { memoriesCount: 1, storiesCount: 0, pagesTraversed: 1 },
    });

    // Default: user with username and default persona
    mockPrisma.user.findUnique.mockResolvedValue({
      username: 'testuser',
      discordId: 'discord-123',
      defaultPersonaId: 'default-persona-id',
    });

    // Default: slug passthrough (no suffix)
    mockNormalizeSlugForUser.mockImplementation((slug: string) => slug);

    // Default: no existing personality (ownership check passes)
    mockPrisma.personality.findFirst.mockResolvedValue(null);

    // Default: no existing memories (fresh import)
    mockPrisma.memory.count.mockResolvedValue(0);
    mockPrisma.memory.findMany.mockResolvedValue([]);
  });

  it('should update import job to in_progress', async () => {
    const job = createMockJob();
    await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(mockPrisma.importJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'import-job-123' },
        data: expect.objectContaining({ status: 'in_progress' }),
      })
    );
  });

  it('should decrypt session cookie', async () => {
    const job = createMockJob();
    await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(mockPrisma.userCredential.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'user-uuid-123',
          service: 'shapes_inc',
          credentialType: 'session_cookie',
        }),
      })
    );
  });

  it('should call resolvePersonality with correct params on full import', async () => {
    const job = createMockJob({ importType: 'full' });
    await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(mockResolvePersonality).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceSlug: 'test-shape',
        rawSourceSlug: 'test-shape',
        shapesId: 'shape-uuid',
        importType: 'full',
        discordUserId: 'discord-123',
        internalUserId: 'user-uuid-123',
      })
    );
  });

  it('should import memories via memory adapter', async () => {
    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(mockMemoryAdapter.addMemory).toHaveBeenCalledTimes(1);
    expect(result.memoriesImported).toBe(1);
    expect(result.memoriesFailed).toBe(0);
  });

  it('should mark import as completed on success', async () => {
    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(mockPrisma.importJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'completed' }),
      })
    );
  });

  it('should resolve personality for memory_only import', async () => {
    mockResolvePersonality.mockResolvedValueOnce({
      personalityId: 'found-pers-id',
      slug: 'test-shape',
    });

    const job = createMockJob({ importType: 'memory_only' });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(result.personalityId).toBe('found-pers-id');
    expect(mockResolvePersonality).toHaveBeenCalledWith(
      expect.objectContaining({ importType: 'memory_only' })
    );
  });

  it('should fail memory_only import when resolver cannot find personality', async () => {
    const { ShapesJobValidationError } = await import('../services/shapes/shapesErrors.js');
    mockResolvePersonality.mockRejectedValueOnce(
      new ShapesJobValidationError(
        'No personality found for memory_only import. Tried: slug "test-shape".'
      )
    );

    // Validation errors are non-retryable — fails immediately on attempt 1,
    // and the authored copy passes through to the user-visible error.
    const job = createMockJob({ importType: 'memory_only' }, { attemptsMade: 0, attempts: 5 });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('No personality found');
  });

  it('should mark import as failed on final attempt for retryable error', async () => {
    const { GENERIC_SHAPES_JOB_ERROR_MESSAGE } = await import('./shapesCredentials.js');
    mockFetchShapeData.mockRejectedValue(new Error('Network error'));

    // Generic errors are retryable — set to final attempt so it marks failed.
    // The raw infra message is sanitized to the generic copy on the way to
    // the user-visible error field; the full error goes to logs.
    const job = createMockJob({}, { attemptsMade: 4, attempts: 5 });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe(GENERIC_SHAPES_JOB_ERROR_MESSAGE);
    expect(mockPrisma.importJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'failed' }),
      })
    );
  });

  it('should skip all memories if personality already has identical content', async () => {
    mockPrisma.memory.findMany.mockResolvedValue([{ content: 'Test memory content' }]);

    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(result.memoriesImported).toBe(0);
    expect(mockMemoryAdapter.addMemory).not.toHaveBeenCalled();
  });

  it('should import only new memories on partial re-import', async () => {
    // Simulate: first memory already exists, second is new
    mockPrisma.memory.findMany.mockResolvedValue([{ content: 'Test memory content' }]);

    mockFetchShapeData.mockResolvedValue({
      config: {
        id: 'shape-uuid',
        name: 'Test Shape',
        username: 'test-shape',
        avatar: '',
        jailbreak: 'system prompt',
        user_prompt: 'char info',
        personality_traits: 'traits',
        engine_model: 'openai/gpt-4o',
        engine_temperature: 0.8,
        stm_window: 10,
        ltm_enabled: true,
        ltm_threshold: 0.3,
        ltm_max_retrieved_summaries: 5,
      },
      memories: [
        {
          id: 'mem-1',
          shape_id: 'shape-uuid',
          senders: ['user-1'],
          result: 'Test memory content',
          metadata: {
            start_ts: 1700000000,
            end_ts: 1700001000,
            created_at: 1700001000,
            senders: ['user-1'],
          },
        },
        {
          id: 'mem-2',
          shape_id: 'shape-uuid',
          senders: ['user-2'],
          result: 'New memory from retry',
          metadata: {
            start_ts: 1700002000,
            end_ts: 1700003000,
            created_at: 1700003000,
            senders: ['user-2'],
          },
        },
      ],
      stories: [],
      userPersonalization: null,
      stats: { memoriesCount: 2, storiesCount: 0, pagesTraversed: 1 },
    });

    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(result.memoriesImported).toBe(1);
    expect(mockMemoryAdapter.addMemory).toHaveBeenCalledTimes(1);
    expect(mockMemoryAdapter.addMemory).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'New memory from retry' })
    );
  });

  it('should count failed memories without failing the job', async () => {
    mockMemoryAdapter.addMemory.mockRejectedValueOnce(new Error('Embedding failed'));

    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(result.memoriesImported).toBe(0);
    expect(result.memoriesFailed).toBe(1);
  });

  it('should re-throw server errors for BullMQ retry when attempts remain', async () => {
    const { ShapesServerError } = await import('../services/shapes/shapesErrors.js');
    mockFetchShapeData.mockRejectedValueOnce(new ShapesServerError(502, 'Bad Gateway'));

    const job = createMockJob({}, { attemptsMade: 0, attempts: 3 });
    await expect(
      processShapesImportJob(job, {
        prisma: mockPrisma as never,
        memoryAdapter: mockMemoryAdapter as never,
      })
    ).rejects.toThrow('Bad Gateway');

    // Should mark in_progress but NOT failed
    const updateCalls = mockPrisma.importJob.update.mock.calls;
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0][0].data.status).toBe('in_progress');
  });

  it('should re-throw rate-limit errors for BullMQ retry when attempts remain', async () => {
    const { ShapesRateLimitError } = await import('../services/shapes/shapesErrors.js');
    mockFetchShapeData.mockRejectedValueOnce(new ShapesRateLimitError());

    const job = createMockJob({}, { attemptsMade: 0, attempts: 3 });
    await expect(
      processShapesImportJob(job, {
        prisma: mockPrisma as never,
        memoryAdapter: mockMemoryAdapter as never,
      })
    ).rejects.toThrow('Rate limited');

    // Should mark in_progress but NOT failed
    const updateCalls = mockPrisma.importJob.update.mock.calls;
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0][0].data.status).toBe('in_progress');
  });

  it('should mark as failed on final server error attempt', async () => {
    const { ShapesServerError } = await import('../services/shapes/shapesErrors.js');
    mockFetchShapeData.mockRejectedValueOnce(new ShapesServerError(504, 'Gateway Timeout'));

    const job = createMockJob({}, { attemptsMade: 2, attempts: 3 });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Gateway Timeout');

    const updateCalls = mockPrisma.importJob.update.mock.calls;
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[0][0].data.status).toBe('in_progress');
    expect(updateCalls[1][0].data.status).toBe('failed');
  });

  it('should include memoriesSkipped in result', async () => {
    // Simulate one existing memory that will be skipped
    mockPrisma.memory.findMany.mockResolvedValue([{ content: 'Test memory content' }]);

    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(result.memoriesSkipped).toBe(1);
    expect(result.memoriesImported).toBe(0);
  });

  it('should fail when user not found', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);

    // Generic Error is retryable — final attempt to trigger failure marking
    const job = createMockJob({}, { attemptsMade: 4, attempts: 5 });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('user not found');
  });

  it('should fail when user has no default persona', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      username: 'testuser',
      discordId: 'discord-123',
      defaultPersonaId: null,
    });

    // Generic Error is retryable — final attempt to trigger failure marking
    const job = createMockJob({}, { attemptsMade: 4, attempts: 5 });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('no default persona');
  });

  it('should fail when resolver rejects (e.g. personality owned by another user)', async () => {
    const { ShapesJobValidationError } = await import('../services/shapes/shapesErrors.js');
    mockResolvePersonality.mockRejectedValueOnce(
      new ShapesJobValidationError(
        'Cannot import: personality "test-shape" is owned by another user.'
      )
    );

    // Validation errors are non-retryable — fails immediately, authored copy
    // passes through.
    const job = createMockJob({ importType: 'full' }, { attemptsMade: 0, attempts: 5 });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('owned by another user');
  });

  it('should persist updated cookie on fetch failure', async () => {
    const { ShapesServerError } = await import('../services/shapes/shapesErrors.js');
    mockFetchShapeData.mockRejectedValueOnce(new ShapesServerError(504, 'Gateway Timeout'));

    // Final attempt so it marks failed instead of re-throwing
    const job = createMockJob({}, { attemptsMade: 4, attempts: 5 });
    await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    // Cookie should be persisted even though fetch failed
    expect(mockPrisma.userCredential.updateMany).toHaveBeenCalled();
  });

  it('should re-throw timeout errors (AbortError) for BullMQ retry', async () => {
    const abortError = new DOMException('The operation was aborted', 'AbortError');
    mockFetchShapeData.mockRejectedValueOnce(abortError);

    const job = createMockJob({}, { attemptsMade: 0, attempts: 5 });
    await expect(
      processShapesImportJob(job, {
        prisma: mockPrisma as never,
        memoryAdapter: mockMemoryAdapter as never,
      })
    ).rejects.toThrow('The operation was aborted');
  });

  it('should re-throw network errors (TypeError) for BullMQ retry', async () => {
    mockFetchShapeData.mockRejectedValueOnce(new TypeError('fetch failed'));

    const job = createMockJob({}, { attemptsMade: 0, attempts: 5 });
    await expect(
      processShapesImportJob(job, {
        prisma: mockPrisma as never,
        memoryAdapter: mockMemoryAdapter as never,
      })
    ).rejects.toThrow('fetch failed');
  });

  it('should mark ShapesFetchError as non-retryable (immediate failure)', async () => {
    const { ShapesFetchError } = await import('../services/shapes/shapesErrors.js');
    mockFetchShapeData.mockRejectedValueOnce(new ShapesFetchError(400, 'Bad Request'));

    const job = createMockJob({}, { attemptsMade: 0, attempts: 5 });
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Bad Request');

    const updateCalls = mockPrisma.importJob.update.mock.calls;
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1][0].data.status).toBe('failed');
  });

  it('records avatarDownloaded: false and avatarError when downloadAndStoreAvatar returns false', async () => {
    const avatarUrl = 'https://files.shapes.inc/api/files/avatar.png';
    mockFetchShapeData.mockResolvedValueOnce({
      config: {
        id: 'shape-uuid',
        name: 'Test Shape',
        username: 'test-shape',
        avatar: avatarUrl,
        jailbreak: 'system prompt',
        user_prompt: 'char info',
        personality_traits: 'traits',
        engine_model: 'openai/gpt-4o',
        engine_temperature: 0.8,
        stm_window: 10,
        ltm_enabled: true,
        ltm_threshold: 0.3,
        ltm_max_retrieved_summaries: 5,
      },
      memories: [],
      stories: [],
      userPersonalization: null,
      stats: { memoriesCount: 0, storiesCount: 0, pagesTraversed: 1 },
    });
    mockDownloadAndStoreAvatar.mockResolvedValueOnce(false);

    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(mockDownloadAndStoreAvatar).toHaveBeenCalledWith(mockPrisma, 'pers-id', avatarUrl);

    const completedCall = mockPrisma.importJob.update.mock.calls.find(
      call => call[0].data.status === 'completed'
    );
    expect(completedCall).toBeDefined();
    expect(completedCall?.[0].data.importMetadata).toMatchObject({
      avatarDownloaded: false,
      avatarError: 'Avatar download failed — the import continued without it.',
    });
  });

  it('records avatarDownloaded: true and omits avatarError when downloadAndStoreAvatar returns true', async () => {
    const avatarUrl = 'https://files.shapes.inc/api/files/avatar.png';
    mockFetchShapeData.mockResolvedValueOnce({
      config: {
        id: 'shape-uuid',
        name: 'Test Shape',
        username: 'test-shape',
        avatar: avatarUrl,
        jailbreak: 'system prompt',
        user_prompt: 'char info',
        personality_traits: 'traits',
        engine_model: 'openai/gpt-4o',
        engine_temperature: 0.8,
        stm_window: 10,
        ltm_enabled: true,
        ltm_threshold: 0.3,
        ltm_max_retrieved_summaries: 5,
      },
      memories: [],
      stories: [],
      userPersonalization: null,
      stats: { memoriesCount: 0, storiesCount: 0, pagesTraversed: 1 },
    });
    mockDownloadAndStoreAvatar.mockResolvedValueOnce(true);

    const job = createMockJob();
    const result = await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    expect(result.success).toBe(true);
    expect(mockDownloadAndStoreAvatar).toHaveBeenCalledWith(mockPrisma, 'pers-id', avatarUrl);

    const completedCall = mockPrisma.importJob.update.mock.calls.find(
      call => call[0].data.status === 'completed'
    );
    expect(completedCall).toBeDefined();
    expect(completedCall?.[0].data.importMetadata).toMatchObject({
      avatarDownloaded: true,
    });
    expect(completedCall?.[0].data.importMetadata).not.toHaveProperty('avatarError');
  });
});

describe('slug sanitization seam', () => {
  it('feeds the SANITIZED source slug into normalizeSlugForUser for digit-leading identifiers', async () => {
    mockNormalizeSlugForUser.mockClear();
    const job = createMockJob({ sourceSlug: '123shape' });

    await processShapesImportJob(job, {
      prisma: mockPrisma as never,
      memoryAdapter: mockMemoryAdapter as never,
    });

    // The seam this PR wires: normalizeSlugForUser(sanitizeExternalSlug(src), ...).
    // Reverting to raw sourceSlug would fail here — the mock must receive the
    // prefixed shape, not the digit-leading original.
    expect(mockNormalizeSlugForUser).toHaveBeenCalledWith('s-123shape', 'discord-123', 'testuser');
  });
});

describe('ShapesImportJob fetch-concurrency gate', () => {
  function createMockGate(acquireResult: 'acquired' | 'denied' | 'fail-open'): {
    gate: import('../services/shapes/shapesFetchGate.js').ShapesFetchGate;
    tryAcquire: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  } {
    const tryAcquire = vi.fn().mockResolvedValue(acquireResult);
    const release = vi.fn().mockResolvedValue(undefined);
    return {
      gate: {
        tryAcquire,
        release,
        maxConcurrent: 2,
      } as unknown as import('../services/shapes/shapesFetchGate.js').ShapesFetchGate,
      tryAcquire,
      release,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws retryable busy when the gate denies — no fetch, nothing to release', async () => {
    const { gate, release } = createMockGate('denied');
    const job = createMockJob({}, { attemptsMade: 0, attempts: 3 });

    await expect(
      processShapesImportJob(job, {
        prisma: mockPrisma as never,
        memoryAdapter: mockMemoryAdapter as never,
        fetchGate: gate,
      })
    ).rejects.toThrow(/Too many simultaneous shapes\.inc fetches/);
    expect(mockFetchShapeData).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('releases the claimed slot even when the fetch throws (finally path)', async () => {
    const { gate, tryAcquire, release } = createMockGate('acquired');
    mockFetchShapeData.mockRejectedValue(new Error('boom'));
    const job = createMockJob({}, { attemptsMade: 0, attempts: 3 });

    await expect(
      processShapesImportJob(job, {
        prisma: mockPrisma as never,
        memoryAdapter: mockMemoryAdapter as never,
        fetchGate: gate,
      })
    ).rejects.toThrow('boom');
    expect(tryAcquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('proceeds on fail-open but never releases the slot it does not hold', async () => {
    const { gate, release } = createMockGate('fail-open');
    mockFetchShapeData.mockRejectedValue(new Error('boom'));
    const job = createMockJob({}, { attemptsMade: 0, attempts: 3 });

    await expect(
      processShapesImportJob(job, {
        prisma: mockPrisma as never,
        memoryAdapter: mockMemoryAdapter as never,
        fetchGate: gate,
      })
    ).rejects.toThrow('boom');
    // The fetch ran (fail-open allows the job) but no slot was counted, so
    // releasing would steal a legitimately-held slot from another job.
    expect(mockFetchShapeData).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });
});
