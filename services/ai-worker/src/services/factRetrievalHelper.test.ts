import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import { MemoryRetriever } from './MemoryRetriever.js';
import type { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import { waterfallMemoryQuery } from './PgvectorChannelScoping.js';
import type { MemoryQueryOptions } from './PgvectorTypes.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { PersonaResolver } from '@tzurot/identity';
import type { DiagnosticCollector } from './DiagnosticCollector.js';
import { retrieveMemoriesAndFacts, retrieveFactsForPrompt } from './factRetrievalHelper.js';
import type { FactRetriever } from './FactRetriever.js';
import type { SimilarFact, LinkedFact } from './extraction/FactStore.js';
import type { EpisodeSupersessionMatch } from './episodeSupersession.js';
import { mapQueryResultToDocument } from '../utils/memoryUtils.js';
import { renderSplitNoteBody } from './prompt/MemoryNoteSplitRender.js';
import { FACT_BUDGET_MAX_FRACTION, selectFacts } from './factBudget.js';
import { formatSingleFact, getFactsWrapperOverheadText } from './prompt/MemoryFormatter.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const { mockConfig } = vi.hoisted(() => ({
  mockConfig: { NODE_ENV: 'test' as string, LOG_CONTENT_PREVIEWS: false },
}));
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return { ...actual, getConfig: () => mockConfig };
});

function setFlag(
  value: boolean,
  splitRenderSlugs: string[] = [],
  switches: Record<string, { condensed?: 'on' | 'off' }> = {}
): void {
  registerSystemSettings({
    get: (key: string) => {
      if (key === 'factsInPromptEnabled') {
        return value;
      }
      if (key === 'archiveSplitRenderPersonalities') {
        return splitRenderSlugs;
      }
      if (key === 'characterMemorySwitches') {
        return switches;
      }
      return undefined;
    },
  } as unknown as SystemSettingsService);
}

afterEach(() => resetSystemSettingsRegistration());

beforeEach(() => {
  mockLogger.info.mockClear();
  mockLogger.warn.mockClear();
  mockConfig.NODE_ENV = 'test';
  mockConfig.LOG_CONTENT_PREVIEWS = false;
});

function mockRetriever(): FactRetriever {
  const facts: SimilarFact[] = [
    {
      id: '1',
      statement: 'user likes tea',
      entityTags: [],
      similarity: 0.9,
      isLocked: false,
      tier: 'observed',
      personalityId: 'pers',
      personalityName: 'TestBot',
    },
  ];
  return { retrieveFacts: vi.fn().mockResolvedValue(facts) } as unknown as FactRetriever;
}

describe('retrieveFactsForPrompt (flag/scope gate)', () => {
  beforeEach(() => setFlag(true));

  it('returns [] and never queries when the flag is off (registry default)', async () => {
    setFlag(false);
    const retriever = mockRetriever();
    expect(await retrieveFactsForPrompt(retriever, 'pers', 'persona', 'q', false)).toEqual([]);
    expect(retriever.retrieveFacts).not.toHaveBeenCalled();
  });

  it('returns [] when no retriever is wired (no memory manager)', async () => {
    expect(await retrieveFactsForPrompt(undefined, 'pers', 'persona', 'q', false)).toEqual([]);
  });

  it('returns [] and never queries when personaId is undefined (LTM skipped this turn)', async () => {
    const retriever = mockRetriever();
    expect(await retrieveFactsForPrompt(retriever, 'pers', undefined, 'q', false)).toEqual([]);
    expect(retriever.retrieveFacts).not.toHaveBeenCalled();
  });

  it('queries scoped to persona×personality when flag on + retriever + personaId present', async () => {
    const retriever = mockRetriever();
    const facts = await retrieveFactsForPrompt(
      retriever,
      'pers',
      'persona',
      'what do i like?',
      false
    );
    expect(retriever.retrieveFacts).toHaveBeenCalledWith('what do i like?', 'pers', 'persona');
    expect(facts.map(f => f.statement)).toEqual(['user likes tea']);
  });

  it('logs the reserved-fact count carried on the retrieved facts', async () => {
    const facts: SimilarFact[] = [
      {
        id: '1',
        statement: 'a reserved fact',
        entityTags: [],
        similarity: 0,
        isLocked: true,
        tier: 'observed',
        reserved: true,
        personalityId: 'pers',
        personalityName: 'TestBot',
      },
      {
        id: '2',
        statement: 'a similarity-only fact',
        entityTags: [],
        similarity: 0.8,
        isLocked: false,
        tier: 'observed',
        personalityId: 'pers',
        personalityName: 'TestBot',
      },
    ];
    const retriever = {
      retrieveFacts: vi.fn().mockResolvedValue(facts),
    } as unknown as FactRetriever;

    await retrieveFactsForPrompt(retriever, 'pers', 'persona', 'q', false);

    const call = mockLogger.info.mock.calls.find(
      call => call[1] === 'Facts retrieved for prompt injection'
    );
    expect(call).toBeDefined();
    expect((call?.[0] as Record<string, unknown>).reservedFactCount).toBe(1);
    expect((call?.[0] as Record<string, unknown>).factCount).toBe(2);
  });

  it('MEM-ARCH-032: returns only the FactForPrompt fields, dropping the store-layer fields', async () => {
    const facts: SimilarFact[] = [
      {
        id: '1',
        statement: 'user likes tea',
        entityTags: ['x'],
        similarity: 0.9,
        isLocked: true,
        tier: 'corrected',
        reserved: true,
        personalityId: 'pers',
        personalityName: 'TestBot',
      },
    ];
    const retriever = {
      retrieveFacts: vi.fn().mockResolvedValue(facts),
    } as unknown as FactRetriever;

    const result = await retrieveFactsForPrompt(retriever, 'pers', 'persona', 'q', false);

    expect(result).toEqual([
      { id: '1', statement: 'user likes tea', personalityId: 'pers', personalityName: 'TestBot' },
    ]);
    const call = mockLogger.info.mock.calls.find(
      call => call[1] === 'Facts retrieved for prompt injection'
    );
    expect((call?.[0] as Record<string, unknown>).reservedFactCount).toBe(1);
  });

  it('shareLtmAcrossPersonalities drops the personality filter — parity with episode retrieval', async () => {
    const retriever = mockRetriever();
    await retrieveFactsForPrompt(retriever, 'pers', 'persona', 'q', true);
    // null personality = all of the persona's characters, matching
    // MemoryRetriever's widening under the same flag.
    expect(retriever.retrieveFacts).toHaveBeenCalledWith('q', null, 'persona');
  });

  it('reads the factsInPromptEnabled kill switch exactly ONCE per call', async () => {
    let flagReads = 0;
    registerSystemSettings({
      get: (key: string) => {
        if (key === 'factsInPromptEnabled') {
          flagReads += 1;
          return true;
        }
        return undefined;
      },
    } as unknown as SystemSettingsService);
    const retriever = mockRetriever();

    await retrieveFactsForPrompt(retriever, 'pers', 'persona', 'q', false);

    expect(retriever.retrieveFacts).toHaveBeenCalledTimes(1);
    expect(flagReads).toBe(1);
  });
});

describe('retrieveMemoriesAndFacts (Step-3 wiring)', () => {
  // Runs the REAL combined function — the RAG service suite mocks it with a
  // delegating stand-in, so this is where the actual wiring is pinned.
  it('threads the retriever result personaId into the fact gate and merges facts', async () => {
    setFlag(true);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [{ pageContent: 'm1', metadata: {} }],
        freshModeEnabled: true,
        personaId: 'persona-7',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([{ statement: 'likes tea' }]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };
    const diagnosticCollector = {
      markMemoryRetrievalStart: vi.fn(),
    } as unknown as DiagnosticCollector;

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1' } as never,
      searchQuery: 'tea preferences',
      context: { userId: 'u1' } as never,
      configOverrides: { shareLtmAcrossPersonalities: true } as never,
      diagnosticCollector,
    });

    expect(diagnosticCollector.markMemoryRetrievalStart).toHaveBeenCalledTimes(1);
    expect(memoryRetriever.retrieveRelevantMemories).toHaveBeenCalledWith(
      { id: 'personality-1' },
      'tea preferences',
      { userId: 'u1' },
      { shareLtmAcrossPersonalities: true },
      { limitOverride: 30, recordRetrieval: false }
    );
    // shared scope → personality filter drops (null), personaId from retrieval
    expect(factRetriever.retrieveFacts).toHaveBeenCalledWith('tea preferences', null, 'persona-7');
    expect(result.memories).toHaveLength(1);
    expect(result.freshModeEnabled).toBe(true);
    expect(result.facts).toEqual([{ statement: 'likes tea' }]);
  });

  it('returns empty facts when the retrieval resolved no personaId (LTM skipped)', async () => {
    setFlag(true);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [],
        freshModeEnabled: false,
        // personaId undefined — incognito/focus/no-persona turn
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn(),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(factRetriever.retrieveFacts).not.toHaveBeenCalled();
    expect(result.facts).toEqual([]);
  });

  it('reads the factsInPromptEnabled kill switch exactly ONCE per turn', async () => {
    // The flag is captured once at the top of the turn and threaded to both
    // retrieval paths — if a path re-reads the registry, a mid-turn setting
    // flip could make the gate disagree with the retrieval it gated.
    let flagReads = 0;
    registerSystemSettings({
      get: (key: string) => {
        if (key === 'factsInPromptEnabled') {
          flagReads += 1;
          return true;
        }
        if (key === 'characterMemorySwitches') {
          return {};
        }
        if (key === 'archiveSplitRenderPersonalities') {
          return [];
        }
        return undefined;
      },
    } as unknown as SystemSettingsService);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [{ pageContent: 'm1', metadata: {} }],
        freshModeEnabled: false,
        personaId: 'persona-7',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([{ statement: 'likes tea' }]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1' } as never,
      searchQuery: 'q',
      context: { userId: 'u1' } as never,
      configOverrides: undefined,
      diagnosticCollector: undefined,
    });

    expect(result.facts).toEqual([{ statement: 'likes tea' }]);
    expect(flagReads).toBe(1);
  });

  it('places chunk-group siblings next to their head when the fact retriever is inactive (memoryLimit 0)', async () => {
    setFlag(true);
    // Sibling expansion appends fetched siblings at the list tail; without the
    // supersession pass (inactive here) nothing else normalizes placement.
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [
          { pageContent: 'c1', metadata: { id: 'c1', chunkGroupId: 'grp-1' } },
          { pageContent: 'm2', metadata: { id: 'm2' } },
          { pageContent: 'c2', metadata: { id: 'c2', chunkGroupId: 'grp-1' } },
        ],
        freshModeEnabled: false,
        personaId: 'persona-7',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    // memoryLimit 0 deactivates the fact retriever for the turn — the shape
    // mirrored from the clean-turn placement test in episodeSupersession.test.ts.
    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1' } as never,
      searchQuery: 'q',
      context: { userId: 'u1' } as never,
      configOverrides: { memoryLimit: 0 } as never,
    });

    expect(factRetriever.retrieveEpisodeSupersessions).not.toHaveBeenCalled();
    // The same note set survives (no trim — this path did no over-fetch), but
    // grp-1's sibling lands next to its head instead of stranded at the tail.
    expect(result.memories.map(d => d.metadata?.id)).toEqual(['c1', 'c2', 'm2']);
  });

  it('places chunk-group siblings next to their head when no fact retriever is wired (factRetriever undefined)', async () => {
    setFlag(true);
    // The production shape of the inactive-retriever turn: no memory manager,
    // so createFactRetriever returned undefined. No retriever exists to attempt
    // the supersession lookup, so the sibling-placement normalization must run
    // on its own.
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [
          { pageContent: 'c1', metadata: { id: 'c1', chunkGroupId: 'grp-1' } },
          { pageContent: 'm2', metadata: { id: 'm2' } },
          { pageContent: 'c2', metadata: { id: 'c2', chunkGroupId: 'grp-1' } },
        ],
        freshModeEnabled: false,
        personaId: 'persona-7',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: undefined,
      personality: { id: 'personality-1' } as never,
      searchQuery: 'q',
      context: { userId: 'u1' } as never,
      configOverrides: undefined,
    });

    // The same note set survives (no trim — this path did no over-fetch), and
    // grp-1's sibling lands next to its head instead of stranded at the tail.
    expect(result.memories.map(d => d.metadata?.id)).toEqual(['c1', 'c2', 'm2']);
  });

  describe('Memory search query logging', () => {
    const searchQuery = 'a distinctive search query for the log-preview pin';

    function memoryRetrievedFields(): Record<string, unknown> {
      const call = mockLogger.info.mock.calls.find(call => call[1] === 'Memory search query');
      expect(call).toBeDefined();
      return call?.[0] as Record<string, unknown>;
    }

    beforeEach(() => {
      setFlag(true);
    });

    it('omits the query preview by default, keeping the always-on length', async () => {
      const memoryRetriever = {
        retrieveRelevantMemories: vi.fn().mockResolvedValue({
          memories: [],
          freshModeEnabled: false,
        }),
      } as unknown as MemoryRetriever;

      await retrieveMemoriesAndFacts({
        memoryRetriever,
        factRetriever: { retrieveFacts: vi.fn() } as never,
        personality: { id: 'personality-1' } as never,
        searchQuery,
        context: {} as never,
        configOverrides: undefined,
      });

      const fields = memoryRetrievedFields();
      expect(fields.queryPreview).toBeUndefined();
      expect(fields.queryLength).toBe(searchQuery.length);
      expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain(searchQuery);
    });

    it('includes the query preview when content previews are enabled', async () => {
      mockConfig.NODE_ENV = 'development';
      mockConfig.LOG_CONTENT_PREVIEWS = true;
      const memoryRetriever = {
        retrieveRelevantMemories: vi.fn().mockResolvedValue({
          memories: [],
          freshModeEnabled: false,
        }),
      } as unknown as MemoryRetriever;

      await retrieveMemoriesAndFacts({
        memoryRetriever,
        factRetriever: { retrieveFacts: vi.fn() } as never,
        personality: { id: 'personality-1' } as never,
        searchQuery,
        context: {} as never,
        configOverrides: undefined,
      });

      const fields = memoryRetrievedFields();
      expect(fields.queryPreview).toBe(searchQuery);
    });
  });
});

describe('retrieveMemoriesAndFacts — archive split-render stamping (A3)', () => {
  function memoryRetrieverWith(
    memories: { pageContent: string; metadata: Record<string, unknown> }[]
  ) {
    return {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories,
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
  }

  // @spec MEM-ARCH-010 — kill-switch read: per turn, by personality slug
  it('MEM-ARCH-010: stamps every retrieved doc with archiveRender when the personality slug is listed', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1' } },
      { pageContent: 'm2', metadata: { id: 'mem-2' } },
    ]);
    const linked: LinkedFact[] = [
      { id: 'f-1', statement: 'likes tea', salience: 0.9, sourceMemoryIds: ['mem-1'] },
    ];
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue(linked),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(factRetriever.retrieveLinkedFacts).toHaveBeenCalledWith(
      ['mem-1', 'mem-2'],
      'personality-1'
    );
    expect(result.memories[0]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [{ id: 'f-1', statement: 'likes tea', salience: 0.9 }],
    });
    expect(result.memories[1]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [],
    });
  });

  // @spec MEM-ARCH-007 — a fact linked to several retrieved memories renders in at most one note
  it('MEM-ARCH-007: a fact linked to two retrieved memories is attributed to the more relevant one only', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1' } },
      { pageContent: 'm2', metadata: { id: 'mem-2' } },
    ]);
    const linked: LinkedFact[] = [
      { id: 'f-1', statement: 'likes tea', salience: 0.9, sourceMemoryIds: ['mem-1', 'mem-2'] },
    ];
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue(linked),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [{ id: 'f-1', statement: 'likes tea', salience: 0.9 }],
    });
    expect(result.memories[1]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [],
    });
  });

  // @spec MEM-ARCH-001 — verbatim mode is byte-identical when the slug is not listed
  it('MEM-ARCH-001: stamps nothing when the personality slug is not listed (verbatim mode)', async () => {
    setFlag(true, ['other-slug']);
    const memoryRetriever = memoryRetrieverWith([{ pageContent: 'm1', metadata: { id: 'mem-1' } }]);
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn(),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(factRetriever.retrieveLinkedFacts).not.toHaveBeenCalled();
    expect(result.memories[0]?.metadata).toEqual({ id: 'mem-1' });
    expect('archiveRender' in (result.memories[0]?.metadata ?? {})).toBe(false);
  });
  // @spec MEM-ARCH-010 — the explicit per-character choice, looked up by the responder's id
  it.each([
    { choice: 'on' as const, listed: [] as string[], stamped: true },
    { choice: 'off' as const, listed: ['nova'], stamped: false },
  ])(
    'MEM-ARCH-010: an explicit condensed $choice for the responder id beats the slug list',
    async ({ choice, listed, stamped }) => {
      setFlag(true, listed, { 'personality-1': { condensed: choice } });
      const memoryRetriever = memoryRetrieverWith([
        { pageContent: 'm1', metadata: { id: 'mem-1' } },
      ]);

      const result = await retrieveMemoriesAndFacts({
        memoryRetriever,
        factRetriever: undefined,
        personality: { id: 'personality-1', slug: 'nova' } as never,
        searchQuery: 'q',
        context: {} as never,
        configOverrides: undefined,
      });

      expect(result.memories[0]?.metadata?.archiveRender !== undefined).toBe(stamped);
    }
  );

  it('splits with linkedFacts: [] when no factRetriever is wired', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([{ pageContent: 'm1', metadata: { id: 'mem-1' } }]);

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: undefined,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toEqual({ mode: 'split', linkedFacts: [] });
  });

  // @spec MEM-ARCH-011 — a linked-facts fetch failure degrades to no facts, never to verbatim
  it('MEM-ARCH-011: stays in split mode with linkedFacts: [] when the retriever already degraded the fetch failure (see FactRetriever.test.ts for the fail-soft boundary itself)', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([{ pageContent: 'm1', metadata: { id: 'mem-1' } }]);
    // FactRetriever.retrieveLinkedFacts is itself the fail-soft boundary
    // (pinned in FactRetriever.test.ts): a query failure there resolves to
    // [] rather than rejecting. Mirroring that contract here confirms the
    // caller stays in split mode — never verbatim — on the degraded result.
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toEqual({ mode: 'split', linkedFacts: [] });
  });
});

describe('retrieveMemoriesAndFacts — archive summary render + lazy enqueue (B2)', () => {
  function memoryRetrieverWith(
    memories: { pageContent: string; metadata: Record<string, unknown> }[]
  ) {
    return {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories,
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
  }

  function noopFactRetriever() {
    return {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };
  }

  it('enqueues by the explicit condensed choice for the character id, not by the slug list', async () => {
    const trigger = { enqueue: vi.fn().mockResolvedValue(undefined) };
    const run = () =>
      retrieveMemoriesAndFacts({
        memoryRetriever: memoryRetrieverWith([
          { pageContent: 'm1', metadata: { id: 'mem-1', summaryRefreshEligible: true } },
        ]),
        factRetriever: noopFactRetriever() as never,
        archiveSummaryTrigger: trigger as never,
        personality: { id: 'personality-1', slug: 'nova' } as never,
        searchQuery: 'q',
        context: {} as never,
        configOverrides: undefined,
      });

    setFlag(true, ['nova'], { 'personality-1': { condensed: 'off' } });
    await run();
    expect(trigger.enqueue).not.toHaveBeenCalled();

    setFlag(true, [], { 'personality-1': { condensed: 'on' } });
    await run();
    expect(trigger.enqueue).toHaveBeenCalledWith({
      memoryId: 'mem-1',
      personalityId: 'personality-1',
      reason: 'retrieval',
    });
  });

  it('MEM-ARCH-021: carries a stored summary into archiveRender and renders no linked facts for that note', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', assistantSummary: 'A neutral summary.' } },
    ]);
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi
        .fn()
        .mockResolvedValue([
          { id: 'f-1', statement: 'likes tea', salience: 0.9, sourceMemoryIds: ['mem-1'] },
        ]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [],
      assistantSummary: 'A neutral summary.',
    });
  });

  it('wiring: a failed row with stored text through mapQueryResultToDocument, retrieveMemoriesAndFacts, and renderSplitNoteBody produces the summary with no linked-facts section and no excerpt', async () => {
    setFlag(true, ['nova']);
    const mappedDoc = mapQueryResultToDocument({
      id: 'mem-failed-summary',
      content:
        '{user}: how is my knee plan?\n{assistant}: verbatim assistant reply that must not appear as an excerpt',
      persona_id: 'persona-1',
      persona_name: 'Alice',
      owner_username: 'aliceuser',
      personality_id: 'personality-1',
      personality_name: 'Nova',
      session_id: null,
      canon_scope: 'personal',
      summary_type: null,
      channel_id: null,
      guild_id: null,
      message_ids: null,
      senders: null,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      distance: 0.1,
      chunk_group_id: null,
      chunk_index: null,
      total_chunks: null,
      assistant_summary: 'Nova reviewed the knee stretches with Alice.',
      summary_status: 'failed',
      summary_prompt_version: 1,
    });
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [mappedDoc],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue([
        {
          id: 'f-1',
          statement: 'Alice does knee stretches',
          salience: 0.9,
          sourceMemoryIds: ['mem-failed-summary'],
        },
      ]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };
    const trigger = { enqueue: vi.fn().mockResolvedValue(undefined) };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'knee plan',
      context: {} as never,
      configOverrides: undefined,
      archiveSummaryTrigger: trigger as never,
    });

    const doc = result.memories[0];
    expect(doc).toBeDefined();
    const rendered = renderSplitNoteBody(doc!);
    expect(rendered.usedSummary).toBe(true);
    expect(rendered.usedExcerpt).toBe(false);
    expect(rendered.body).toBe(
      'Alice: how is my knee plan?\nNova: Nova reviewed the knee stretches with Alice.'
    );
    expect(rendered.body).not.toContain('Recorded about this exchange');
    expect(rendered.body).not.toContain('Alice does knee stretches');
    expect(rendered.body).not.toContain('verbatim assistant reply');
    expect(trigger.enqueue).toHaveBeenCalledWith({
      memoryId: 'mem-failed-summary',
      personalityId: 'personality-1',
      reason: 'retrieval',
    });
  });

  it('MEM-ARCH-026: a fact linked to a summarized memory is not attributed to it and flows to the next unsummarized memory that links it', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', assistantSummary: 'A neutral summary.' } },
      { pageContent: 'm2', metadata: { id: 'mem-2' } },
    ]);
    const linked: LinkedFact[] = [
      { id: 'f-1', statement: 'likes tea', salience: 0.9, sourceMemoryIds: ['mem-1', 'mem-2'] },
    ];
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue(linked),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [],
      assistantSummary: 'A neutral summary.',
    });
    expect(result.memories[1]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [{ id: 'f-1', statement: 'likes tea', salience: 0.9 }],
    });
  });

  it('MEM-ARCH-026: a fact linked ONLY to a summarized memory is attributed to no note', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', assistantSummary: 'A neutral summary.' } },
      { pageContent: 'm2', metadata: { id: 'mem-2' } },
    ]);
    const linked: LinkedFact[] = [
      { id: 'f-1', statement: 'likes tea', salience: 0.9, sourceMemoryIds: ['mem-1'] },
    ];
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue(linked),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      linkedFacts: [],
      assistantSummary: 'A neutral summary.',
    });
    expect(result.memories[1]?.metadata?.archiveRender).toEqual({ mode: 'split', linkedFacts: [] });
  });

  it("MEM-ARCH-022: enqueues every refresh-eligible doc with reason 'retrieval'", async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', summaryRefreshEligible: true } },
      { pageContent: 'm2', metadata: { id: 'mem-2', summaryRefreshEligible: true } },
    ]);
    const factRetriever = noopFactRetriever();
    const trigger = { enqueue: vi.fn().mockResolvedValue(undefined) };

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
      archiveSummaryTrigger: trigger as never,
    });

    expect(trigger.enqueue).toHaveBeenCalledWith({
      memoryId: 'mem-1',
      personalityId: 'personality-1',
      reason: 'retrieval',
    });
    expect(trigger.enqueue).toHaveBeenCalledWith({
      memoryId: 'mem-2',
      personalityId: 'personality-1',
      reason: 'retrieval',
    });
    expect(trigger.enqueue).toHaveBeenCalledTimes(2);
  });

  it('MEM-ARCH-022: enqueues nothing for docs without the eligibility flag', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([{ pageContent: 'm1', metadata: { id: 'mem-1' } }]);
    const factRetriever = noopFactRetriever();
    const trigger = { enqueue: vi.fn().mockResolvedValue(undefined) };

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
      archiveSummaryTrigger: trigger as never,
    });

    expect(trigger.enqueue).not.toHaveBeenCalled();
  });

  it('MEM-ARCH-022: enqueues nothing in verbatim mode', async () => {
    setFlag(true, ['other-slug']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', summaryRefreshEligible: true } },
    ]);
    const factRetriever = noopFactRetriever();
    const trigger = { enqueue: vi.fn().mockResolvedValue(undefined) };

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
      archiveSummaryTrigger: trigger as never,
    });

    expect(trigger.enqueue).not.toHaveBeenCalled();
  });

  it('MEM-ARCH-022: does not await the enqueue', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', summaryRefreshEligible: true } },
    ]);
    const factRetriever = noopFactRetriever();
    // A never-resolving promise: if the call were awaited, this test would hang.
    const trigger = { enqueue: vi.fn(() => new Promise(() => {})) };

    await expect(
      retrieveMemoriesAndFacts({
        memoryRetriever,
        factRetriever: factRetriever as never,
        personality: { id: 'personality-1', slug: 'nova' } as never,
        searchQuery: 'q',
        context: {} as never,
        configOverrides: undefined,
        archiveSummaryTrigger: trigger as never,
      })
    ).resolves.toBeDefined();
    expect(trigger.enqueue).toHaveBeenCalledTimes(1);
  });

  it('MEM-ARCH-022: an enqueue rejection never propagates', async () => {
    setFlag(true, ['nova']);
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', summaryRefreshEligible: true } },
    ]);
    const factRetriever = noopFactRetriever();
    const trigger = { enqueue: vi.fn().mockRejectedValue(new Error('boom')) };

    await expect(
      retrieveMemoriesAndFacts({
        memoryRetriever,
        factRetriever: factRetriever as never,
        personality: { id: 'personality-1', slug: 'nova' } as never,
        searchQuery: 'q',
        context: {} as never,
        configOverrides: undefined,
        archiveSummaryTrigger: trigger as never,
      })
    ).resolves.toBeDefined();
  });
});

describe('retrieveMemoriesAndFacts — cross-personality shared-LTM notes (MEM-ARCH-031)', () => {
  function memoryRetrieverWith(
    memories: { pageContent: string; metadata: Record<string, unknown> }[]
  ) {
    return {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories,
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
  }

  it('MEM-ARCH-031: stamps a foreign doc split with foreign: true even when the slug is NOT listed', async () => {
    setFlag(true, ['other-slug']); // 'nova' is NOT listed
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'own', metadata: { id: 'mem-own', personalityId: 'personality-1' } },
      {
        pageContent: 'foreign',
        metadata: { id: 'mem-foreign', personalityId: 'personality-2', personalityName: 'Emily' },
      },
    ]);
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toBeUndefined();
    expect(result.memories[1]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      foreign: true,
      linkedFacts: [],
    });
  });

  it('MEM-ARCH-031: links no facts to a foreign doc and never queries linked facts for it', async () => {
    setFlag(true, ['nova']); // listed
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'own', metadata: { id: 'mem-own', personalityId: 'personality-1' } },
      { pageContent: 'foreign', metadata: { id: 'mem-foreign', personalityId: 'personality-2' } },
    ]);
    const linked: LinkedFact[] = [
      {
        id: 'f-1',
        statement: 'a fact about the foreign note',
        salience: 0.9,
        sourceMemoryIds: ['mem-foreign'],
      },
    ];
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue(linked),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(factRetriever.retrieveLinkedFacts).toHaveBeenCalledWith(['mem-own'], 'personality-1');
    expect(result.memories[1]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      foreign: true,
      linkedFacts: [],
    });
  });

  it('MEM-ARCH-031: never enqueues a summary refresh for a foreign doc', async () => {
    setFlag(true, ['nova']); // listed
    const memoryRetriever = memoryRetrieverWith([
      {
        pageContent: 'own',
        metadata: { id: 'mem-own', personalityId: 'personality-1', summaryRefreshEligible: true },
      },
      {
        pageContent: 'foreign',
        metadata: {
          id: 'mem-foreign',
          personalityId: 'personality-2',
          summaryRefreshEligible: true,
        },
      },
    ]);
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };
    const trigger = { enqueue: vi.fn().mockResolvedValue(undefined) };

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
      archiveSummaryTrigger: trigger as never,
    });

    expect(trigger.enqueue).toHaveBeenCalledTimes(1);
    expect(trigger.enqueue).toHaveBeenCalledWith({
      memoryId: 'mem-own',
      personalityId: 'personality-1',
      reason: 'retrieval',
    });
  });

  it("MEM-ARCH-031: carries a foreign doc's stored summary into archiveRender", async () => {
    setFlag(true, ['other-slug']); // unlisted — foreign stamping is independent of the allowlist
    const memoryRetriever = memoryRetrieverWith([
      {
        pageContent: 'foreign',
        metadata: {
          id: 'mem-foreign',
          personalityId: 'personality-2',
          assistantSummary: 'A neutral summary.',
        },
      },
    ]);
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn(),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toEqual({
      mode: 'split',
      foreign: true,
      linkedFacts: [],
      assistantSummary: 'A neutral summary.',
    });
  });

  it('MEM-ARCH-031: treats a doc with no personalityId as own', async () => {
    setFlag(true, ['other-slug']); // unlisted
    const memoryRetriever = memoryRetrieverWith([{ pageContent: 'm1', metadata: { id: 'mem-1' } }]);
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn(),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toBeUndefined();
    expect(factRetriever.retrieveLinkedFacts).not.toHaveBeenCalled();
  });

  // @spec MEM-ARCH-001 — the guarantee still holds when the doc is own AND the slug is unlisted
  it('MEM-ARCH-031: stamps nothing when the slug is unlisted and no doc is foreign', async () => {
    setFlag(true, ['other-slug']); // unlisted
    const memoryRetriever = memoryRetrieverWith([
      { pageContent: 'm1', metadata: { id: 'mem-1', personalityId: 'personality-1' } },
    ]);
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveLinkedFacts: vi.fn(),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: undefined,
    });

    expect(result.memories[0]?.metadata?.archiveRender).toBeUndefined();
    expect(factRetriever.retrieveLinkedFacts).not.toHaveBeenCalled();
  });
});

describe('retrieveMemoriesAndFacts — episode supersession filtering', () => {
  const MEM_FORGOTTEN = '11111111-1111-4111-8111-111111111101';
  const MEM_DROPPED = '11111111-1111-4111-8111-111111111102';
  const MEM_CLEAN_1 = '11111111-1111-4111-8111-111111111103';
  const MEM_CLEAN_2 = '11111111-1111-4111-8111-111111111104';
  const MEM_TAIL = '11111111-1111-4111-8111-111111111105';

  it('over-fetches with deferred stamp, excludes forgotten, drops/backfills superseded, stamps only surviving IDs, and skips archive stamping on dropped rows', async () => {
    setFlag(true, ['nova']);
    const memories = [
      {
        pageContent: 'secret forgotten memory',
        metadata: { id: MEM_FORGOTTEN, score: 0.92, summaryRefreshEligible: true },
      },
      {
        pageContent: 'old Monster drink episode',
        metadata: { id: MEM_DROPPED, score: 0.64, summaryRefreshEligible: true }, // 0.64 - 0.20 = 0.44 < 0.50 -> dropped
      },
      {
        pageContent: 'clean memory 1',
        metadata: { id: MEM_CLEAN_1, score: 0.62, summaryRefreshEligible: true },
      },
      {
        pageContent: 'clean backfill memory 2',
        metadata: { id: MEM_CLEAN_2, score: 0.58, summaryRefreshEligible: true },
      },
      {
        pageContent: 'over-fetch tail memory',
        metadata: { id: MEM_TAIL, score: 0.55, summaryRefreshEligible: true },
      },
    ];
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories,
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const matches: EpisodeSupersessionMatch[] = [
      {
        memoryId: MEM_FORGOTTEN,
        status: 'forgotten',
        matchSimilarity: 0.85,
        activeReplacement: null,
      },
      {
        memoryId: MEM_DROPPED,
        status: 'superseded',
        matchSimilarity: 0.78,
        activeReplacement: {
          id: 'fact-quit-monster',
          statement: '{user} quit drinking Monster energy drinks',
          personalityId: 'personality-1',
          personalityName: 'Nova',
        },
      },
    ];
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([
        {
          id: 'fact-reserved',
          statement: '{user} prefers tea',
          entityTags: [],
          similarity: 0,
          isLocked: true,
          tier: 'observed',
          reserved: true,
          personalityId: 'personality-1',
          personalityName: 'Nova',
        },
      ]),
      retrieveLinkedFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue(matches),
    };
    const trigger = { enqueue: vi.fn().mockResolvedValue(undefined) };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'energy drinks',
      context: {} as never,
      configOverrides: { memoryLimit: 2, memoryScoreThreshold: 0.5 } as never,
      archiveSummaryTrigger: trigger as never,
    });

    // Over-fetch limit = ceil(2 * 1.5) = 3, with recordRetrieval: false
    expect(memoryRetriever.retrieveRelevantMemories).toHaveBeenCalledWith(
      { id: 'personality-1', slug: 'nova' },
      'energy drinks',
      {},
      { memoryLimit: 2, memoryScoreThreshold: 0.5 },
      { limitOverride: 3, recordRetrieval: false }
    );
    expect(factRetriever.retrieveEpisodeSupersessions).toHaveBeenCalledWith(
      [MEM_FORGOTTEN, MEM_DROPPED, MEM_CLEAN_1, MEM_CLEAN_2, MEM_TAIL],
      'persona-1',
      'personality-1'
    );

    // Only surviving clean memories remain, stamped once post-trim
    expect(result.memories.map(m => m.metadata?.id)).toEqual([MEM_CLEAN_1, MEM_CLEAN_2]);
    expect(memoryRetriever.stampRetrievedMemories).toHaveBeenCalledTimes(1);
    expect(memoryRetriever.stampRetrievedMemories).toHaveBeenCalledWith(result.memories);

    // stampArchiveRenderMode only saw surviving memories (forgotten/dropped/tail never queried or enqueued)
    expect(factRetriever.retrieveLinkedFacts).toHaveBeenCalledWith(
      [MEM_CLEAN_1, MEM_CLEAN_2],
      'personality-1'
    );
    expect(trigger.enqueue).toHaveBeenCalledTimes(2);
    expect(trigger.enqueue).toHaveBeenCalledWith({
      memoryId: MEM_CLEAN_1,
      personalityId: 'personality-1',
      reason: 'retrieval',
    });
    expect(trigger.enqueue).toHaveBeenCalledWith({
      memoryId: MEM_CLEAN_2,
      personalityId: 'personality-1',
      reason: 'retrieval',
    });

    // Surfaced replacement from dropped top-2 episode is merged into facts after reserved fact
    expect(result.facts.map(f => f.id)).toEqual(['fact-reserved', 'fact-quit-monster']);

    // Counts-only log: no fact statement or memory content leaked
    const serializedLogs = JSON.stringify(mockLogger.info.mock.calls);
    expect(serializedLogs).not.toContain('quit drinking Monster');
    expect(serializedLogs).not.toContain('secret forgotten memory');
  });

  it('trims back to effectiveMemoryLimit and stamps even when supersession lookup returns [] (fail-soft)', async () => {
    setFlag(true);
    const memories = [
      { pageContent: 'm1', metadata: { id: MEM_CLEAN_1, score: 0.9 } },
      { pageContent: 'm2', metadata: { id: MEM_CLEAN_2, score: 0.8 } },
      { pageContent: 'm3', metadata: { id: MEM_TAIL, score: 0.7 } },
    ];
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories,
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: { memoryLimit: 2 } as never,
    });

    expect(result.memories.map(m => m.metadata?.id)).toEqual([MEM_CLEAN_1, MEM_CLEAN_2]);
    expect(memoryRetriever.stampRetrievedMemories).toHaveBeenCalledWith(result.memories);
  });

  it('does NOT merge surfacedReplacements into facts when factsInPromptEnabled is false', async () => {
    setFlag(false);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [{ pageContent: 'old note', metadata: { id: MEM_CLEAN_1, score: 0.85 } }],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn(),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([
        {
          memoryId: MEM_CLEAN_1,
          status: 'superseded',
          matchSimilarity: 0.75,
          activeReplacement: {
            id: 'fact-rep',
            statement: '{user} moved to Denver',
            personalityId: 'personality-1',
            personalityName: 'Nova',
          },
        },
      ]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: { memoryLimit: 5, memoryScoreThreshold: 0.5 } as never,
    });

    expect(result.facts).toEqual([]);
    expect(result.memories[0]?.metadata?.supersession?.superseded).toBe(true);
  });

  it('excludes forgotten and demotes superseded episodes with replacements: [] and no merged facts when factsInPromptEnabled is false', async () => {
    setFlag(false);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [
          { pageContent: 'forgotten note', metadata: { id: MEM_FORGOTTEN, score: 0.95 } },
          { pageContent: 'dropped note', metadata: { id: MEM_DROPPED, score: 0.64 } },
          { pageContent: 'surviving stale note', metadata: { id: MEM_CLEAN_1, score: 0.85 } },
          { pageContent: 'clean note', metadata: { id: MEM_CLEAN_2, score: 0.72 } },
        ],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn(),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([
        {
          memoryId: MEM_FORGOTTEN,
          status: 'forgotten',
          matchSimilarity: 0.9,
          activeReplacement: null,
        },
        {
          memoryId: MEM_DROPPED,
          status: 'superseded',
          matchSimilarity: 0.8,
          activeReplacement: {
            id: 'fact-dropped-rep',
            statement: '{user} quit soda',
            personalityId: 'personality-1',
            personalityName: 'Nova',
          },
        },
        {
          memoryId: MEM_CLEAN_1,
          status: 'superseded',
          matchSimilarity: 0.75,
          activeReplacement: {
            id: 'fact-surviving-rep',
            statement: '{user} moved to Denver',
            personalityId: 'personality-1',
            personalityName: 'Nova',
          },
        },
      ]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: { memoryLimit: 5, memoryScoreThreshold: 0.5 } as never,
    });

    expect(result.facts).toEqual([]);
    expect(factRetriever.retrieveFacts).not.toHaveBeenCalled();
    expect(result.memories.map(m => m.metadata?.id)).toEqual([MEM_CLEAN_2, MEM_CLEAN_1]);
    expect(result.memories[1]?.metadata?.score).toBeCloseTo(0.65, 5);
    expect(result.memories[1]?.metadata?.supersession).toEqual({
      superseded: true,
      originalScore: 0.85,
      replacements: [],
    });
  });

  it('passes null personalityId to retrieveEpisodeSupersessions when shareLtmAcrossPersonalities is true', async () => {
    setFlag(true);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [{ pageContent: 'm1', metadata: { id: MEM_CLEAN_1, score: 0.9 } }],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: { shareLtmAcrossPersonalities: true } as never,
    });

    expect(factRetriever.retrieveEpisodeSupersessions).toHaveBeenCalledWith(
      [MEM_CLEAN_1],
      'persona-1',
      null
    );
  });

  it('pre-filters non-UUID memory IDs before supersession lookup and logs a counts-only warning', async () => {
    setFlag(true);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [
          { pageContent: 'valid', metadata: { id: MEM_CLEAN_1, score: 0.9 } },
          { pageContent: 'bad-1', metadata: { id: 'not-a-uuid-secret-token', score: 0.85 } },
          { pageContent: 'bad-2', metadata: { id: 'legacy-123', score: 0.8 } },
        ],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: { memoryLimit: 5 } as never,
    });

    expect(factRetriever.retrieveEpisodeSupersessions).toHaveBeenCalledWith(
      [MEM_CLEAN_1],
      'persona-1',
      'personality-1'
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { personalityId: 'personality-1', skippedNonUuidCount: 2 },
      'Skipping non-UUID memory IDs in supersession lookup'
    );
    const serializedWarns = JSON.stringify(mockLogger.warn.mock.calls);
    expect(serializedWarns).not.toContain('not-a-uuid-secret-token');
    expect(serializedWarns).not.toContain('legacy-123');
  });

  it('skips retrieveEpisodeSupersessions entirely when all retrieved memory IDs are non-UUID', async () => {
    setFlag(true);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [{ pageContent: 'bad', metadata: { id: 'synthetic-1', score: 0.9 } }],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: { memoryLimit: 5 } as never,
    });

    expect(factRetriever.retrieveEpisodeSupersessions).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { personalityId: 'personality-1', skippedNonUuidCount: 1 },
      'Skipping non-UUID memory IDs in supersession lookup'
    );
  });

  it('preserves the exact 5:5 channel:global waterfall split on zero-match clean turns despite over-fetch', async () => {
    setFlag(true);
    const channelId = '123456789012345678';
    const makeChannelUuid = (i: number): string =>
      `22222222-2222-4222-8222-2222222222${String(i).padStart(2, '0')}`;
    const makeGlobalUuid = (i: number): string =>
      `33333333-3333-4333-8333-3333333333${String(i).padStart(2, '0')}`;

    const mockQueryFn = vi.fn(async (_q: string, options: MemoryQueryOptions) => {
      const limit = options.limit ?? 10;
      if (options.channelIds !== undefined && options.channelIds.length > 0) {
        return Array.from({ length: limit }, (_, i) => ({
          pageContent: `channel-${i}`,
          metadata: { id: makeChannelUuid(i), score: 0.7 - i * 0.01 },
        }));
      }
      return Array.from({ length: limit }, (_, i) => ({
        pageContent: `global-${i}`,
        metadata: { id: makeGlobalUuid(i), score: 0.9 - i * 0.01 },
      }));
    });
    const memoryManager = {
      queryMemories: mockQueryFn,
      queryMemoriesWithChannelScoping: vi.fn((q: string, o: MemoryQueryOptions) =>
        waterfallMemoryQuery(mockQueryFn, q, o)
      ),
      stampRetrievedMemories: vi.fn(),
    } as unknown as PgvectorMemoryAdapter;
    const personaResolver = {
      resolveForMemory: vi.fn().mockResolvedValue({ personaId: 'persona-1' }),
    } as unknown as PersonaResolver;
    const realMemoryRetriever = new MemoryRetriever(
      {} as PrismaClient,
      memoryManager,
      personaResolver
    );
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever: realMemoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', name: 'Nova', slug: 'nova' } as never,
      searchQuery: 'what happened in #general?',
      context: {
        userId: 'discord-user-1',
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        referencedChannels: [{ channelId, channelName: '#general' }],
      } as never,
      configOverrides: { memoryLimit: 10, memoryScoreThreshold: 0.5 } as never,
    });

    expect(result.memories).toHaveLength(10);
    expect(result.memories.map(m => m.pageContent)).toEqual([
      'channel-0',
      'channel-1',
      'channel-2',
      'channel-3',
      'channel-4',
      'global-0',
      'global-1',
      'global-2',
      'global-3',
      'global-4',
    ]);
  });

  it('calls retrieveRelevantMemories with 4 args (no over-fetch) when factRetriever is undefined', async () => {
    setFlag(true);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [{ pageContent: 'm1', metadata: { id: 'mem-1', score: 0.9 } }],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;

    await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: undefined,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'q',
      context: {} as never,
      configOverrides: { memoryLimit: 5 } as never,
    });

    expect(memoryRetriever.retrieveRelevantMemories).toHaveBeenCalledWith(
      { id: 'personality-1', slug: 'nova' },
      'q',
      {},
      { memoryLimit: 5 }
    );
    expect(memoryRetriever.stampRetrievedMemories).not.toHaveBeenCalled();
  });

  it('places surfaced replacements immediately after reserved facts and ahead of non-reserved similarity facts so a tight selectFacts budget retains them', async () => {
    setFlag(true);
    const memoryRetriever = {
      retrieveRelevantMemories: vi.fn().mockResolvedValue({
        memories: [
          { pageContent: 'old Monster episode', metadata: { id: MEM_DROPPED, score: 0.64 } },
          { pageContent: 'clean memory', metadata: { id: MEM_CLEAN_1, score: 0.62 } },
        ],
        freshModeEnabled: false,
        personaId: 'persona-1',
      }),
      stampRetrievedMemories: vi.fn(),
    } as unknown as MemoryRetriever;
    const surfacedReplacement = {
      id: 'fact-quit-monster',
      statement: '{user} quit drinking Monster energy drinks',
      personalityId: 'personality-1',
      personalityName: 'Nova',
    };
    const reservedFact: SimilarFact = {
      id: 'fact-reserved',
      statement: '{user} prefers herbal tea in the evening',
      entityTags: [],
      similarity: 0,
      isLocked: true,
      tier: 'observed',
      reserved: true,
      personalityId: 'personality-1',
      personalityName: 'Nova',
    };
    const similarityFacts: SimilarFact[] = Array.from({ length: 8 }, (_, i) => ({
      id: `fact-sim-${i}`,
      statement: `{user} enjoys hiking trail number ${i + 1} on sunny weekends`,
      entityTags: [],
      similarity: 0.85 - i * 0.02,
      isLocked: false,
      tier: 'observed',
      personalityId: 'personality-1',
      personalityName: 'Nova',
    }));
    const factRetriever = {
      retrieveFacts: vi.fn().mockResolvedValue([reservedFact, ...similarityFacts]),
      retrieveEpisodeSupersessions: vi.fn().mockResolvedValue([
        {
          memoryId: MEM_DROPPED,
          status: 'superseded',
          matchSimilarity: 0.78,
          activeReplacement: surfacedReplacement,
        },
      ]),
    };

    const result = await retrieveMemoriesAndFacts({
      memoryRetriever,
      factRetriever: factRetriever as never,
      personality: { id: 'personality-1', slug: 'nova' } as never,
      searchQuery: 'energy drinks',
      context: {} as never,
      configOverrides: { memoryLimit: 2, memoryScoreThreshold: 0.5 } as never,
    });

    expect(result.facts.map(f => f.id)).toEqual([
      'fact-reserved',
      'fact-quit-monster',
      ...similarityFacts.map(f => f.id),
    ]);

    const names = { subjectName: 'Alice', personalityName: 'Nova' };
    const countTokens = (text: string): number => Math.ceil(text.length / 4);
    const twoFactTokens =
      countTokens(getFactsWrapperOverheadText(names.subjectName)) +
      countTokens(formatSingleFact(result.facts[0]!, names)) +
      countTokens(formatSingleFact(result.facts[1]!, names));
    const tightMemoryBudget = Math.ceil((twoFactTokens + 1) / FACT_BUDGET_MAX_FRACTION);

    const { selectedFacts } = selectFacts(result.facts, tightMemoryBudget, countTokens, names);
    expect(selectedFacts.map(f => f.id)).toEqual(['fact-reserved', 'fact-quit-monster']);
  });
});
