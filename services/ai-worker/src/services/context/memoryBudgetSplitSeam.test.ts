/**
 * Wiring/seam test (A4): `MemoryBudgetManager.test.ts` mocks `formatSingleMemory`
 * and `getMemoryWrapperOverheadText`, so it cannot see whether the budget
 * actually sizes a split-mode note at its SPLIT rendering size rather than its
 * `pageContent` size. This file runs the REAL formatter chain.
 */

import { describe, it, expect } from 'vitest';
import { MemoryBudgetManager } from './MemoryBudgetManager.js';
import { formatSingleMemory, getMemoryWrapperOverheadText } from '../prompt/MemoryFormatter.js';
import { applyEpisodeSupersessions, mergeSurfacedReplacements } from '../episodeSupersession.js';
import { dropFactsCoveredByArchive } from '../prompt/dropFactsCoveredByArchive.js';
import { PromptBuilder } from '../PromptBuilder.js';
import { countTextTokens } from '@tzurot/common-types/utils/tokenCounter';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { MemoryDocument } from '../ConversationalRAGTypes.js';

/** Shared fixture personality for the buildVolatilePrefix seam tests. */
const seamPersonality = {
  id: 'pers-nova',
  name: 'Nova',
  displayName: 'Nova',
  slug: 'nova',
  ownerId: 'owner-1',
  systemPrompt: 'You are Nova.',
  model: 'test-model',
  provider: 'openrouter',
  temperature: 0.7,
  maxTokens: 1024,
  contextWindowTokens: 32000,
  characterInfo: '',
  personalityTraits: '',
  voiceEnabled: false,
} as LoadedPersonality;

// @spec MEM-ARCH-012 — the budget sizes split notes at their rendered size
describe('MemoryBudgetManager × real MemoryFormatter — split-mode sizing (A4 wiring seam)', () => {
  it('MEM-ARCH-012: counts a split-mode note at its SPLIT body size, not its verbatim pageContent size', () => {
    const doc: MemoryDocument = {
      pageContent:
        '{user}: hi there, how is it going today?\n{assistant}: ' +
        'a very long assistant reply that would inflate the verbatim size by a lot if counted',
      metadata: {
        id: 'mem-1',
        userTurn: 'hi there, how is it going today?',
        subjectName: 'Alice',
        archiveRender: { mode: 'split', linkedFacts: [] },
      },
    };

    const manager = new MemoryBudgetManager();
    // A generous budget so the memory is definitely selected — the point is
    // the COUNTED size, not whether it survives selection.
    const result = manager.selectMemoriesWithinBudget([doc], 5000);

    expect(result.selectedMemories).toHaveLength(1);

    const splitRendered = formatSingleMemory(doc);
    const verbatimIfMisrendered = `<historical_note>${doc.pageContent}</historical_note>`;
    const splitTokens = countTextTokens(splitRendered);
    const verbatimTokens = countTextTokens(verbatimIfMisrendered);
    const wrapperOverhead = countTextTokens(getMemoryWrapperOverheadText('split'));

    // The assistant's long reply only inflates the verbatim count — proving
    // the two shapes diverge, so an EXACT match against splitTokens (not
    // verbatimTokens, and not merely >=) is a meaningful assertion pinned to
    // the actual rendered shape, not a coincidence of a generous budget.
    expect(splitTokens).toBeLessThan(verbatimTokens);
    expect(result.tokensUsed).toBe(splitTokens + wrapperOverhead);
  });

  it('MEM-ARCH-012: counts a summarized note at its two-line body size, not at pageContent', () => {
    const doc: MemoryDocument = {
      pageContent:
        '{user}: hi there, how is it going today?\n{assistant}: ' +
        'a very long assistant reply that would inflate the verbatim size by a lot if counted ' +
        'if the summarized note were sized against pageContent instead of its own rendered body',
      metadata: {
        id: 'mem-1',
        userTurn: 'hi there, how is it going today?',
        subjectName: 'Alice',
        personalityName: 'Nova',
        archiveRender: {
          mode: 'split',
          linkedFacts: [],
          assistantSummary: 'A short neutral summary of the exchange.',
        },
      },
    };

    const manager = new MemoryBudgetManager();
    const result = manager.selectMemoriesWithinBudget([doc], 5000);

    expect(result.selectedMemories).toHaveLength(1);

    const splitRendered = formatSingleMemory(doc);
    const verbatimIfMisrendered = `<historical_note>${doc.pageContent}</historical_note>`;
    const wrapperOverhead = countTextTokens(getMemoryWrapperOverheadText('split'));

    expect(result.tokensUsed).toBe(countTextTokens(splitRendered) + wrapperOverhead);
    expect(countTextTokens(splitRendered)).toBeLessThan(countTextTokens(verbatimIfMisrendered));
  });

  it('MEM-ARCH-012: threading `names` through sizing resolves linked-fact placeholders the same way rendering does', () => {
    // A linked fact whose statement carries BOTH placeholders, resolved against
    // names substantially longer than the literal placeholder text — so the
    // resolved render is strictly bigger than the unresolved one, proving the
    // `names` argument is load-bearing for sizing, not merely accepted.
    const doc: MemoryDocument = {
      pageContent: 'irrelevant verbatim fallback text',
      metadata: {
        id: 'mem-2',
        userTurn: 'what did we decide about the trip?',
        subjectName: 'Alice',
        archiveRender: {
          mode: 'split',
          linkedFacts: [
            {
              id: 'f-1',
              statement: '{user} told {assistant} about the upcoming trip plans',
              salience: 0.9,
            },
          ],
        },
      },
    };
    const names = {
      subjectName: 'Alexandria Featherington-Worthington',
      personalityName: 'Persimmon Everblossom the Sagacious',
      discordUsername: 'alexandria_featherington#0001',
    };

    const manager = new MemoryBudgetManager();
    const withNames = manager.selectMemoriesWithinBudget([doc], 5000, undefined, names);
    const withoutNames = manager.selectMemoriesWithinBudget([doc], 5000);

    const wrapperOverhead = countTextTokens(getMemoryWrapperOverheadText('split'));
    expect(withNames.tokensUsed).toBe(
      countTextTokens(formatSingleMemory(doc, undefined, names)) + wrapperOverhead
    );
    // Threading `names` changes the sized total — sizing without it would
    // silently under-count what the render pass actually resolves.
    expect(withNames.tokensUsed).not.toBe(withoutNames.tokensUsed);
  });

  // @spec MEM-ARCH-031 — the wrapper is sized with the foreign sentence when a turn carries a foreign note
  it('MEM-ARCH-031: sizes the wrapper with the foreign sentence when a turn carries a foreign note', () => {
    const ownDoc: MemoryDocument = {
      pageContent: '{user}: hi\n{assistant}: hello',
      metadata: {
        id: 'mem-own',
        userTurn: 'hi',
        subjectName: 'Alice',
        archiveRender: { mode: 'split', linkedFacts: [] },
      },
    };
    const foreignDoc: MemoryDocument = {
      pageContent: '{user}: bye\n{assistant}: goodbye',
      metadata: {
        id: 'mem-foreign',
        userTurn: 'bye',
        subjectName: 'Alice',
        personalityName: 'Emily',
        archiveRender: { mode: 'split', linkedFacts: [], foreign: true },
      },
    };

    const manager = new MemoryBudgetManager();
    const result = manager.selectMemoriesWithinBudget([ownDoc, foreignDoc], 5000);

    expect(result.selectedMemories).toHaveLength(2);

    const renderedTotal =
      countTextTokens(formatSingleMemory(ownDoc)) + countTextTokens(formatSingleMemory(foreignDoc));
    const wrapperOverheadWithForeign = countTextTokens(
      getMemoryWrapperOverheadText('split', { foreign: true })
    );
    const wrapperOverheadWithoutForeign = countTextTokens(getMemoryWrapperOverheadText('split'));

    // The foreign sentence makes the accounted-for wrapper strictly bigger —
    // proving the budget sizes the LONGER form, not the plain split wrapper.
    expect(wrapperOverheadWithForeign).toBeGreaterThan(wrapperOverheadWithoutForeign);
    expect(result.tokensUsed).toBe(renderedTotal + wrapperOverheadWithForeign);
  });

  // @spec MEM-ARCH-031 — an unrenderable foreign candidate consumes no budget and never appears in selectedMemories
  it('MEM-ARCH-031: excludes an unrenderable foreign candidate from selection and sizes the wrapper without the foreign sentence', () => {
    const ownDoc: MemoryDocument = {
      pageContent: '{user}: hi\n{assistant}: hello',
      metadata: {
        id: 'mem-own',
        userTurn: 'hi',
        subjectName: 'Alice',
        archiveRender: { mode: 'split', linkedFacts: [] },
      },
    };
    const foreignLegacyDoc: MemoryDocument = {
      pageContent: 'SENTINEL_OTHER_CHARACTER_REPLY_7731',
      metadata: {
        id: 'mem-foreign-legacy',
        personalityName: 'Emily',
        archiveRender: { mode: 'split', foreign: true, linkedFacts: [] },
      },
    };

    const manager = new MemoryBudgetManager();
    const result = manager.selectMemoriesWithinBudget([ownDoc, foreignLegacyDoc], 5000);

    expect(result.selectedMemories).toHaveLength(1);
    expect(result.selectedMemories).not.toContain(foreignLegacyDoc);

    const wrapperOverhead = countTextTokens(getMemoryWrapperOverheadText('split'));
    expect(result.tokensUsed).toBe(countTextTokens(formatSingleMemory(ownDoc)) + wrapperOverhead);
  });

  // @spec MEM-ARCH-031 — a turn whose only candidate is unrenderable selects nothing and charges no wrapper
  it('MEM-ARCH-031: a turn whose only candidate is an unrenderable foreign note selects nothing and charges no wrapper', () => {
    const foreignLegacyDoc: MemoryDocument = {
      pageContent: 'SENTINEL_OTHER_CHARACTER_REPLY_ONLY',
      metadata: {
        id: 'mem-foreign-legacy-only',
        personalityName: 'Emily',
        archiveRender: { mode: 'split', foreign: true, linkedFacts: [] },
      },
    };

    const manager = new MemoryBudgetManager();
    const result = manager.selectMemoriesWithinBudget([foreignLegacyDoc], 5000);

    expect(result.selectedMemories).toEqual([]);
    expect(result.tokensUsed).toBe(0);
    expect(result.memoriesDropped).toBe(1);
  });

  it('sizes a superseded="true" note including its inline update line and conditional superseded instruction sentence', () => {
    const names = {
      subjectName: 'Alice',
      personalityName: 'Nova',
      personalityId: 'pers-nova',
    };
    const supersededDoc: MemoryDocument = {
      pageContent: '{user}: I drink Monster every morning\n{assistant}: Sounds energizing',
      metadata: {
        id: 'mem-sup',
        score: 0.65,
        userTurn: 'I drink Monster every morning',
        subjectName: 'Alice',
        personalityName: 'Nova',
        archiveRender: { mode: 'split', linkedFacts: [] },
        supersession: {
          superseded: true,
          replacements: [
            {
              id: 'fact-quit-monster',
              statement: '{user} quit drinking Monster energy drinks and now drinks herbal tea',
              personalityId: 'pers-nova',
              personalityName: 'Nova',
            },
          ],
        },
      },
    };

    const manager = new MemoryBudgetManager();
    const result = manager.selectMemoriesWithinBudget([supersededDoc], 5000, undefined, names);

    expect(result.selectedMemories).toHaveLength(1);
    const renderedNote = formatSingleMemory(supersededDoc, undefined, names);
    expect(renderedNote).toContain('superseded="true"');
    expect(renderedNote).toContain(
      '[Updated since this note: Alice quit drinking Monster energy drinks and now drinks herbal tea]'
    );

    const wrapperWithSuperseded = countTextTokens(
      getMemoryWrapperOverheadText('split', { foreign: false, superseded: true })
    );
    const wrapperWithoutSuperseded = countTextTokens(getMemoryWrapperOverheadText('split'));
    expect(wrapperWithSuperseded).toBeGreaterThan(wrapperWithoutSuperseded);
    expect(result.tokensUsed).toBe(countTextTokens(renderedNote) + wrapperWithSuperseded);
  });

  // Tight-budget seam (episode supersession × MemoryBudgetManager): the facts
  // channel is assembled BEFORE the memory budget runs (Step 3 retrieval vs
  // Step 4 allocation in ConversationalRAGService), and surfaced replacements
  // ride it — so a budget drop of a superseded unit's head cannot orphan the
  // replacement. These tests pin that invariant at the seam.
  describe('tight budget × superseded replacement surfacing', () => {
    const names = { subjectName: 'Alice', personalityName: 'Nova' };
    const replacement = {
      id: 'fact-quit-monster',
      statement: '{user} quit drinking Monster energy drinks',
      personalityId: 'pers-nova',
      personalityName: 'Nova',
    };

    /** Two-chunk superseded group: a long head (carrying the update line) and a short sibling. */
    function buildSupersededGroup(): { head: MemoryDocument; sibling: MemoryDocument } {
      const head: MemoryDocument = {
        pageContent:
          '{user}: I love Monster energy drinks so much I drink one every single morning without fail\n{assistant}: Noted!',
        metadata: {
          id: 'grp-head',
          score: 0.85,
          chunkGroupId: 'grp-monster',
          userTurn:
            'I love Monster energy drinks so much I drink one every single morning without fail',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
          supersession: { superseded: true, originalScore: 0.85, replacements: [replacement] },
        },
      };
      const sibling: MemoryDocument = {
        pageContent: '{user}: and in the afternoon too\n{assistant}: Sure',
        metadata: {
          id: 'grp-sibling',
          score: 0.85,
          chunkGroupId: 'grp-monster',
          userTurn: 'and in the afternoon too',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
          supersession: { superseded: true, originalScore: 0.85, replacements: [] },
        },
      };
      return { head, sibling };
    }

    it('a budget that drops the superseded group entirely still surfaces its replacement in <facts>', () => {
      const { head, sibling } = buildSupersededGroup();
      const processed = applyEpisodeSupersessions(
        [head, sibling],
        [
          {
            memoryId: 'grp-head',
            status: 'superseded',
            matchSimilarity: 0.78,
            activeReplacement: replacement,
          },
        ],
        { scoreThreshold: 0.5, limit: 5 }
      );
      expect(processed.surfacedReplacements).toEqual([replacement]);

      // Budget too small for either chunk: nothing is selected...
      const wrapperOverhead = countTextTokens(
        getMemoryWrapperOverheadText('split', { superseded: true })
      );
      const manager = new MemoryBudgetManager();
      const selection = manager.selectMemoriesWithinBudget(
        processed.memories,
        wrapperOverhead,
        undefined,
        names
      );
      expect(selection.selectedMemories).toEqual([]);

      // ...yet the replacement still reaches the prompt through <facts>.
      const mergedFacts = mergeSurfacedReplacements([], processed.surfacedReplacements);
      const builder = new PromptBuilder();
      const personality = seamPersonality;
      const prefix = builder.buildVolatilePrefix({
        personality,
        context: { userId: 'user-1', activePersonaName: 'Alice' },
        relevantMemories: selection.selectedMemories,
        facts: mergedFacts,
      });

      expect(prefix).toContain('<fact>Alice quit drinking Monster energy drinks</fact>');
      expect(prefix).not.toContain('[Updated since this note:');
    });

    it('a budget that drops only the HEAD of the superseded group (split unit) still surfaces its replacement in <facts>', () => {
      const { head, sibling } = buildSupersededGroup();
      const processed = applyEpisodeSupersessions(
        [head, sibling],
        [
          {
            memoryId: 'grp-head',
            status: 'superseded',
            matchSimilarity: 0.78,
            activeReplacement: replacement,
          },
        ],
        { scoreThreshold: 0.5, limit: 5 }
      );

      // Size the budget so the SHORT sibling fits exactly and the long head
      // (which also carries the update line) does not — the per-doc greedy
      // split the review flagged.
      const wrapperOverhead = countTextTokens(
        getMemoryWrapperOverheadText('split', { superseded: true })
      );
      const siblingTokens = countTextTokens(formatSingleMemory(sibling, undefined, names));
      const headTokens = countTextTokens(formatSingleMemory(head, undefined, names));
      expect(headTokens).toBeGreaterThan(siblingTokens); // precondition: the split is reachable

      const manager = new MemoryBudgetManager();
      const selection = manager.selectMemoriesWithinBudget(
        processed.memories,
        wrapperOverhead + siblingTokens,
        undefined,
        names
      );

      // Current per-doc behavior, pinned as-is: the unit splits — the sibling
      // ships flagged superseded="true" with no inline update line.
      expect(selection.selectedMemories.map(m => m.metadata?.id)).toEqual(['grp-sibling']);

      // The replacement still surfaces through <facts> — the invariant that
      // matters, because the facts channel was assembled before the budget.
      const mergedFacts = mergeSurfacedReplacements([], processed.surfacedReplacements);
      const builder = new PromptBuilder();
      const personality = seamPersonality;
      const prefix = builder.buildVolatilePrefix({
        personality,
        context: { userId: 'user-1', activePersonaName: 'Alice' },
        relevantMemories: selection.selectedMemories,
        facts: mergedFacts,
      });

      expect(prefix).toContain('<fact>Alice quit drinking Monster energy drinks</fact>');
      expect(prefix).toContain('superseded="true"');
      expect(prefix).not.toContain('[Updated since this note:');
    });
  });

  // Clean-turn pin for the sibling-placement regroup × the budget's greedy
  // list order: on a turn with NO supersession matches the regroup still runs
  // (the matches-empty branch of applyEpisodeSupersessions), moving the
  // fetched siblings up beside their head BEFORE the budget fills. The
  // pre-regroup contrast is deliberate: without the regroup the siblings sat
  // at the list tail and the directly-matched fragments won the budget — a
  // reviewer-flagged clean-turn prompt-content change that this test
  // documents as intended (a coherent episode beats scattered fragments).
  describe('clean turn (no supersession matches) × tight budget', () => {
    const names = { subjectName: 'Alice', personalityName: 'Nova' };

    /** One matched head + its two fetched siblings, and two unrelated matched fragments. */
    function buildCleanTurnFixture(): {
      docs: MemoryDocument[];
      head: MemoryDocument;
      sibA: MemoryDocument;
      sibB: MemoryDocument;
      m2: MemoryDocument;
      m3: MemoryDocument;
    } {
      const head: MemoryDocument = {
        pageContent:
          '{user}: I love Monster energy drinks so much I drink one every single morning without fail\n{assistant}: Noted!',
        metadata: {
          id: 'grp-head',
          score: 0.85,
          chunkGroupId: 'grp-monster',
          userTurn:
            'I love Monster energy drinks so much I drink one every single morning without fail',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
        },
      };
      const sibA: MemoryDocument = {
        pageContent:
          '{user}: honestly the taste is the best part of waking up for me every single day\n{assistant}: Understood',
        metadata: {
          id: 'grp-sib-a',
          score: 1.0,
          chunkGroupId: 'grp-monster',
          userTurn: 'honestly the taste is the best part of waking up for me every single day',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
        },
      };
      const sibB: MemoryDocument = {
        pageContent:
          '{user}: I even keep a backup stash of cans in the fridge for the weekend\n{assistant}: Sure',
        metadata: {
          id: 'grp-sib-b',
          score: 1.0,
          chunkGroupId: 'grp-monster',
          userTurn: 'I even keep a backup stash of cans in the fridge for the weekend',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
        },
      };
      const m2: MemoryDocument = {
        pageContent: '{user}: I have a cat named Miso\n{assistant}: Cute',
        metadata: {
          id: 'mem-miso',
          score: 0.8,
          userTurn: 'I have a cat named Miso',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
        },
      };
      const m3: MemoryDocument = {
        pageContent: '{user}: The weather is lovely today\n{assistant}: Nice',
        metadata: {
          id: 'mem-weather',
          score: 0.75,
          userTurn: 'The weather is lovely today',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
        },
      };
      return { docs: [head, m2, m3, sibA, sibB], head, sibA, sibB, m2, m3 };
    }

    it('a tight budget keeps the whole chunk-group episode and drops the directly-matched fragments when no supersession matches ran', () => {
      const { docs, head, sibA, sibB, m2, m3 } = buildCleanTurnFixture();

      // CLEAN turn: the supersession lookup returns nothing, so the
      // matches-empty branch runs the sibling-placement regroup — the head and
      // both siblings leave the input tail and sit together at the group's
      // first-occurrence position before the budget fills.
      const processed = applyEpisodeSupersessions(docs, [], { scoreThreshold: 0.5, limit: 5 });

      // Budget sized so the head + BOTH siblings fit exactly and the first
      // unrelated fragment does not — list position, not score, decides.
      const wrapperOverhead = countTextTokens(getMemoryWrapperOverheadText('split'));
      const sizeOf = (doc: MemoryDocument): number =>
        countTextTokens(formatSingleMemory(doc, undefined, names));
      const groupTokens = sizeOf(head) + sizeOf(sibA) + sizeOf(sibB);
      // Precondition for the contrast: the two fragments together are smaller
      // than the two siblings, so under the pre-regroup tail order they DO fit
      // after the head — only the regroup flips the trade.
      expect(sizeOf(m2) + sizeOf(m3)).toBeLessThan(sizeOf(sibA) + sizeOf(sibB));

      const manager = new MemoryBudgetManager();
      const selection = manager.selectMemoriesWithinBudget(
        processed.memories,
        wrapperOverhead + groupTokens,
        undefined,
        names
      );

      // The whole episode rides together; the directly-matched fragments are
      // dropped — the intended trade, not an accident of the input order.
      expect(selection.selectedMemories.map(m => m.metadata?.id)).toEqual([
        'grp-head',
        'grp-sib-a',
        'grp-sib-b',
      ]);
    });
  });

  it('wiring: PromptBuilder.buildVolatilePrefix + dropFactsCoveredByArchive renders surfaced replacement in <facts> and inline update on surviving superseded note', () => {
    const rawDocs: MemoryDocument[] = [
      {
        pageContent: '{user}: I love Monster energy drinks\n{assistant}: Nice!',
        metadata: {
          id: 'mem-old',
          score: 0.85,
          userTurn: 'I love Monster energy drinks',
          subjectName: 'Alice',
          personalityName: 'Nova',
          archiveRender: { mode: 'split', linkedFacts: [] },
        },
      },
    ];
    const processed = applyEpisodeSupersessions(
      rawDocs,
      [
        {
          memoryId: 'mem-old',
          status: 'superseded',
          matchSimilarity: 0.78,
          activeReplacement: {
            id: 'fact-quit-monster',
            statement: '{user} quit drinking Monster energy drinks',
            personalityId: 'pers-nova',
            personalityName: 'Nova',
          },
        },
      ],
      { scoreThreshold: 0.5, limit: 5 }
    );
    const mergedFacts = mergeSurfacedReplacements(
      [
        {
          id: 'fact-other',
          statement: '{user} has a cat named Miso',
          personalityId: 'pers-nova',
          personalityName: 'Nova',
        },
      ],
      processed.surfacedReplacements
    );

    // D10 dedup keeps the surfaced replacement because it is NOT in archiveRender.linkedFacts
    expect(dropFactsCoveredByArchive(mergedFacts, processed.memories).map(f => f.id)).toEqual([
      'fact-quit-monster',
      'fact-other',
    ]);

    const builder = new PromptBuilder();
    const personality = seamPersonality;

    const prefix = builder.buildVolatilePrefix({
      personality,
      context: {
        userId: 'user-1',
        activePersonaName: 'Alice',
      },
      relevantMemories: processed.memories,
      facts: mergedFacts,
    });

    expect(prefix).toContain('<fact>Alice quit drinking Monster energy drinks</fact>');
    expect(prefix).toContain('<historical_note superseded="true">');
    expect(prefix).toContain(
      '[Updated since this note: Alice quit drinking Monster energy drinks]'
    );
    expect(prefix).toContain('A note carrying superseded="true"');
  });
});
