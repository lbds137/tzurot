/**
 * Memory Budget Manager
 *
 * Handles memory token budgeting and selection for the RAG pipeline.
 * Ensures memories don't consume the entire context window by applying
 * a dynamic budget based on available space.
 *
 * Key features:
 * - Dynamic budget: more room for memories when history is short
 * - Knapsack selection: keeps highest-relevance memories within budget
 * - Preserves memory integrity: never truncates individual memories
 */

import { AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { hasSharedTextSegments } from '@tzurot/common-types/utils/memoryContentSplit';
import { countTextTokens } from '@tzurot/common-types/utils/tokenCounter';
import {
  formatSingleMemory,
  getMemoryWrapperOverheadText,
  isUnrenderableForeignNote,
} from '../prompt/MemoryFormatter.js';
import type { MemoryDocument, FactRenderNames } from '../ConversationalRAGTypes.js';
import { collectPersonalityNames } from '../../jobs/utils/conversationUtils.js';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';
import { measureHistoryEntryTokens, measureHistoryEntryRealTokens } from './historyTokenMeasure.js';
import type { RealRenderSettings } from './RealMessagesBuilder.js';
import { stripLegacyLocationSpans } from '../prompt/legacyLocationSpans.js';

const logger = createLogger('MemoryBudgetManager');

/** True when a renderable split-mode candidate will emit at least one `<shared_text>` tag. */
function candidateHasSharedText(doc: MemoryDocument): boolean {
  const render = doc.metadata?.archiveRender;
  const userTurn = doc.metadata?.userTurn;
  if (render?.mode !== 'split' || userTurn === undefined) {
    return false;
  }
  if (hasSharedTextSegments(stripLegacyLocationSpans(userTurn))) {
    return true;
  }
  const hasSummary = render.assistantSummary !== undefined && render.assistantSummary.length > 0;
  const isChunk = doc.metadata?.chunkGroupId !== null && doc.metadata?.chunkGroupId !== undefined;
  const assistantText =
    doc.metadata?.assistantTurn !== undefined
      ? stripLegacyLocationSpans(doc.metadata.assistantTurn).trim()
      : undefined;
  return render.foreign !== true && !isChunk && !hasSummary && hasSharedTextSegments(assistantText);
}

/**
 * Result of memory selection within budget
 */
export interface MemorySelectionResult {
  /** Memories that fit within the budget (sorted by relevance) */
  selectedMemories: MemoryDocument[];
  /** Total tokens used by selected memories (including wrapper overhead) */
  tokensUsed: number;
  /** Number of memories dropped due to budget constraints */
  memoriesDropped: number;
  /** Count of memories skipped because they alone exceeded remaining budget */
  droppedDueToSize: number;
}

export class MemoryBudgetManager {
  /**
   * Select memories that fit within a token budget
   *
   * Uses a "knapsack" approach: memories come pre-sorted by relevance (highest first)
   * from pgvector, and we greedily add memories until the budget is exhausted.
   *
   * This prevents huge memories (e.g., pasted conversation logs) from consuming
   * the entire context window. When budget is limited, only the most relevant
   * memories are kept.
   *
   * @param memories - Memories sorted by relevance (highest first from pgvector)
   * @param tokenBudget - Maximum tokens to use for memories
   * @param timezone - Optional timezone for timestamp formatting
   * @param names - Names used to resolve linked-fact {user}/{assistant}
   *   placeholders while SIZING a split note, so the sized text agrees with
   *   what the render pass later resolves for the same note.
   * @returns Selected memories and metadata
   */
  selectMemoriesWithinBudget(
    memories: MemoryDocument[],
    tokenBudget: number,
    timezone?: string,
    names?: FactRenderNames
  ): MemorySelectionResult {
    if (memories.length === 0 || tokenBudget <= 0) {
      return {
        selectedMemories: [],
        tokensUsed: 0,
        memoriesDropped: memories.length,
        droppedDueToSize: 0,
      };
    }

    // @spec MEM-ARCH-031 — a foreign candidate with no stored user turn is
    // unrenderable (its only fallback is the other character's verbatim
    // reply), so it is excluded from sizing and selection entirely: it must
    // consume no budget and can never appear in selectedMemories.
    // memoriesDropped is still computed against the ORIGINAL `memories`
    // below, so an excluded candidate counts as dropped naturally.
    const renderableCandidates = memories.filter(m => !isUnrenderableForeignNote(m));

    if (renderableCandidates.length === 0) {
      return {
        selectedMemories: [],
        tokensUsed: 0,
        memoriesDropped: memories.length,
        droppedDueToSize: 0,
      };
    }

    const selectedMemories: MemoryDocument[] = [];
    let tokensUsed = 0;
    let droppedDueToSize = 0;

    // Account for memory archive wrapper overhead (single source of truth in
    // MemoryFormatter), sized at the LONGEST form any renderable candidate
    // could render: selection below runs AFTER this sizing and can drop
    // candidates, so a mixed set can still render at the longer split
    // instruction even when not every SELECTED note ends up split. The
    // wrapper is therefore 'split' when ANY renderable candidate is split
    // (not "every"), and carries the foreign sentence when ANY renderable
    // candidate is foreign. Over-counting by the instruction delta is the
    // safe direction — under-counting would let the rendered block overflow
    // the budget it was sized against.
    // @spec MEM-ARCH-031 — size the wrapper at the longest form the render path could emit
    const mode = renderableCandidates.some(m => m.metadata?.archiveRender?.mode === 'split')
      ? 'split'
      : undefined;
    const foreign = renderableCandidates.some(m => m.metadata?.archiveRender?.foreign === true);
    const superseded = renderableCandidates.some(
      m => m.metadata?.supersession?.superseded === true
    );
    const sharedText = renderableCandidates.some(candidateHasSharedText);
    const wrapperOverhead = countTextTokens(
      getMemoryWrapperOverheadText(mode, { foreign, superseded, sharedText })
    );
    const budgetRemaining = tokenBudget - wrapperOverhead;

    if (budgetRemaining <= 0) {
      logger.warn({ tokenBudget, wrapperOverhead }, 'Budget too small even for wrapper overhead');
      return {
        selectedMemories: [],
        tokensUsed: 0,
        memoriesDropped: memories.length,
        droppedDueToSize: 0,
      };
    }

    // Iterate through renderable candidates (already sorted by relevance from pgvector)
    for (const memory of renderableCandidates) {
      // Count tokens for this specific memory entry
      const memoryText = formatSingleMemory(memory, timezone, names);
      const memoryTokens = countTextTokens(memoryText);

      // Check if adding this memory would exceed budget
      if (tokensUsed + memoryTokens <= budgetRemaining) {
        selectedMemories.push(memory);
        tokensUsed += memoryTokens;
      } else {
        // Memory doesn't fit - track if it's due to size vs budget exhausted
        if (memoryTokens > budgetRemaining) {
          droppedDueToSize++;
          logger.debug(
            { memoryTokens, budgetRemaining, relevanceScore: memory.metadata?.score },
            'Skipping oversized memory'
          );
        }
        // Continue checking - smaller memories might still fit
      }
    }

    const memoriesDropped = memories.length - selectedMemories.length;

    if (memoriesDropped > 0) {
      logger.info(
        {
          selected: selectedMemories.length,
          dropped: memoriesDropped,
          droppedDueToSize,
          tokensUsed,
          tokenBudget,
        },
        'Selection complete - some memories dropped due to token budget'
      );
    }

    return {
      selectedMemories,
      tokensUsed: tokensUsed + wrapperOverhead,
      memoriesDropped,
      droppedDueToSize,
    };
  }

  /**
   * Calculate the token budget for memories
   *
   * Uses MEMORY_TOKEN_BUDGET_RATIO as a hard cap, but dynamically allocates
   * more to memories if history is short (unused history budget → memories),
   * and under history CONTENTION keeps a floor
   * (MEMORY_CONTENTION_FLOOR_RATIO of the shared space) rather than starving
   * to zero — memories are charged only for history that can actually ship,
   * and history absorbs the squeeze downstream.
   *
   * This prevents wasting context window when:
   * - Starting a new conversation (empty/short history)
   * - History is very brief
   * ...and prevents zero-memory turns in busy channels (long fetched history).
   *
   * @param contextWindowTokens - Total context window size
   * @param systemPromptBaseTokens - Tokens for system prompt base (without memories/history)
   * @param currentMessageTokens - Tokens for current user message
   * @param historyTokens - Estimated tokens for conversation history
   * @returns Token budget for memories
   */
  calculateMemoryBudget(
    contextWindowTokens: number,
    systemPromptBaseTokens?: number,
    currentMessageTokens?: number,
    historyTokens?: number
  ): number {
    // Hard cap: never exceed this ratio of context window
    const hardCap = Math.floor(contextWindowTokens * AI_DEFAULTS.MEMORY_TOKEN_BUDGET_RATIO);

    // If we don't have component sizes, use the hard cap
    if (
      systemPromptBaseTokens === undefined ||
      currentMessageTokens === undefined ||
      historyTokens === undefined
    ) {
      return hardCap;
    }

    // Joint allocation over the shared memory+history space. historyTokens is
    // the PRE-truncation count of the full fetched history — charging memories
    // for all of it starves them to zero exactly in busy channels, even though
    // history is truncated downstream anyway. So memories are only charged for
    // history that can actually ship (min(historyTokens, sharedSpace)), and
    // under contention they keep a floor while history absorbs the squeeze
    // (selectHistory recomputes its budget AFTER memories lock in, so the
    // window invariant holds by construction): recency yields to identity at
    // the margin.
    const safetyMargin = Math.floor(contextWindowTokens * AI_DEFAULTS.RESPONSE_SAFETY_MARGIN_RATIO);
    const sharedSpace =
      contextWindowTokens - systemPromptBaseTokens - currentMessageTokens - safetyMargin;
    const contentionFloor = Math.floor(sharedSpace * AI_DEFAULTS.MEMORY_CONTENTION_FLOOR_RATIO);
    const budget = Math.max(
      0,
      Math.min(hardCap, Math.max(contentionFloor, sharedSpace - historyTokens))
    );

    logger.debug(
      {
        contextWindowTokens,
        systemPromptBaseTokens,
        currentMessageTokens,
        historyTokens,
        safetyMargin,
        sharedSpace,
        contentionFloor,
        hardCap,
        budget,
      },
      'Calculated dynamic memory budget (joint allocation)'
    );

    return budget;
  }

  /**
   * Count total tokens in conversation history
   *
   * Sums the same per-entry measurement the selection loops spend against, so
   * the number that SIZES the history budget and the number that SPENDS it
   * cannot disagree.
   *
   * @param rawHistory - Raw conversation history
   * @param personalityName - Personality name for formatting (determines speaker name)
   * @param responderPersonalityId - The responding personality's id, so the
   *   measured shape matches the rendered one for rows carrying their own id
   * @param render - This turn's captured real-message render settings
   *   (`realMessagesEnabled`, `headerSpoofNeutralizeEnabled`, `headerIdTags`),
   *   bundled together. `realMessagesEnabled` selects the per-entry measure:
   *   the real-message form (flag-on) or the XML form (flag-off, default);
   *   must be the SAME value the shipped selection sees this turn — see
   *   `PreselectedHistory.realMessagesEnabled`'s doc-comment for why.
   *   `headerIdTags` (empty when flag-off, or when the roster has no
   *   collisions) is threaded through to `measureHistoryEntryRealTokens` so
   *   the flag-on measure charges the SAME tag bytes the shipped render would
   *   actually pay — the map is window-level and already in scope wherever
   *   this turn's `realMessagesEnabled` value is, so there is no over-measure
   *   reason to assume a worst case here (contrast the gap line, which
   *   genuinely cannot be derived per-entry).
   * @returns Total tokens for all history messages (using tiktoken)
   */
  countHistoryTokens(
    rawHistory: StructuredHistoryEntry[] | undefined,
    personalityName: string,
    responderPersonalityId: string | undefined,
    render: RealRenderSettings
  ): number {
    if (!rawHistory || rawHistory.length === 0) {
      return 0;
    }

    const allPersonalityNames = collectPersonalityNames(rawHistory, personalityName);
    const { realMessagesEnabled } = render;

    let totalTokens = 0;
    for (const entry of rawHistory) {
      totalTokens += realMessagesEnabled
        ? measureHistoryEntryRealTokens(entry, {
            personalityName,
            allPersonalityNames,
            responderPersonalityId,
            ...render,
          })
        : measureHistoryEntryTokens(
            entry,
            personalityName,
            allPersonalityNames,
            responderPersonalityId,
            realMessagesEnabled
          );
    }

    return totalTokens;
  }
}
