/**
 * Unit tests (purpose canary) for cutting deleted messages' quoted text out of
 * quoting exchanges' memories and pending rows, retiring derived facts, and
 * scheduling re-extraction.
 */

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
    createLogger: () => ({
      debug: vi.fn(),
      info: mockInfo,
      warn: mockWarn,
      error: mockError,
    }),
  };
});

import {
  cutQuotesFromMemories,
  type CutQuotesParams,
  type QuotingRowScope,
} from './cutQuotedTextFromMemories.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';

const CHANNEL_1 = '900000000000000001';
const CHANNEL_2 = '900000000000000002';
const PERSONALITY_1 = '11111111-1111-4000-8000-000000000001';
const PERSONALITY_2 = '11111111-1111-4000-8000-000000000002';
const PERSONA_1 = '22222222-2222-4000-8000-000000000001';
const PERSONA_2 = '22222222-2222-4000-8000-000000000002';
const MEM_1 = '33333333-3333-4000-8000-000000000001';
const MEM_2 = '33333333-3333-4000-8000-000000000002';
const MEM_3 = '33333333-3333-4000-8000-000000000003';
const CHUNK_GROUP = '44444444-4444-4000-8000-000000000001';
const PENDING_1 = '55555555-5555-4000-8000-000000000001';
const PENDING_2 = '55555555-5555-4000-8000-000000000002';

interface MockMemoryRow {
  id: string;
  content: string;
  messageIds: string[];
  isLocked: boolean;
  chunkGroupId: string | null;
  factsExtractedAt: Date | null;
}

function makeMemory(overrides: Partial<MockMemoryRow> & { content: string }): MockMemoryRow {
  return {
    id: MEM_1,
    messageIds: ['d-quote-1', 'd-reply-1'],
    isLocked: false,
    chunkGroupId: null,
    factsExtractedAt: null,
    ...overrides,
  };
}

function makeScope(overrides: Partial<QuotingRowScope> = {}): QuotingRowScope {
  return {
    channelId: CHANNEL_1,
    personalityId: PERSONALITY_1,
    personaId: PERSONA_1,
    discordMessageIds: ['d-quote-1'],
    quotedReferences: [{ discordMessageId: 'd-deleted', storedTexts: [] }],
    ...overrides,
  };
}

function makePrisma(
  overrides: {
    pendingRows?: { id: string; text: string }[];
    memories?: MockMemoryRow[];
    factsRetired?: number;
    curationRetained?: number;
    pendingUpdateCount?: number;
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
  const pendingUpdateMany = vi.fn().mockResolvedValue({ count: overrides.pendingUpdateCount ?? 1 });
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

function makeHooks(overrides: Partial<ConversationSyncEditHooks> = {}) {
  const writeMemoryContent = vi.fn().mockResolvedValue(true);
  const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);
  const hooks: ConversationSyncEditHooks = {
    writeMemoryContent,
    enqueueFactExtraction,
    ...overrides,
  };
  return { hooks, writeMemoryContent, enqueueFactExtraction };
}

describe('cutQuotesFromMemories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('removes a single-quote block and its preceding blank line while keeping the rest of the memory', async () => {
    const { prisma, memoryFindMany } = makePrisma({
      memories: [
        makeMemory({
          content:
            '{user}: what did you think?\n\n[Referenced content: secret plan]\n{assistant}: Sounds interesting!',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [makeScope()],
        deletedQuotes: [{ discordMessageId: 'd-deleted', content: 'secret plan' }],
      },
      hooks
    );

    expect(result).toEqual({
      memoriesCut: 1,
      pendingsCut: 0,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: what did you think?\n{assistant}: Sounds interesting!'
    );
    expect(memoryFindMany).toHaveBeenCalledWith({
      where: {
        personalityId: PERSONALITY_1,
        personaId: PERSONA_1,
        visibility: 'normal',
        type: 'memory',
        isSummarized: false,
        messageIds: { hasSome: ['d-quote-1'] },
      },
      select: {
        id: true,
        content: true,
        messageIds: true,
        isLocked: true,
        chunkGroupId: true,
        factsExtractedAt: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 100,
    });
  });

  it('cuts a quote using the stored snapshot text when deleted history content differs (F1 canary)', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content:
            '{user}: reacting\n\n[Referenced content: original quote before later edit\n\nkept sibling]\n{assistant}: Interesting.',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({
            quotedReferences: [
              {
                discordMessageId: 'd-edited',
                storedTexts: ['original quote before later edit'],
              },
            ],
          }),
        ],
        deletedQuotes: [
          { discordMessageId: 'd-edited', content: 'completely different edited history text' },
        ],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: reacting\n\n[Referenced content: kept sibling]\n{assistant}: Interesting.'
    );
  });

  it('cuts a short quote + attachment enrichment segment via the stored referenceSearchText needle (F1 enrichment canary)', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content:
            '{user}: look\n\n[Referenced content: kept note\n\nok\nA golden sunset over the mountain ridge]\n{assistant}: Pretty!',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({
            quotedReferences: [
              {
                discordMessageId: 'd-short-enriched',
                storedTexts: ['ok', 'ok\nA golden sunset over the mountain ridge'],
              },
            ],
          }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-short-enriched', content: 'ok' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: look\n\n[Referenced content: kept note]\n{assistant}: Pretty!'
    );
  });

  it('scopes needles per quoting row so an unquoted deleted message cannot cut a surviving sibling quote (F2 canary)', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          messageIds: ['d-q1', 'd-r1'],
          // Q1 quoted deleted A and surviving C (whose text happens to match deleted B).
          content:
            '{user}: replying to A and C\n\n[Referenced content: deleted A text\n\nshared phrase also in deleted B]\n{assistant}: Got it.',
        }),
        makeMemory({
          id: MEM_2,
          messageIds: ['d-q2', 'd-r2'],
          // Q2 actually quoted deleted B.
          content:
            '{user}: replying to B\n\n[Referenced content: shared phrase also in deleted B]\n{assistant}: Noted.',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({
            discordMessageIds: ['d-q1'],
            quotedReferences: [{ discordMessageId: 'd-A', storedTexts: ['deleted A text'] }],
          }),
          makeScope({
            discordMessageIds: ['d-q2'],
            quotedReferences: [
              { discordMessageId: 'd-B', storedTexts: ['shared phrase also in deleted B'] },
            ],
          }),
        ],
        deletedQuotes: [
          { discordMessageId: 'd-A', content: 'deleted A text' },
          { discordMessageId: 'd-B', content: 'shared phrase also in deleted B' },
        ],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(2);
    // Q1 keeps surviving C even though deleted B had the same text.
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: replying to A and C\n\n[Referenced content: shared phrase also in deleted B]\n{assistant}: Got it.'
    );
    // Q2 cuts deleted B because Q2 actually quoted B.
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_2,
      '{user}: replying to B\n{assistant}: Noted.'
    );
  });

  it('cuts only the real trailing block when user text contains a literal referenced-block marker (F3 canary)', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content:
            '{user}: Example:\n\n[Referenced content: literal marker in user text]\nActual question\n\n[Referenced content: deleted secret]\n{assistant}: Answered.',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({
            quotedReferences: [{ discordMessageId: 'd-deleted', storedTexts: ['deleted secret'] }],
          }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-deleted', content: 'deleted secret' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: Example:\n\n[Referenced content: literal marker in user text]\nActual question\n{assistant}: Answered.'
    );
  });

  it('drops only the deleted segment in a multi-quote block and rejoins survivors with double newline', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          content:
            '{user}: look at these\n\n[Referenced content: first kept quote\n\ndeleted secret\n\nthird kept quote]\n{assistant}: Got it.',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [makeScope()],
        deletedQuotes: [{ discordMessageId: 'd-deleted', content: 'deleted secret' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: look at these\n\n[Referenced content: first kept quote\n\nthird kept quote]\n{assistant}: Got it.'
    );
  });

  it('removes the entire block when every segment in a multi-quote block is deleted', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          content:
            '{user}: reacting to both\n\n[Referenced content: quote one\n\nquote two]\n{assistant}: Noted.',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({
            quotedReferences: [
              { discordMessageId: 'd-1', storedTexts: [] },
              { discordMessageId: 'd-2', storedTexts: [] },
            ],
          }),
        ],
        deletedQuotes: [
          { discordMessageId: 'd-1', content: 'quote one' },
          { discordMessageId: 'd-2', content: 'quote two' },
        ],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: reacting to both\n{assistant}: Noted.'
    );
  });

  it('matches a segment carrying attachment enrichment around the bare deleted content', async () => {
    const deletedSunsetText = 'check out this sunset over the mountain ridge tonight';
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          content: `{user}: look at this\n\n[Referenced content: kept note\n\n${deletedSunsetText}\n[Image: sunset.jpg]\nOrange sky over hills]\n{assistant}: Gorgeous!`,
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: deletedSunsetText }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: look at this\n\n[Referenced content: kept note]\n{assistant}: Gorgeous!'
    );
  });

  it('matches after collapsing whitespace runs and handles multi-paragraph deleted quotes', async () => {
    const multiParaDeleted =
      'first paragraph of the long deleted quote\n\nsecond paragraph continues here';
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content:
            '{user}: replying\n\n[Referenced content: kept quote\n\nhello   world\nline two]\n{assistant}: Ok.',
        }),
        makeMemory({
          id: MEM_2,
          content: `{user}: multi-para\n\n[Referenced content: keep before\n\n${multiParaDeleted}\n[Image: a.png]\n\nkeep after]\n{assistant}: Sure.`,
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({
            quotedReferences: [
              { discordMessageId: 'd-1', storedTexts: [] },
              { discordMessageId: 'd-2', storedTexts: [] },
            ],
          }),
        ],
        deletedQuotes: [
          { discordMessageId: 'd-1', content: 'hello world   line two' },
          { discordMessageId: 'd-2', content: multiParaDeleted },
        ],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(2);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: replying\n\n[Referenced content: kept quote]\n{assistant}: Ok.'
    );
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_2,
      '{user}: multi-para\n\n[Referenced content: keep before\n\nkeep after]\n{assistant}: Sure.'
    );
  });

  it('does not cut a longer surviving segment that contains a short deleted quote (<40 chars)', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content:
            "{user}: sounds good\n\n[Referenced content: ok let's do it]\n{assistant}: Great!",
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-short', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-short', content: 'ok' }],
      },
      hooks
    );

    expect(result).toEqual({
      memoriesCut: 0,
      pendingsCut: 0,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
    expect(writeMemoryContent).not.toHaveBeenCalled();
  });

  it('cuts a short deleted quote (<40 chars) on exact plain segment match while keeping a longer survivor containing it', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content:
            "{user}: sounds good\n\n[Referenced content: ok\n\nok let's do it]\n{assistant}: Great!",
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-short', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-short', content: 'ok' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      "{user}: sounds good\n\n[Referenced content: ok let's do it]\n{assistant}: Great!"
    );
  });

  it('cuts a 40+ char deleted quote by containment from an enriched segment while keeping a surviving sibling quote', async () => {
    const longDeleted = 'this message is definitely at least forty characters long';
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: `{user}: look\n\n[Referenced content: still here\n\n${longDeleted}\n[Image: chart.png]\nBar chart]\n{assistant}: Nice.`,
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-long', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-long', content: longDeleted }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(
      MEM_1,
      '{user}: look\n\n[Referenced content: still here]\n{assistant}: Nice.'
    );
  });

  it('skips locked memories with an info log and chunked memories with a warn log', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          isLocked: true,
          content: '{user}: hi\n\n[Referenced content: secret]\n{assistant}: hey',
        }),
        makeMemory({
          id: MEM_2,
          chunkGroupId: CHUNK_GROUP,
          content: '{user}: hi\n\n[Referenced content: secret]\n{assistant}: hey',
        }),
        makeMemory({
          id: MEM_3,
          content: '{user}: hi\n\n[Referenced content: secret]\n{assistant}: hey',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'secret' }],
      },
      hooks
    );

    expect(result).toEqual({
      memoriesCut: 1,
      pendingsCut: 0,
      lockedSkipped: 1,
      chunkedSkipped: 1,
    });
    expect(writeMemoryContent).toHaveBeenCalledTimes(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(MEM_3, '{user}: hi\n{assistant}: hey');
    expect(mockInfo).toHaveBeenCalledWith(
      { memoryId: MEM_1, channelId: CHANNEL_1, personalityId: PERSONALITY_1 },
      'Skipping deleted-quote memory cut: memory is locked'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      {
        memoryId: MEM_2,
        chunkGroupId: CHUNK_GROUP,
        channelId: CHANNEL_1,
        personalityId: PERSONALITY_1,
      },
      'Skipping deleted-quote memory cut: memory is chunked'
    );
  });

  it('cuts matching pending_memories before querying memories, skips unmatched pendings, and sums update counts', async () => {
    const { prisma, $queryRaw, pendingUpdateMany, memoryFindMany } = makePrisma({
      pendingRows: [
        {
          id: PENDING_1,
          text: '{user}: see above\n\n[Referenced content: gone msg\n\nstaying msg]\n{assistant}: yep',
        },
        {
          id: 'unmatched-pending',
          text: '{user}: unrelated\n\n[Referenced content: different msg]\n{assistant}: nope',
        },
        {
          id: PENDING_2,
          text: '{user}: also saw it\n\n[Referenced content: gone msg]\n{assistant}: ok',
        },
      ],
    });
    pendingUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'gone msg' }],
      },
      hooks
    );

    expect(result).toEqual({
      memoriesCut: 0,
      pendingsCut: 2,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
    expect($queryRaw.mock.calls[0]?.slice(1)).toEqual([
      PERSONALITY_1,
      PERSONA_1,
      ['d-quote-1'],
      100,
    ]);
    expect(pendingUpdateMany).toHaveBeenCalledTimes(2);
    expect(pendingUpdateMany).toHaveBeenNthCalledWith(1, {
      where: { id: PENDING_1 },
      data: {
        text: '{user}: see above\n\n[Referenced content: staying msg]\n{assistant}: yep',
      },
    });
    expect(pendingUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { id: PENDING_2 },
      data: {
        text: '{user}: also saw it\n{assistant}: ok',
      },
    });
    expect($queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      memoryFindMany.mock.invocationCallOrder[0]
    );
    expect(writeMemoryContent).not.toHaveBeenCalled();
  });

  it('retires derived facts and enqueues re-extraction for a previously-extracted rewritten memory', async () => {
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: agree\n\n[Referenced content: deleted claim]\n{assistant}: indeed',
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        }),
      ],
      factsRetired: 2,
      curationRetained: 1,
    });
    const { hooks, writeMemoryContent, enqueueFactExtraction } = makeHooks();

    await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'deleted claim' }],
      },
      hooks
    );

    expect(writeMemoryContent).toHaveBeenCalledWith(MEM_1, '{user}: agree\n{assistant}: indeed');
    expect($executeRaw).toHaveBeenCalledTimes(1);
    const [sqlParts, boundIds] = $executeRaw.mock.calls[0] as [TemplateStringsArray, string[]];
    expect(sqlParts.join('?')).toContain('UPDATE memory_facts');
    expect(boundIds).toEqual([MEM_1]);
    expect(enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_1,
      personalityId: PERSONALITY_1,
      sourceMemoryIds: [MEM_1],
    });
  });

  it('enqueues re-extraction for unstamped memories when facts were retired, only stamped ones when 0 retired, and skips when never extracted and 0 retired', async () => {
    const retiredCase = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: hi\n\n[Referenced content: gone]\n{assistant}: hey',
          factsExtractedAt: null,
        }),
      ],
      factsRetired: 1,
    });
    const hooks1 = makeHooks();
    await cutQuotesFromMemories(
      retiredCase.prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'gone' }],
      },
      hooks1.hooks
    );
    expect(hooks1.enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_1,
      personalityId: PERSONALITY_1,
      sourceMemoryIds: [MEM_1],
    });

    const stampedZeroRetiredCase = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: hi\n\n[Referenced content: gone]\n{assistant}: hey',
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        }),
        makeMemory({
          id: MEM_2,
          content: '{user}: yo\n\n[Referenced content: gone]\n{assistant}: hey',
          factsExtractedAt: null,
        }),
      ],
      factsRetired: 0,
    });
    const hooks2 = makeHooks();
    await cutQuotesFromMemories(
      stampedZeroRetiredCase.prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'gone' }],
      },
      hooks2.hooks
    );
    expect(hooks2.enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_1,
      personalityId: PERSONALITY_1,
      sourceMemoryIds: [MEM_1],
    });

    const freshCase = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: hi\n\n[Referenced content: gone]\n{assistant}: hey',
          factsExtractedAt: null,
        }),
      ],
      factsRetired: 0,
    });
    const hooks3 = makeHooks();
    await cutQuotesFromMemories(
      freshCase.prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'gone' }],
      },
      hooks3.hooks
    );
    expect(hooks3.enqueueFactExtraction).not.toHaveBeenCalled();

    // Also works cleanly when enqueueFactExtraction is omitted.
    const noEnqueuerCase = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: hi\n\n[Referenced content: gone]\n{assistant}: hey',
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        }),
      ],
      factsRetired: 1,
    });
    const writeOnly = vi.fn().mockResolvedValue(true);
    const noEnqueuerResult = await cutQuotesFromMemories(
      noEnqueuerCase.prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'gone' }],
      },
      { writeMemoryContent: writeOnly }
    );
    expect(noEnqueuerResult.memoriesCut).toBe(1);
  });

  // F5 split: each skip guard pinned in its own isolated case.
  it('skips silently when no segment in the referenced block matches any deleted needle', async () => {
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: hi\n\n[Referenced content: unrelated quote]\n{assistant}: hey',
        }),
      ],
    });
    const { hooks, writeMemoryContent, enqueueFactExtraction } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'secret' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(0);
    expect(writeMemoryContent).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
  });

  it('skips without querying the database when deleted content and stored texts are whitespace-only', async () => {
    const { prisma, $queryRaw, memoryFindMany } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: hi\n\n[Referenced content: secret]\n{assistant}: hey',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-2', storedTexts: ['  '] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-2', content: '   \n\t  ' }],
      },
      hooks
    );

    expect(result).toEqual({
      memoriesCut: 0,
      pendingsCut: 0,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
    expect($queryRaw).not.toHaveBeenCalled();
    expect(memoryFindMany).not.toHaveBeenCalled();
    expect(writeMemoryContent).not.toHaveBeenCalled();
  });

  it('skips silently when memory content is off-template', async () => {
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_2,
          content: 'raw non-template\n\n[Referenced content: secret]\n{assistant}: hey',
        }),
      ],
    });
    const { hooks, writeMemoryContent, enqueueFactExtraction } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'secret' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(0);
    expect(writeMemoryContent).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
  });

  it('skips silently when both user and assistant halves carry trailing referenced blocks (ambiguous)', async () => {
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_3,
          content:
            '{user}: hi\n\n[Referenced content: secret]\n{assistant}: yo\n\n[Referenced content: secret]',
        }),
      ],
    });
    const { hooks, writeMemoryContent, enqueueFactExtraction } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'secret' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(0);
    expect(writeMemoryContent).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
  });

  it('handles legacy assistant-tail referenced blocks and concurrent-lock false returns', async () => {
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: hi\n{assistant}: reply\n\n[Referenced content: legacy quote]',
        }),
        makeMemory({
          id: MEM_2,
          content: '{user}: hi\n\n[Referenced content: legacy quote]\n{assistant}: reply',
        }),
      ],
    });
    const { hooks, writeMemoryContent, enqueueFactExtraction } = makeHooks();
    writeMemoryContent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-1', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-1', content: 'legacy quote' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenNthCalledWith(1, MEM_1, '{user}: hi\n{assistant}: reply');
    expect(writeMemoryContent).toHaveBeenNthCalledWith(2, MEM_2, '{user}: hi\n{assistant}: reply');
    expect(mockInfo).toHaveBeenCalledWith(
      { memoryId: MEM_2, channelId: CHANNEL_1, personalityId: PERSONALITY_1 },
      'Skipping deleted-quote memory cut: memory became locked or unavailable'
    );
    // Only MEM_1 entered the fact cascade.
    expect($executeRaw.mock.calls[0]?.[1]).toEqual([MEM_1]);
    expect(enqueueFactExtraction).not.toHaveBeenCalled();
  });

  it('groups quoting rows per channel, personality, and persona independently, drops empty-id rows, and accumulates totals across scopes', async () => {
    const { prisma, memoryFindMany, $queryRaw } = makePrisma({ memories: [] });
    $queryRaw
      .mockResolvedValueOnce([
        { id: PENDING_1, text: '{user}: a\n\n[Referenced content: gone]\n{assistant}: b' },
      ])
      .mockResolvedValueOnce([
        { id: PENDING_2, text: '{user}: c\n\n[Referenced content: gone]\n{assistant}: d' },
      ])
      .mockResolvedValue([]);
    memoryFindMany
      .mockResolvedValueOnce([
        makeMemory({
          id: MEM_1,
          messageIds: ['d-1'],
          content: '{user}: a\n\n[Referenced content: gone]\n{assistant}: b',
        }),
        makeMemory({
          id: 'm-lock-1',
          messageIds: ['d-1'],
          isLocked: true,
          content: '{user}: l\n\n[Referenced content: gone]\n{assistant}: b',
        }),
        makeMemory({
          id: 'm-chunk-1',
          messageIds: ['d-1'],
          chunkGroupId: CHUNK_GROUP,
          content: '{user}: c\n\n[Referenced content: gone]\n{assistant}: b',
        }),
      ])
      .mockResolvedValueOnce([
        makeMemory({
          id: MEM_2,
          messageIds: ['d-3'],
          content: '{user}: e\n\n[Referenced content: gone]\n{assistant}: f',
        }),
        makeMemory({
          id: 'm-lock-2',
          messageIds: ['d-3'],
          isLocked: true,
          content: '{user}: l2\n\n[Referenced content: gone]\n{assistant}: b',
        }),
        makeMemory({
          id: 'm-chunk-2',
          messageIds: ['d-3'],
          chunkGroupId: CHUNK_GROUP,
          content: '{user}: c2\n\n[Referenced content: gone]\n{assistant}: b',
        }),
      ])
      .mockResolvedValue([]);
    const { hooks } = makeHooks();
    const quotedRef = [{ discordMessageId: 'd-del', storedTexts: [] }];
    const params: CutQuotesParams = {
      quotingRows: [
        makeScope({ discordMessageIds: [''], quotedReferences: quotedRef }),
        makeScope({ discordMessageIds: ['d-1', ''], quotedReferences: quotedRef }),
        makeScope({ discordMessageIds: ['d-1', 'd-2'], quotedReferences: quotedRef }),
        // Differs only in channelId.
        makeScope({
          channelId: CHANNEL_2,
          discordMessageIds: ['d-3'],
          quotedReferences: quotedRef,
        }),
        // Differs only in personalityId.
        makeScope({
          personalityId: PERSONALITY_2,
          discordMessageIds: ['d-4'],
          quotedReferences: quotedRef,
        }),
        // Differs only in personaId.
        makeScope({
          personaId: PERSONA_2,
          discordMessageIds: ['d-5'],
          quotedReferences: quotedRef,
        }),
      ],
      deletedQuotes: [{ discordMessageId: 'd-del', content: 'gone' }],
    };

    const result = await cutQuotesFromMemories(prisma, params, hooks);

    expect(result).toEqual({
      memoriesCut: 2,
      pendingsCut: 2,
      lockedSkipped: 2,
      chunkedSkipped: 2,
    });
    expect(memoryFindMany).toHaveBeenCalledTimes(4);
    expect(memoryFindMany.mock.calls[0][0].where).toMatchObject({
      personalityId: PERSONALITY_1,
      personaId: PERSONA_1,
      messageIds: { hasSome: ['d-1', 'd-2'] },
    });
    expect(memoryFindMany.mock.calls[1][0].where).toMatchObject({
      personalityId: PERSONALITY_1,
      personaId: PERSONA_1,
      messageIds: { hasSome: ['d-3'] },
    });
    expect(memoryFindMany.mock.calls[2][0].where).toMatchObject({
      personalityId: PERSONALITY_2,
      personaId: PERSONA_1,
      messageIds: { hasSome: ['d-4'] },
    });
    expect(memoryFindMany.mock.calls[3][0].where).toMatchObject({
      personalityId: PERSONALITY_1,
      personaId: PERSONA_2,
      messageIds: { hasSome: ['d-5'] },
    });
  });

  it('combines multiple history rows sharing one deleted Discord id and handles stored-only references absent from deletedQuotes', async () => {
    const { prisma } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content:
            '{user}: multi\n\n[Referenced content: copy two from other personality\n\nstored only quote]\n{assistant}: ok',
        }),
      ],
    });
    const { hooks, writeMemoryContent } = makeHooks();

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({
            quotedReferences: [
              { discordMessageId: 'd-shared', storedTexts: [] },
              { discordMessageId: 'd-stored-only', storedTexts: ['stored only quote'] },
            ],
          }),
        ],
        deletedQuotes: [
          { discordMessageId: 'd-shared', content: 'copy one' },
          { discordMessageId: 'd-shared', content: 'copy two from other personality' },
        ],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(writeMemoryContent).toHaveBeenCalledWith(MEM_1, '{user}: multi\n{assistant}: ok');
  });

  it('catches write, fact-retire, enqueue, and top-level DB errors non-fatally', async () => {
    const writeErr = new Error('write failed');
    const retireErr = new Error('retire failed');
    const enqueueErr = new Error('queue unavailable');
    const { prisma, $executeRaw } = makePrisma({
      memories: [
        makeMemory({
          id: MEM_1,
          content: '{user}: a\n\n[Referenced content: gone]\n{assistant}: b',
        }),
        makeMemory({
          id: MEM_2,
          content: '{user}: c\n\n[Referenced content: gone]\n{assistant}: d',
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        }),
      ],
    });
    $executeRaw.mockRejectedValueOnce(retireErr);
    const { hooks, writeMemoryContent, enqueueFactExtraction } = makeHooks();
    writeMemoryContent.mockRejectedValueOnce(writeErr).mockResolvedValueOnce(true);
    enqueueFactExtraction.mockRejectedValueOnce(enqueueErr);

    const result = await cutQuotesFromMemories(
      prisma,
      {
        quotingRows: [
          makeScope({ quotedReferences: [{ discordMessageId: 'd-del', storedTexts: [] }] }),
        ],
        deletedQuotes: [{ discordMessageId: 'd-del', content: 'gone' }],
      },
      hooks
    );

    expect(result.memoriesCut).toBe(1);
    expect(mockError).toHaveBeenCalledWith(
      { err: writeErr, memoryId: MEM_1, channelId: CHANNEL_1, personalityId: PERSONALITY_1 },
      'Failed to cut deleted quote from memory'
    );
    expect(mockError).toHaveBeenCalledWith(
      { err: retireErr, channelId: CHANNEL_1, personalityId: PERSONALITY_1, memoryCount: 1 },
      'Failed to retire facts for quote-cut memories'
    );
    expect(mockWarn).toHaveBeenCalledWith(
      { err: enqueueErr, channelId: CHANNEL_1, personalityId: PERSONALITY_1, memoryCount: 1 },
      'Failed to enqueue fact re-extraction for quote-cut memories'
    );

    // Top-level query error is also non-fatal.
    const failing = makePrisma();
    failing.$queryRaw.mockRejectedValueOnce(new Error('db down'));
    await expect(
      cutQuotesFromMemories(
        failing.prisma,
        {
          quotingRows: [
            makeScope({ quotedReferences: [{ discordMessageId: 'd-del', storedTexts: [] }] }),
          ],
          deletedQuotes: [{ discordMessageId: 'd-del', content: 'gone' }],
        },
        hooks
      )
    ).resolves.toEqual({
      memoriesCut: 0,
      pendingsCut: 0,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
    expect(mockError).toHaveBeenCalledWith(
      { err: expect.any(Error), scopeCount: 1 },
      'Failed to cut deleted quotes from memories (non-fatal)'
    );
  });
});
