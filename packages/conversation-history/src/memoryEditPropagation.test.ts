import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

const { mockInfo, mockWarn, mockError } = vi.hoisted(() => ({
  mockInfo: vi.fn(),
  mockWarn: vi.fn(),
  mockError: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: mockInfo, warn: mockWarn, error: mockError }),
  };
});

import {
  propagateUserEditToMemories,
  retireFactsOfMemories,
  type ConversationSyncEditHooks,
} from './memoryEditPropagation.js';

const CHANNEL_ID = '900000000000000001';
const PERSONALITY_ID = '11111111-1111-4000-8000-000000000001';
const PERSONA_ID = '11111111-1111-4000-8000-000000000002';
const MEM_1 = '22222222-2222-4000-8000-000000000001';
const MEM_2 = '22222222-2222-4000-8000-000000000002';

function makePrisma(
  overrides: {
    pendingRows?: { id: string; text: string }[];
    memories?: {
      id: string;
      content: string;
      isLocked: boolean;
      chunkGroupId: string | null;
      factsExtractedAt: Date | null;
    }[];
    factsRetired?: number;
    curationRetained?: number;
  } = {}
) {
  const $queryRaw = vi.fn().mockImplementation((strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (sql.includes('FROM pending_memories')) {
      return Promise.resolve(overrides.pendingRows ?? []);
    }
    return Promise.resolve([{ count: overrides.curationRetained ?? 0 }]);
  });
  const $executeRaw = vi.fn().mockResolvedValue(overrides.factsRetired ?? 0);
  const pendingUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  const memoryFindMany = vi.fn().mockResolvedValue(overrides.memories ?? []);
  return {
    prisma: {
      $queryRaw,
      $executeRaw,
      pendingMemory: { updateMany: pendingUpdateMany },
      memory: { findMany: memoryFindMany },
    } as unknown as PrismaClient,
    $queryRaw,
    $executeRaw,
    pendingUpdateMany,
    memoryFindMany,
  };
}

describe('retireFactsOfMemories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 0 without querying when memoryIds is empty', async () => {
    const { prisma, $executeRaw, $queryRaw } = makePrisma();

    await expect(retireFactsOfMemories(prisma, [])).resolves.toBe(0);
    expect($executeRaw).not.toHaveBeenCalled();
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('retires active unlocked non-corrected facts using GIN overlap and logs curation-retained count', async () => {
    const { prisma, $executeRaw, $queryRaw } = makePrisma({
      factsRetired: 2,
      curationRetained: 1,
    });

    const retired = await retireFactsOfMemories(prisma, [MEM_1]);

    expect(retired).toBe(2);
    const [updateSql, updateArg] = $executeRaw.mock.calls[0] as [TemplateStringsArray, string[]];
    const updateText = updateSql.join('?');
    expect(updateText).toContain('UPDATE memory_facts');
    expect(updateText).toContain('memory_facts.is_locked = false');
    expect(updateText).toContain("memory_facts.tier <> 'corrected'");
    expect(updateText).toContain('memory_facts.forgotten = false');
    expect(updateText).toContain('memory_facts.superseded_at IS NULL');
    expect(updateText).toContain('memory_facts.source_memory_ids &&');
    expect(updateArg).toEqual([MEM_1]);

    const [countSql] = $queryRaw.mock.calls[0] as [TemplateStringsArray];
    expect(countSql.join('?')).toContain("is_locked = true OR tier = 'corrected'");
    expect(mockInfo).toHaveBeenCalledWith(
      { factsRetired: 2, curationRetained: 1 },
      'Retired facts derived from edited memories'
    );
  });

  it('skips retained count and stays quiet when 0 facts were retired', async () => {
    const { prisma, $queryRaw } = makePrisma({ factsRetired: 0 });

    await expect(retireFactsOfMemories(prisma, [MEM_1])).resolves.toBe(0);
    expect($queryRaw).not.toHaveBeenCalled();
    expect(mockInfo).not.toHaveBeenCalled();
  });
});

describe('propagateUserEditToMemories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns immediately when discordMessageIds contains no non-empty ids', async () => {
    const { prisma, $queryRaw, memoryFindMany } = makePrisma();
    const hooks: ConversationSyncEditHooks = { writeMemoryContent: vi.fn() };

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['', ''],
        previousUserContent: 'old',
        newUserContent: 'edited',
      },
      hooks
    );

    expect($queryRaw).not.toHaveBeenCalled();
    expect(memoryFindMany).not.toHaveBeenCalled();
  });

  it('updates pending_memories BEFORE querying long-term memories with exact query parameters', async () => {
    const { prisma, $queryRaw, pendingUpdateMany, memoryFindMany } = makePrisma({
      pendingRows: [{ id: 'p-1', text: '{user}: old\n{assistant}: reply' }],
      memories: [
        {
          id: MEM_1,
          content: '{user}: old\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
      factsRetired: 1,
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['', 'd-1'],
        previousUserContent: 'old',
        newUserContent: 'new',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect($queryRaw.mock.calls[0]?.slice(1)).toEqual([PERSONALITY_ID, PERSONA_ID, ['d-1'], 100]);
    expect(memoryFindMany).toHaveBeenCalledWith({
      where: {
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        visibility: 'normal',
        type: 'memory',
        isSummarized: false,
        messageIds: { hasSome: ['d-1'] },
      },
      select: {
        id: true,
        content: true,
        isLocked: true,
        chunkGroupId: true,
        factsExtractedAt: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 100,
    });
    expect(pendingUpdateMany).toHaveBeenCalledWith({
      where: { id: 'p-1' },
      data: { text: '{user}: new\n{assistant}: reply' },
    });
    expect(pendingUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      memoryFindMany.mock.invocationCallOrder[0]
    );
    expect(writeMemoryContent).toHaveBeenCalledWith(MEM_1, '{user}: new\n{assistant}: reply');
    expect(enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEM_1],
    });
  });

  it('skips locked, chunked, off-template, mismatched, and unchanged memories with appropriate logs', async () => {
    const { prisma, pendingUpdateMany, $executeRaw } = makePrisma({
      pendingRows: [
        { id: 'p-bad', text: 'off template' },
        { id: 'p-mismatch', text: '{user}: hand edited\n{assistant}: reply' },
      ],
      memories: [
        {
          id: 'mem-locked',
          content: '{user}: old\n{assistant}: reply',
          isLocked: true,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: 'mem-chunked',
          content: '{user}: old\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: 'grp-1',
          factsExtractedAt: null,
        },
        {
          id: 'mem-off',
          content: 'raw content',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
        {
          id: 'mem-mismatch',
          content: '{user}: hand edited\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: 'old',
        newUserContent: 'edited',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect(pendingUpdateMany).not.toHaveBeenCalled();
    expect(writeMemoryContent).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
    expect(mockInfo).toHaveBeenCalledWith(
      { memoryId: 'mem-locked', channelId: CHANNEL_ID, personalityId: PERSONALITY_ID },
      'Skipping user-edit memory rewrite: memory is locked'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: 'mem-chunked', chunkGroupId: 'grp-1' }),
      'Skipping user-edit memory rewrite: memory is chunked'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: 'mem-off' }),
      'Skipping user-edit memory rewrite: content does not match exchange template or previous content'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: 'mem-mismatch' }),
      'Skipping user-edit memory rewrite: content does not match exchange template or previous content'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ pendingMemoryId: 'p-bad' }),
      'Skipping user-edit pending memory rewrite: text does not match exchange template or previous content'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ pendingMemoryId: 'p-mismatch' }),
      'Skipping user-edit pending memory rewrite: text does not match exchange template or previous content'
    );
  });

  it('skips pending and long-term writes when rewritten text equals stored text', async () => {
    const { prisma, pendingUpdateMany, $executeRaw } = makePrisma({
      pendingRows: [{ id: 'p-same', text: '{user}: edited\n{assistant}: reply' }],
      memories: [
        {
          id: 'mem-same',
          content: '{user}: edited\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    // Legacy [Name]: prefix matches the stored user half, and newUserContent
    // equals the already-stored text, exercising the `rewritten === existing`
    // short-circuit on both pending and long-term rows.
    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: '[Alice]: edited',
        newUserContent: 'edited',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect(pendingUpdateMany).not.toHaveBeenCalled();
    expect(writeMemoryContent).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
  });

  it('preserves attachment description tails during user-edit rewrite', async () => {
    const { prisma, pendingUpdateMany } = makePrisma({
      pendingRows: [
        { id: 'p-1', text: '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!' },
      ],
      memories: [
        {
          id: MEM_1,
          content: '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: 'look at this',
        newUserContent: 'look at my cat',
      },
      { writeMemoryContent }
    );

    expect(pendingUpdateMany).toHaveBeenCalledWith({
      where: { id: 'p-1' },
      data: { text: '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!' },
    });
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!'
    );
  });

  it('excludes memories when writeMemoryContent returns false (concurrently locked)', async () => {
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        {
          id: MEM_1,
          content: '{user}: old\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
      factsRetired: 1,
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(false);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: 'old',
        newUserContent: 'new',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect(writeMemoryContent).toHaveBeenCalledTimes(1);
    expect($executeRaw).not.toHaveBeenCalled();
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
    expect(mockInfo).toHaveBeenCalledWith(
      { memoryId: MEM_1, channelId: CHANNEL_ID, personalityId: PERSONALITY_ID },
      'Skipping user-edit memory rewrite: memory became locked or unavailable'
    );
  });

  it('continues past a single writeMemoryContent failure and handles non-fatal retire/enqueue failures', async () => {
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        {
          id: MEM_1,
          content: '{user}: old\n{assistant}: r1',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: MEM_2,
          content: '{user}: old\n{assistant}: r2',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    });
    const writeMemoryContent = vi
      .fn()
      .mockRejectedValueOnce(new Error('embed fail'))
      .mockResolvedValueOnce(true);
    $executeRaw.mockRejectedValueOnce(new Error('db fail'));
    const enqueueFactExtraction = vi.fn().mockRejectedValueOnce(new Error('redis fail'));

    await expect(
      propagateUserEditToMemories(
        prisma,
        {
          channelId: CHANNEL_ID,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          discordMessageIds: ['d-1'],
          previousUserContent: 'old',
          newUserContent: 'new',
        },
        { writeMemoryContent, enqueueFactExtraction }
      )
    ).resolves.toBeUndefined();

    expect(writeMemoryContent).toHaveBeenCalledTimes(2);
    expect(enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEM_2],
    });
    expect(mockError).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: MEM_1 }),
      'Failed to rewrite edited memory'
    );
    expect(mockError).toHaveBeenCalledWith(
      expect.objectContaining({ memoryCount: 1 }),
      'Failed to retire facts for edited memories'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ memoryCount: 1 }),
      'Failed to enqueue fact re-extraction for edited memories'
    );
  });

  it('enqueues both stamped and unstamped rewritten memories when retiredCount > 0', async () => {
    const { prisma } = makePrisma({
      memories: [
        {
          id: MEM_1,
          content: '{user}: old\n{assistant}: r1',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: MEM_2,
          content: '{user}: old\n{assistant}: r2',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
      ],
      factsRetired: 2,
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: 'old',
        newUserContent: 'new',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect(enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEM_1, MEM_2],
    });
  });

  it('enqueues only stamped memories when mixed stamped and unstamped memories have retiredCount === 0', async () => {
    const { prisma } = makePrisma({
      memories: [
        {
          id: MEM_1,
          content: '{user}: old\n{assistant}: r1',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: MEM_2,
          content: '{user}: old\n{assistant}: r2',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
      ],
      factsRetired: 0,
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: 'old',
        newUserContent: 'new',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect(enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEM_1],
    });
  });

  it('skips re-extraction when factsExtractedAt is null and no facts were retired', async () => {
    const { prisma } = makePrisma({
      memories: [
        {
          id: MEM_1,
          content: '{user}: old\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
      ],
      factsRetired: 0,
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: 'old',
        newUserContent: 'new',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect(writeMemoryContent).toHaveBeenCalledTimes(1);
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
  });

  it('does not throw when enqueueFactExtraction is omitted for a stamped memory', async () => {
    const { prisma } = makePrisma({
      memories: [
        {
          id: MEM_1,
          content: '{user}: old\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
      factsRetired: 1,
    });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);

    await expect(
      propagateUserEditToMemories(
        prisma,
        {
          channelId: CHANNEL_ID,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          discordMessageIds: ['d-1'],
          previousUserContent: 'old',
          newUserContent: 'new',
        },
        { writeMemoryContent }
      )
    ).resolves.toBeUndefined();

    expect(writeMemoryContent).toHaveBeenCalledTimes(1);
  });

  it('skips fact retirement and re-extraction when no memories match', async () => {
    const { prisma, $executeRaw } = makePrisma({ memories: [] });
    const writeMemoryContent = vi.fn().mockResolvedValue(true);
    const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['d-1'],
        previousUserContent: 'old',
        newUserContent: 'new',
      },
      { writeMemoryContent, enqueueFactExtraction }
    );

    expect(writeMemoryContent).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
  });
});
