/**
 * Tests for MemoryBudgetManager
 *
 * Unit tests for memory token budgeting and selection logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryBudgetManager } from './MemoryBudgetManager.js';
import { formatSingleHistoryEntryAsXml } from '../../jobs/utils/conversationUtils.js';
import { getMemoryWrapperOverheadText } from '../prompt/MemoryFormatter.js';
import type { MemoryDocument } from '../ConversationalRAGTypes.js';

// Mock common-types
vi.mock('@tzurot/common-types/constants/ai', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/constants/ai')>(
    '@tzurot/common-types/constants/ai'
  );
  return {
    ...actual,
    AI_DEFAULTS: {
      MEMORY_TOKEN_BUDGET_RATIO: 0.25,
      RESPONSE_SAFETY_MARGIN_RATIO: 0.05,
      MEMORY_CONTENTION_FLOOR_RATIO: 0.1,
    },
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

vi.mock('@tzurot/common-types/utils/tokenCounter', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/tokenCounter')>(
    '@tzurot/common-types/utils/tokenCounter'
  );
  return {
    ...actual,
    countTextTokens: vi.fn((text: string) => Math.ceil(text.length / 4)),
  };
});

// Mock MemoryFormatter (now uses XML format with <historical_note> for structural distancing)
vi.mock('../prompt/MemoryFormatter.js', () => ({
  formatSingleMemory: vi.fn(
    (doc: MemoryDocument) => `<historical_note>${doc.pageContent}</historical_note>`
  ),
  getMemoryWrapperOverheadText: vi.fn(
    () =>
      '<memory_archive usage="context_only_do_not_repeat">\n<instruction>SUMMARIZED NOTES from past interactions</instruction>\n</memory_archive>'
  ),
  // Real predicate, not a stub: it is pure and self-contained, and the
  // MEM-ARCH-031 wrapper-sizing tests below need it to actually exclude an
  // unrenderable foreign candidate before the sizing call is asserted.
  isUnrenderableForeignNote: vi.fn(
    (doc: MemoryDocument) =>
      doc.metadata?.archiveRender?.foreign === true && doc.metadata?.userTurn === undefined
  ),
}));

// Mock conversationUtils
// formatSingleHistoryEntryAsXml returns XML like: <message from="User" role="user">content</message>
// We mock it to return a 100-char string so countTextTokens (mocked as chars/4) returns ~25 tokens.
// Only the XML-form entry point is faked; the real-message pipeline
// (`renderHistoryEntryBody`, `buildHistoryEntryIndex`) passes through to the
// actual implementation so `measureHistoryEntryRealTokens` (which reaches
// this module via `RealMessagesBuilder.ts`) exercises real behaviour.
vi.mock('../../jobs/utils/conversationUtils.js', async () => {
  const actual = await vi.importActual<typeof import('../../jobs/utils/conversationUtils.js')>(
    '../../jobs/utils/conversationUtils.js'
  );
  return {
    ...actual,
    formatSingleHistoryEntryAsXml: vi.fn(
      (entry: { role: string; content: string }) =>
        `<message from="User" role="${entry.role}">${entry.content}</message>`
    ),
    // Real behaviour, not a stub: countHistoryTokens must derive the sibling-name
    // set the renderer will use, and a stub returning an empty set would hide a
    // caller that stopped passing it.
    collectPersonalityNames: (
      history: { role: string; personalityName?: string }[],
      name: string
    ) =>
      new Set([
        name,
        ...history
          .filter(m => m.role === 'assistant' && m.personalityName !== undefined)
          .map(m => m.personalityName as string),
      ]),
  };
});

describe('MemoryBudgetManager', () => {
  let manager: MemoryBudgetManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new MemoryBudgetManager();
  });

  describe('selectMemoriesWithinBudget', () => {
    it('should return empty result for empty memories array', () => {
      const result = manager.selectMemoriesWithinBudget([], 1000);

      expect(result.selectedMemories).toEqual([]);
      expect(result.tokensUsed).toBe(0);
      expect(result.memoriesDropped).toBe(0);
      expect(result.droppedDueToSize).toBe(0);
    });

    it('should return empty result for zero budget', () => {
      const memories: MemoryDocument[] = [{ pageContent: 'Memory 1', metadata: { score: 0.9 } }];

      const result = manager.selectMemoriesWithinBudget(memories, 0);

      expect(result.selectedMemories).toEqual([]);
      expect(result.memoriesDropped).toBe(1);
    });

    it('should return empty result for negative budget', () => {
      const memories: MemoryDocument[] = [{ pageContent: 'Memory 1', metadata: { score: 0.9 } }];

      const result = manager.selectMemoriesWithinBudget(memories, -100);

      expect(result.selectedMemories).toEqual([]);
      expect(result.memoriesDropped).toBe(1);
    });

    it('should select all memories when they fit within budget', () => {
      const memories: MemoryDocument[] = [
        { pageContent: 'Short memory 1', metadata: { score: 0.9 } },
        { pageContent: 'Short memory 2', metadata: { score: 0.8 } },
      ];

      const result = manager.selectMemoriesWithinBudget(memories, 10000);

      expect(result.selectedMemories).toHaveLength(2);
      expect(result.memoriesDropped).toBe(0);
      expect(result.droppedDueToSize).toBe(0);
    });

    it('should drop lowest-relevance memories when over budget', () => {
      // Create memories with enough content to exceed budget
      const memories: MemoryDocument[] = [
        { pageContent: 'A'.repeat(400), metadata: { score: 0.9 } }, // ~100 tokens
        { pageContent: 'B'.repeat(400), metadata: { score: 0.8 } }, // ~100 tokens
        { pageContent: 'C'.repeat(400), metadata: { score: 0.7 } }, // ~100 tokens
      ];

      // Budget for ~2 memories plus wrapper overhead (~200 tokens total)
      const result = manager.selectMemoriesWithinBudget(memories, 300);

      // Should keep first 2 (higher relevance), drop the 3rd
      expect(result.selectedMemories.length).toBeLessThan(3);
      expect(result.memoriesDropped).toBeGreaterThan(0);
    });

    it('should track oversized memories separately', () => {
      // Create a very large memory that exceeds entire budget
      const memories: MemoryDocument[] = [
        { pageContent: 'A'.repeat(10000), metadata: { score: 0.9 } }, // ~2500 tokens - huge!
        { pageContent: 'Small', metadata: { score: 0.8 } }, // Small
      ];

      const result = manager.selectMemoriesWithinBudget(memories, 500);

      expect(result.droppedDueToSize).toBeGreaterThan(0);
    });

    it('should continue checking smaller memories after skipping large ones', () => {
      // First memory is huge, second is small
      const memories: MemoryDocument[] = [
        { pageContent: 'A'.repeat(10000), metadata: { score: 0.9 } }, // ~2500 tokens
        { pageContent: 'Tiny', metadata: { score: 0.8 } }, // ~2 tokens
      ];

      const result = manager.selectMemoriesWithinBudget(memories, 500);

      // Should include the small memory even though the first was skipped
      expect(result.selectedMemories.length).toBeGreaterThan(0);
    });

    it('should include wrapper overhead in tokensUsed', () => {
      const memories: MemoryDocument[] = [{ pageContent: 'Memory', metadata: { score: 0.9 } }];

      const result = manager.selectMemoriesWithinBudget(memories, 10000);

      // tokensUsed should be more than just the memory content (includes wrapper)
      expect(result.tokensUsed).toBeGreaterThan(0);
    });

    // @spec MEM-ARCH-031 — the wrapper is sized at the longest form any renderable candidate could render
    describe('wrapper sizing (MEM-ARCH-031)', () => {
      it('MEM-ARCH-031: sizes the wrapper with mode "split" and foreign:false when any candidate is split', () => {
        const memories: MemoryDocument[] = [
          { pageContent: 'Own verbatim note, no archiveRender', metadata: { score: 0.9 } },
          {
            pageContent: 'Own split note',
            metadata: {
              score: 0.8,
              userTurn: 'hi',
              archiveRender: { mode: 'split', linkedFacts: [] },
            },
          },
        ];

        manager.selectMemoriesWithinBudget(memories, 10000);

        expect(getMemoryWrapperOverheadText).toHaveBeenCalledWith('split', {
          foreign: false,
          superseded: false,
          sharedText: false,
        });
      });

      it('MEM-ARCH-031: sizes the wrapper with foreign:true when any candidate is foreign', () => {
        const memories: MemoryDocument[] = [
          { pageContent: 'Own verbatim note, no archiveRender', metadata: { score: 0.9 } },
          {
            pageContent: 'Foreign split note with a stored user turn',
            metadata: {
              score: 0.8,
              userTurn: 'bye',
              archiveRender: { mode: 'split', linkedFacts: [], foreign: true },
            },
          },
        ];

        manager.selectMemoriesWithinBudget(memories, 10000);

        expect(getMemoryWrapperOverheadText).toHaveBeenCalledWith('split', {
          foreign: true,
          superseded: false,
          sharedText: false,
        });
      });

      it('sizes the wrapper with superseded:true when any renderable candidate is superseded', () => {
        const memories: MemoryDocument[] = [
          {
            pageContent: 'Superseded verbatim note',
            metadata: {
              score: 0.65,
              supersession: {
                superseded: true,
                replacements: [
                  {
                    id: 'f-1',
                    statement: '{user} quit Monster',
                    personalityId: 'p-1',
                    personalityName: 'Nova',
                  },
                ],
              },
            },
          },
        ];

        manager.selectMemoriesWithinBudget(memories, 10000);

        expect(getMemoryWrapperOverheadText).toHaveBeenCalledWith(undefined, {
          foreign: false,
          superseded: true,
          sharedText: false,
        });
      });

      it('sizes the wrapper with sharedText:true when a split candidate carries quoted or forwarded text', () => {
        const quoteCandidate: MemoryDocument[] = [
          {
            pageContent: '{user}: > lyric\n{assistant}: nice',
            metadata: {
              score: 0.9,
              userTurn: '> lyric',
              archiveRender: { mode: 'split', linkedFacts: [] },
            },
          },
        ];
        manager.selectMemoriesWithinBudget(quoteCandidate, 10000);
        expect(getMemoryWrapperOverheadText).toHaveBeenLastCalledWith('split', {
          foreign: false,
          superseded: false,
          sharedText: true,
        });

        const assistantQuoteCandidate: MemoryDocument[] = [
          {
            pageContent: '{user}: hi\n{assistant}: > quoted\nreply',
            metadata: {
              score: 0.9,
              userTurn: 'hi',
              assistantTurn: '> quoted\nreply',
              chunkGroupId: null,
              archiveRender: { mode: 'split', linkedFacts: [] },
            },
          },
        ];
        manager.selectMemoriesWithinBudget(assistantQuoteCandidate, 10000);
        expect(getMemoryWrapperOverheadText).toHaveBeenLastCalledWith('split', {
          foreign: false,
          superseded: false,
          sharedText: true,
        });

        const summarizedAssistantQuote: MemoryDocument[] = [
          {
            pageContent: '{user}: hi\n{assistant}: > quoted\nreply',
            metadata: {
              score: 0.9,
              userTurn: 'hi',
              assistantTurn: '> quoted\nreply',
              chunkGroupId: null,
              archiveRender: {
                mode: 'split',
                linkedFacts: [],
                assistantSummary: 'Summary without quotes.',
              },
            },
          },
        ];
        manager.selectMemoriesWithinBudget(summarizedAssistantQuote, 10000);
        expect(getMemoryWrapperOverheadText).toHaveBeenLastCalledWith('split', {
          foreign: false,
          superseded: false,
          sharedText: false,
        });

        const leadingWhitespaceAssistantQuote: MemoryDocument[] = [
          {
            pageContent: '{user}: hi\n{assistant}: \n> quoted line',
            metadata: {
              score: 0.9,
              userTurn: 'hi',
              assistantTurn: '\n> quoted line',
              chunkGroupId: null,
              archiveRender: { mode: 'split', linkedFacts: [] },
            },
          },
        ];
        manager.selectMemoriesWithinBudget(leadingWhitespaceAssistantQuote, 10000);
        expect(getMemoryWrapperOverheadText).toHaveBeenLastCalledWith('split', {
          foreign: false,
          superseded: false,
          sharedText: true,
        });

        const legacyLocationBeforeQuote: MemoryDocument[] = [
          {
            pageContent:
              '{user}: <location>This conversation is taking place in #general</location>\n> quoted line\n{assistant}: ok',
            metadata: {
              score: 0.9,
              userTurn:
                '<location>This conversation is taking place in #general</location>\n> quoted line',
              archiveRender: { mode: 'split', linkedFacts: [] },
            },
          },
        ];
        manager.selectMemoriesWithinBudget(legacyLocationBeforeQuote, 10000);
        expect(getMemoryWrapperOverheadText).toHaveBeenLastCalledWith('split', {
          foreign: false,
          superseded: false,
          sharedText: true,
        });
      });
    });
  });

  describe('calculateMemoryBudget', () => {
    it('should return hard cap when no component sizes provided', () => {
      const contextWindow = 100000;
      const result = manager.calculateMemoryBudget(contextWindow);

      // 25% of 100k = 25k
      expect(result).toBe(25000);
    });

    it('should use dynamic budget when history is short', () => {
      const contextWindow = 100000;
      const systemPrompt = 5000;
      const currentMessage = 1000;
      const historyTokens = 1000; // Very short history

      const result = manager.calculateMemoryBudget(
        contextWindow,
        systemPrompt,
        currentMessage,
        historyTokens
      );

      // With short history, should have room for more memories
      // But still capped at 25% = 25000
      expect(result).toBeLessThanOrEqual(25000);
    });

    it('should reduce budget when other components are large', () => {
      const contextWindow = 100000;
      const systemPrompt = 30000; // Large system prompt
      const currentMessage = 5000;
      const historyTokens = 50000; // Large history

      const result = manager.calculateMemoryBudget(
        contextWindow,
        systemPrompt,
        currentMessage,
        historyTokens
      );

      // Available space is very limited
      // 100k - 30k - 5k - 50k - 5k safety = 10k available
      // Hard cap is 25k, so should use min(10k, 25k) = 10k
      expect(result).toBeLessThan(25000);
    });

    it('keeps the contention floor when fetched history alone would fill the shared space', () => {
      const contextWindow = 100000;
      const systemPrompt = 40000;
      const currentMessage = 10000;
      const historyTokens = 60000; // pre-truncation count exceeds the shared space

      const result = manager.calculateMemoryBudget(
        contextWindow,
        systemPrompt,
        currentMessage,
        historyTokens
      );

      // sharedSpace = 100k − 40k − 10k − 5k margin = 45k; floor = 10% = 4500.
      // The OLD formula returned 0 here — the starvation bug: memories were
      // charged for history that gets truncated downstream anyway.
      expect(result).toBe(4500);
    });

    it('acceptance: window-filling history on a small window still yields a positive budget', () => {
      // The manifesting case: busy RP channel, long persona turns, small window.
      const contextWindow = 32000;
      const systemPrompt = 8000; // substantial character card
      const currentMessage = 500;
      const historyTokens = 40000; // 50 fetched messages of long-form RP — exceeds the window

      const result = manager.calculateMemoryBudget(
        contextWindow,
        systemPrompt,
        currentMessage,
        historyTokens
      );

      // sharedSpace = 32000 − 8000 − 500 − 1600 = 21900; floor = 2190.
      expect(result).toBe(2190);
      expect(result).toBeGreaterThan(0);
    });

    it('acceptance: budget never exceeds the shared space or the hard cap', () => {
      const contextWindow = 100000;
      const result = manager.calculateMemoryBudget(contextWindow, 5000, 1000, 1000);
      const sharedSpace = 100000 - 5000 - 1000 - 5000;
      expect(result).toBeLessThanOrEqual(sharedSpace);
      expect(result).toBeLessThanOrEqual(25000);
    });

    it('returns 0 when the window cannot even hold the fixed components', () => {
      // sharedSpace itself is negative — nothing can ship; floor scales to ≤ 0.
      const result = manager.calculateMemoryBudget(10000, 9000, 2000, 500);
      expect(result).toBe(0);
    });

    it('should never exceed hard cap even with lots of space', () => {
      const contextWindow = 100000;
      const systemPrompt = 1000;
      const currentMessage = 100;
      const historyTokens = 0; // No history - lots of space

      const result = manager.calculateMemoryBudget(
        contextWindow,
        systemPrompt,
        currentMessage,
        historyTokens
      );

      // Even with lots of space, capped at 25%
      expect(result).toBeLessThanOrEqual(25000);
    });
  });

  describe('countHistoryTokens', () => {
    it('should return 0 for undefined history', () => {
      const result = manager.countHistoryTokens(undefined, 'TestBot', undefined, {
        realMessagesEnabled: false,
        headerSpoofNeutralizeEnabled: false,
        headerIdTags: new Map(),
        timezone: undefined,
      });

      expect(result).toBe(0);
    });

    it('should return 0 for empty history', () => {
      const result = manager.countHistoryTokens([], 'TestBot', undefined, {
        realMessagesEnabled: false,
        headerSpoofNeutralizeEnabled: false,
        headerIdTags: new Map(),
        timezone: undefined,
      });

      expect(result).toBe(0);
    });

    it('should always use tiktoken on formatted XML, ignoring cached tokenCount', () => {
      // Even though tokenCount is cached, we use tiktoken on formatted XML
      // because cached count doesn't include XML structure, timestamps, etc.
      const history = [
        { role: 'user', content: 'Hello', tokenCount: 5 }, // Cached value ignored
        { role: 'assistant', content: 'Hi there', tokenCount: 7 }, // Cached value ignored
      ];

      const result = manager.countHistoryTokens(history, 'TestBot', undefined, {
        realMessagesEnabled: false,
        headerSpoofNeutralizeEnabled: false,
        headerIdTags: new Map(),
        timezone: undefined,
      });

      // Mock formats as: <message from="User" role="user">Hello</message> = 46 chars
      // countTextTokens mock returns chars / 4, so ~12 tokens per short message
      // The key assertion: result should NOT be 5 + 7 = 12 (the cached values)
      expect(result).toBeGreaterThan(12); // Cached values would give 12, actual is higher
      expect(result).toBeGreaterThan(0);
    });

    it('should count tokens using tiktoken on formatted XML', () => {
      const history = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there' },
      ];

      const result = manager.countHistoryTokens(history, 'TestBot', undefined, {
        realMessagesEnabled: false,
        headerSpoofNeutralizeEnabled: false,
        headerIdTags: new Map(),
        timezone: undefined,
      });

      // Mock formats each message as XML and uses countTextTokens (chars/4)
      // Both messages should contribute some tokens
      expect(result).toBeGreaterThan(0);
    });

    it('should count multiple messages correctly', () => {
      const history = [
        { role: 'user', content: 'Message 1' },
        { role: 'assistant', content: 'Response 1' },
        { role: 'user', content: 'Message 2' },
        { role: 'assistant', content: 'Response 2' },
      ];

      const result = manager.countHistoryTokens(history, 'TestBot', undefined, {
        realMessagesEnabled: false,
        headerSpoofNeutralizeEnabled: false,
        headerIdTags: new Map(),
        timezone: undefined,
      });

      // 4 messages, each formatted as XML and counted with tiktoken
      // More messages = more tokens
      expect(result).toBeGreaterThan(0);

      // Count with 2 messages should be less than 4 messages
      const twoMessageResult = manager.countHistoryTokens(
        history.slice(0, 2),
        'TestBot',
        undefined,
        {
          realMessagesEnabled: false,
          headerSpoofNeutralizeEnabled: false,
          headerIdTags: new Map(),
          timezone: undefined,
        }
      );
      expect(result).toBeGreaterThan(twoMessageResult);
    });

    describe('realMessagesEnabled (flag-on measure)', () => {
      it('returns 0 for undefined history in both flag states', () => {
        expect(
          manager.countHistoryTokens(undefined, 'TestBot', undefined, {
            realMessagesEnabled: true,
            headerSpoofNeutralizeEnabled: false,
            headerIdTags: new Map(),
            timezone: undefined,
          })
        ).toBe(0);
        expect(
          manager.countHistoryTokens(undefined, 'TestBot', undefined, {
            realMessagesEnabled: false,
            headerSpoofNeutralizeEnabled: false,
            headerIdTags: new Map(),
            timezone: undefined,
          })
        ).toBe(0);
      });

      it('returns 0 for empty history in both flag states', () => {
        expect(
          manager.countHistoryTokens([], 'TestBot', undefined, {
            realMessagesEnabled: true,
            headerSpoofNeutralizeEnabled: false,
            headerIdTags: new Map(),
            timezone: undefined,
          })
        ).toBe(0);
        expect(
          manager.countHistoryTokens([], 'TestBot', undefined, {
            realMessagesEnabled: false,
            headerSpoofNeutralizeEnabled: false,
            headerIdTags: new Map(),
            timezone: undefined,
          })
        ).toBe(0);
      });

      it('flag-on measures the real-message form, strictly smaller than the flag-off XML measure', async () => {
        // This file's `formatSingleHistoryEntryAsXml` mock is trivialized to a
        // short synthetic tag (see the file-level comment above the mock) —
        // far lighter than the real XML renderer's full attribute set
        // (`from=`/`from_id=`/`role=`/`t=`), which is what makes the
        // real-message form smaller in production (pinned against the REAL
        // renderer in RealMessagesBuilder.test.ts). Swapping in the real
        // formatter for just this test keeps the comparison meaningful while
        // still proving the WIRING: `countHistoryTokens`'s flag routes to a
        // genuinely different — and smaller-yielding — measure function.
        const actual = await vi.importActual<
          typeof import('../../jobs/utils/conversationUtils.js')
        >('../../jobs/utils/conversationUtils.js');
        const mockedFormatter = vi.mocked(formatSingleHistoryEntryAsXml);
        const priorImpl = mockedFormatter.getMockImplementation();
        mockedFormatter.mockImplementation(actual.formatSingleHistoryEntryAsXml);
        try {
          // A realistic entry carries `personaId`/`personalityId` (from_id=)
          // and `createdAt` (t=), which is what makes the real XML envelope
          // heavier than a header line — a fixture with neither, as a
          // minimal-shape test would default to, renders near-identically to
          // this file's trivialized mock and hides the effect entirely.
          const history = [
            {
              role: 'user',
              content: 'Hello there friend',
              personaId: 'persona-vlad',
              personaName: 'Vlad',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            {
              role: 'assistant',
              content: 'Hi there, how can I help?',
              personalityId: 'personality-testbot',
              personalityName: 'TestBot',
              createdAt: '2026-01-01T00:05:00.000Z',
            },
          ];

          const flagOff = manager.countHistoryTokens(history, 'TestBot', undefined, {
            realMessagesEnabled: false,
            headerSpoofNeutralizeEnabled: false,
            headerIdTags: new Map(),
            timezone: undefined,
          });
          const flagOn = manager.countHistoryTokens(history, 'TestBot', undefined, {
            realMessagesEnabled: true,
            headerSpoofNeutralizeEnabled: false,
            headerIdTags: new Map(),
            timezone: undefined,
          });

          expect(flagOn).toBeGreaterThan(0);
          expect(flagOn).toBeLessThan(flagOff);
        } finally {
          mockedFormatter.mockImplementation(priorImpl!);
        }
      });
    });
  });
});
