/**
 * Content Budget Manager
 *
 * Delegate class responsible for token budget allocation and content selection
 * within the context window. Extracted from ConversationalRAGService to reduce
 * file size and separate concerns.
 */

import type { HumanMessage } from '@langchain/core/messages';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { contentToText } from '../utils/baseMessageContent.js';
import { buildHistoryMessageIdSet } from '../jobs/utils/conversationUtils.js';
import type { ResponderIdentity } from '../jobs/utils/conversationTypes.js';
import type { PromptBuilder } from './PromptBuilder.js';
import type { ContextWindowManager } from './context/ContextWindowManager.js';
import {
  buildShippedHistoryMessages,
  computeHeaderIdTags,
} from './context/shippedHistoryMessages.js';
import { logBudgetAllocation } from './budgetAllocationLog.js';
import { selectFacts } from './factBudget.js';
import type {
  BudgetAllocationOptions,
  BudgetAllocationResult,
  FactForPrompt,
  MemoryDocument,
  ParticipantInfo,
  PreselectedHistory,
} from './ConversationalRAGTypes.js';
import type { RealRenderSettings } from './context/RealMessagesBuilder.js';

const logger = createLogger('ContentBudgetManager');

/**
 * The active speaker's pronouns for the `<from>` tag, read from the roster
 * already in hand — the map is keyed by resolvedPersonaId, which is what
 * `context.activePersonaId` holds. Undefined when the speaker has no persona ID,
 * is absent from the roster, or declares no pronouns. Exported so the eval
 * harness derives the value the same way production does instead of
 * re-implementing the lookup.
 */
export function activeSpeakerPronouns(
  participantPersonas: Map<string, ParticipantInfo>,
  activePersonaId: string | undefined
): string | undefined {
  if (activePersonaId === undefined || activePersonaId.length === 0) {
    return undefined;
  }
  return participantPersonas.get(activePersonaId)?.pronouns;
}

export class ContentBudgetManager {
  constructor(
    private readonly promptBuilder: PromptBuilder,
    private readonly contextWindowManager: ContextWindowManager
  ) {}

  /**
   * Select history BEFORE memory retrieval. The memory budget uses the same
   * formula as always (contention floor preserved: recency yields to identity
   * at the margin) but as a RESERVE, so the history budget — and therefore the
   * exact set of shipped messages — no longer depends on what retrieval
   * returns. Known behavioral delta vs the old order: when memories underuse
   * their reserve AND history exceeds the reserve-based budget, a few oldest
   * messages truncate that previously squeaked in — but they become
   * LTM-reachable by construction (the safe direction).
   */
  preselectHistory(
    opts: Omit<BudgetAllocationOptions, 'retrievedMemories' | 'facts'>
  ): PreselectedHistory {
    const { personality, context } = opts;
    const contextWindowTokens = opts.effectiveContextWindowTokens;

    // Read ONCE per turn, here, and carried to `allocate` on the returned
    // PreselectedHistory: the base-token measurement below and the final
    // system message built in `allocate` must see the SAME flag value, or the
    // budget identity this class maintains (systemPromptBaseTokens must equal
    // what the shipped system message actually costs) breaks exactly like it
    // would if the two calls saw different `participantPersonas`.
    //
    // `opts.realMessagesEnabled` is the value the caller captured even earlier
    // this turn (before the reference-formatting chain, which runs upstream of
    // this method) — using it here keeps the WHOLE turn on one read of the
    // flag instead of two. The fallback read exists for direct/test callers
    // that construct `PreselectedHistory` without threading a captured value.
    const realMessagesEnabled = opts.realMessagesEnabled ?? this.isRealMessagesEnabled();
    // Same capture-once contract as `realMessagesEnabled` above — see that
    // line's comment for why a direct/test caller's fallback read exists.
    const headerSpoofNeutralizeEnabled =
      opts.headerSpoofNeutralizeEnabled ?? this.isHeaderSpoofNeutralizeEnabled();

    // Cast is safe: buildBaseComponents reads only prompt/message inputs,
    // never the omitted retrieval fields (retrievedMemories/facts) — they
    // don't exist yet at pre-pass time, which is the whole point. If
    // buildBaseComponents ever grows a retrieval-field read, narrow its
    // parameter type instead of widening this call.
    const { currentMessage, contentForStorage, systemPromptBaseTokens } = this.buildBaseComponents(
      opts as BudgetAllocationOptions,
      realMessagesEnabled
    );
    const currentMessageTokens = this.promptBuilder.countTokens(
      contentToText(currentMessage.content)
    );

    // One object, used by BOTH the pre-measure and the shipped selection below.
    // The budget identity holds only if the two see identical inputs, so the
    // responder identity is built once rather than twice.
    const responder: ResponderIdentity = { name: personality.name, id: personality.id };

    // Computed ONCE per turn, right after realMessagesEnabled and the
    // responder identity — for exactly the reason realMessagesEnabled itself
    // is captured once: the pre-measure below and the shipped render in
    // `allocate` must see the SAME map or the budget identity breaks. Empty
    // flag-off, so every downstream consumer charges/renders nothing extra.
    const headerIdTags = computeHeaderIdTags({
      participants: [...opts.participantPersonas.values()],
      rawConversationHistory: context.rawConversationHistory,
      responderName: personality.name,
      responderPersonalityId: personality.id,
      realMessagesEnabled,
    });

    const render: RealRenderSettings = {
      realMessagesEnabled,
      headerSpoofNeutralizeEnabled,
      headerIdTags,
      timezone: context.userTimezone,
    };

    const historyTokens = this.contextWindowManager.countHistoryTokens(
      context.rawConversationHistory,
      responder,
      render
    );
    const memoryReserve = this.contextWindowManager.calculateMemoryBudget(
      contextWindowTokens,
      systemPromptBaseTokens,
      currentMessageTokens,
      historyTokens
    );

    const historyBudget = Math.max(
      0,
      contextWindowTokens - systemPromptBaseTokens - currentMessageTokens - memoryReserve
    );

    const {
      serializedHistory,
      historyTokensUsed,
      messagesDropped,
      crossChannelMessagesIncluded,
      selectedEntries,
      crossChannelXml,
    } = this.contextWindowManager.selectAndSerializeHistory(
      context.rawConversationHistory,
      responder,
      historyBudget,
      {
        crossChannelGroups: context.crossChannelHistory,
        currentEnvironment: context.environment,
        ...render,
      }
    );

    const selectedTimestamps = selectedEntries
      .map(entry => (entry.createdAt !== undefined ? new Date(entry.createdAt).getTime() : NaN))
      .filter(ts => Number.isFinite(ts));
    const oldestSelectedTs =
      selectedTimestamps.length > 0
        ? selectedTimestamps.reduce((min, ts) => Math.min(min, ts), Infinity)
        : undefined;

    return {
      currentMessage,
      contentForStorage,
      systemPromptBaseTokens,
      currentMessageTokens,
      memoryReserve,
      historyBudget,
      serializedHistory,
      historyTokensUsed,
      messagesDropped,
      crossChannelMessagesIncluded,
      oldestSelectedTs,
      shippedMessageIds: buildHistoryMessageIdSet(selectedEntries),
      selectedEntries,
      crossChannelXml,
      realMessagesEnabled,
      headerSpoofNeutralizeEnabled,
      headerIdTags,
    };
  }

  /**
   * The single sanctioned read of the `realMessagesEnabled` runtime flag (PR
   * 2.3 of the prompt-assembly epic) — every other consumer in the ai-worker
   * takes this turn's value as a threaded parameter instead of reading the
   * setting itself. Callers capture it ONCE per turn, upstream of every
   * flag-dependent decision (reference formatting, `preselectHistory`,
   * `allocate`), and thread the SAME captured value everywhere — a live flip
   * mid-turn must not mix modes within one assembled prompt.
   */
  isRealMessagesEnabled(): boolean {
    return getSystemSetting('realMessagesEnabled') === true;
  }

  /**
   * The single sanctioned read of the `headerSpoofNeutralizeEnabled` kill
   * switch. Same contract as {@link isRealMessagesEnabled}: callers capture it
   * ONCE per turn, upstream, and thread the captured value — a mid-turn flip
   * must not mix modes within one assembled prompt. Pinned by
   * `ConversationalRAGService.test.ts`'s once-per-turn read counts.
   */
  isHeaderSpoofNeutralizeEnabled(): boolean {
    return getSystemSetting('headerSpoofNeutralizeEnabled') === true;
  }

  /**
   * STM/LTM dedup at selection time — the authoritative filter (the query
   * cutoff over-retrieves past the boundary to catch memory-persistence lag).
   * Keep a memory iff:
   *   - it predates the oldest SHIPPED current-channel message (exact time
   *     baseline, strict — no buffer band), OR
   *   - it is a current-channel memory whose source messages were all DROPPED
   *     (has messageIds, none shipped) — the rescue that closes the hole.
   * The rescue is CHANNEL-SCOPED: without that, memories of shipped
   * cross-channel content would re-enter as duplication (their ids are not in
   * the shipped-current set). Legacy id-less rows get only the time baseline —
   * today's semantics. No filter when nothing shipped.
   */
  private filterShippedMemories(
    memories: MemoryDocument[],
    preselected: PreselectedHistory,
    currentChannelId: string | undefined
  ): MemoryDocument[] {
    const { oldestSelectedTs, shippedMessageIds } = preselected;
    if (oldestSelectedTs === undefined) {
      return memories;
    }
    const kept = memories.filter(memory => {
      // createdAt is string | number by type; normalize once so a
      // string-stamped memory that predates the boundary cannot silently
      // fall through to the (stricter) rescue branch and be dropped — that
      // would be the exact coverage-loss class this filter exists to close.
      const createdAtRaw = memory.metadata?.createdAt;
      const createdAtMs = createdAtRaw !== undefined ? new Date(createdAtRaw).getTime() : NaN;
      // Strict `<` is deliberate at the exact-tie boundary: a memory stamped
      // bitwise-equal to the oldest SHIPPED entry's time temporally
      // corresponds to shipped content, so the time baseline does not keep it
      // (conservative dedup side) — only the id rescue below can. Do not
      // relax to `<=`.
      if (Number.isFinite(createdAtMs) && createdAtMs < oldestSelectedTs) {
        return true;
      }
      const messageIds = memory.metadata?.messageIds;
      const channelId = memory.metadata?.channelId;
      return (
        currentChannelId !== undefined &&
        channelId === currentChannelId &&
        Array.isArray(messageIds) &&
        messageIds.length > 0 &&
        !messageIds.some(id => shippedMessageIds.has(id))
      );
    });
    if (kept.length < memories.length) {
      logger.info(
        {
          retrieved: memories.length,
          kept: kept.length,
          filtered: memories.length - kept.length,
          oldestSelectedTs,
        },
        'STM/LTM selection filter dropped shipped-range memories'
      );
    }
    return kept;
  }

  /**
   * Allocate token budgets and select memories/history within constraints
   *
   * This method orchestrates the complex process of fitting content into
   * the context window:
   * 1. Build base system prompt to calculate fixed overhead
   * 2. Calculate and allocate memory budget
   * 3. Select memories within budget
   * 4. Calculate and allocate history budget
   * 5. Select and serialize history
   * 6. Rebuild the final human message (volatile prefix carrying the selected
   *    memories/facts) alongside a system message carrying the serialized
   *    history
   */
  allocate(opts: BudgetAllocationOptions, preselected: PreselectedHistory): BudgetAllocationResult {
    const { processedPersonality, participantPersonas, context } = opts;
    const contextWindowTokens = opts.effectiveContextWindowTokens;

    // History was selected BEFORE retrieval (preselectHistory) so the exact
    // shipped boundary informed the LTM query; here memories are dedup-filtered
    // against what actually shipped, then selected into the reserve.
    const {
      contentForStorage,
      systemPromptBaseTokens,
      currentMessageTokens,
      serializedHistory,
      historyTokensUsed,
      historyBudget,
      messagesDropped,
      crossChannelMessagesIncluded,
      selectedEntries,
      crossChannelXml,
      realMessagesEnabled,
      headerSpoofNeutralizeEnabled,
      headerIdTags,
    } = preselected;

    const dedupedMemories = this.filterShippedMemories(
      opts.retrievedMemories,
      preselected,
      context.channelId
    );

    // Select memories + facts within the reserve (facts get a reserved sub-budget)
    const {
      relevantMemories,
      memoryTokensUsed,
      memoriesDroppedCount,
      selectedFacts,
      factTokensUsed,
    } = this.selectMemories(opts, dedupedMemories, preselected.memoryReserve);

    // Build the FINAL messages. The system message carries only the stable
    // tiers + history; every V-tier block — including the just-selected
    // memories/facts — renders into the human message's volatile prefix, so
    // the final human message must be rebuilt HERE, after selection. (The
    // pre-pass message from buildBaseComponents lacks the memory blocks by
    // construction; shipping it would silently drop everything retrieval
    // just paid for.)
    // Note: Image descriptions are inline in serializedHistory (via injectImageDescriptions)
    const finalVolatilePrefix = this.promptBuilder.buildVolatilePrefix({
      personality: processedPersonality,
      context,
      referencedMessagesFormatted: opts.referencedMessagesDescriptions,
      facts: selectedFacts,
      relevantMemories,
      emojiLegendRows: context.emojiLegendRows,
    });
    const { message: currentMessage } = this.promptBuilder.buildHumanMessage(
      opts.userMessage,
      opts.processedAttachments,
      {
        activePersonaName: context.activePersonaName,
        volatilePrefix: finalVolatilePrefix,
        activePersonaId: context.activePersonaId,
        activePersonaPronouns: activeSpeakerPronouns(participantPersonas, context.activePersonaId),
        discordUsername: context.discordUsername,
        personalityName: processedPersonality.name,
        triggerEmbedsXml: context.triggerEmbedsXml,
      }
    );
    // Flag-on: the system message's `chat_log` section must render EMPTY
    // (real messages carry history instead) — but `serializedHistory` itself
    // (returned below, unchanged) keeps carrying the full XML in BOTH modes,
    // because diagnostics/prefix-cache observability read it regardless of
    // which container ships it. Only this ONE build call gets the empty
    // string; nothing else in this method may re-derive from it.
    const { message: systemPrompt, sections: systemPromptSections } =
      this.promptBuilder.buildSystemMessage({
        personality: processedPersonality,
        context,
        participantPersonas,
        serializedHistory: realMessagesEnabled ? '' : serializedHistory,
        realMessagesEnabled,
      });

    // Real-message form of the shipped history, built ONLY flag-on. This
    // class does not measure here — the budget upstream (`ContextWindowManager
    // .selectCurrentChannelEntries`) already measured the real-message form
    // this same selection would produce, via `measureHistoryEntryRealTokens`;
    // rebuilding it here is the deliberate re-measure `preselectHistory`'s
    // doc-comment describes, not a second estimate. `headerIdTags` is the
    // SAME map `preselectHistory` computed once via `computeHeaderIdTags` —
    // never recomputed here — so the tags this render ships and the ones the
    // pre-measure charged for cannot disagree. The real-message assembly
    // itself lives in `buildShippedHistoryMessages` (extracted purely to keep
    // this file under `max-lines`).
    const { historyMessages, crossChannelMessage } = buildShippedHistoryMessages({
      selectedEntries,
      crossChannelXml,
      responderName: processedPersonality.name,
      responderPersonalityId: processedPersonality.id,
      realMessagesEnabled,
      headerSpoofNeutralizeEnabled,
      headerIdTags,
      timezone: context.userTimezone,
      telemetry: { channelId: context.channelId, requestId: context.requestId },
    });

    logBudgetAllocation({
      contextWindowTokens,
      systemPromptBaseTokens,
      currentMessageTokens,
      memoryTokensUsed,
      memoryTokensTotal: this.countMemoryTokensSafe(opts.retrievedMemories),
      historyBudget,
      historyTokensUsed,
      messagesDropped,
      crossChannelMessagesIncluded:
        opts.context.crossChannelHistory !== undefined ? crossChannelMessagesIncluded : undefined,
    });

    return {
      relevantMemories,
      selectedFacts,
      serializedHistory,
      systemPrompt,
      systemPromptSections,
      currentMessage,
      memoryTokensUsed,
      factTokensUsed,
      historyTokensUsed,
      memoriesDroppedCount,
      messagesDropped,
      contentForStorage,
      // Attach whenever cross-channel was enabled this turn (groups defined,
      // even if empty). The empty case must be surfaced — "enabled but found
      // 0 msgs" is the silent-skip that hides bugs in the time-filter / fetch
      // path. Disabled turns omit the field entirely (groups === undefined).
      ...(opts.context.crossChannelHistory !== undefined ? { crossChannelMessagesIncluded } : {}),
      // Flag-OFF: both fields absent entirely — byte-parity means nothing new
      // for `invokeModelAndClean` to splice into the message array, not an
      // empty array it still has to check. Flag-ON: `historyMessages` is
      // always present (possibly `[]` if nothing survived selection);
      // `crossChannelMessage` only when the XML was non-empty.
      ...(realMessagesEnabled ? { historyMessages } : {}),
      ...(realMessagesEnabled && crossChannelMessage !== undefined ? { crossChannelMessage } : {}),
    };
  }

  /**
   * Measurement pre-pass. The human message is built with the PRE-RETRIEVAL
   * volatile prefix (context + participants + references — everything knowable
   * before memory retrieval), so `currentMessageTokens` counts the V-tier
   * content exactly once, in the container that ships it. Memories/facts are
   * absent by design (not retrieved yet); they spend from the memory reserve
   * and land in the FINAL human message built in `allocate`.
   * `systemPromptBaseTokens` is the stable S0+S1 prefix only (no history yet).
   */
  private buildBaseComponents(
    opts: BudgetAllocationOptions,
    realMessagesEnabled: boolean
  ): {
    currentMessage: HumanMessage;
    contentForStorage: string;
    systemPromptBaseTokens: number;
  } {
    const {
      processedPersonality,
      participantPersonas,
      context,
      userMessage,
      processedAttachments,
      referencedMessagesDescriptions,
    } = opts;

    const volatilePrefix = this.promptBuilder.buildVolatilePrefix({
      personality: processedPersonality,
      context,
      referencedMessagesFormatted: referencedMessagesDescriptions,
      emojiLegendRows: context.emojiLegendRows,
    });

    const { message: currentMessage, contentForStorage } = this.promptBuilder.buildHumanMessage(
      userMessage,
      processedAttachments,
      {
        activePersonaName: context.activePersonaName,
        volatilePrefix,
        activePersonaId: context.activePersonaId,
        activePersonaPronouns: activeSpeakerPronouns(participantPersonas, context.activePersonaId),
        discordUsername: context.discordUsername,
        personalityName: processedPersonality.name,
        triggerEmbedsXml: context.triggerEmbedsXml,
      }
    );

    // The roster MUST be passed here as well as at the shipped-message call in
    // `allocate`. The budget identity (contextWindow − systemPromptBase −
    // currentMessage − memoryReserve) holds only if both calls see the same
    // input; measuring a base without the roster under-counts it and inflates
    // the history budget by exactly the roster's size. Same requirement now
    // applies to `realMessagesEnabled`: flag-on adds the S0 constraint (D6a)
    // and the S1 roster note (D6b), so measuring the base with the WRONG flag
    // value under- or over-counts it by exactly those bytes.
    const systemPromptBaseOnly = this.promptBuilder.buildSystemMessage({
      personality: processedPersonality,
      context,
      participantPersonas,
      realMessagesEnabled,
    });

    const systemPromptBaseTokens = this.promptBuilder.countTokens(
      contentToText(systemPromptBaseOnly.message.content)
    );

    return { currentMessage, contentForStorage, systemPromptBaseTokens };
  }

  private selectMemories(
    opts: BudgetAllocationOptions,
    dedupedMemories: MemoryDocument[],
    memoryBudget: number
  ): {
    relevantMemories: MemoryDocument[];
    memoryTokensUsed: number;
    memoriesDroppedCount: number;
    selectedFacts: FactForPrompt[];
    factTokensUsed: number;
  } {
    const { personality, context } = opts;

    // Shared by both facts and split-note episodes, so the sized text resolves
    // the same {user}/{assistant} placeholders the rendered text resolves —
    // otherwise sizing and rendering disagree on split notes with linked facts.
    const names = {
      subjectName: context.activePersonaName,
      personalityName: personality.name,
      discordUsername: context.discordUsername,
      // @spec MEM-ARCH-032 — the responder id is the comparand foreign-fact
      // detection needs at the sizing site as well as the render site.
      // The responder id is what lets a foreign fact's SIZED text match its
      // RENDERED text — without it, budgeting would charge the responder-named
      // form while the render emits the author-named form.
      personalityId: personality.id,
    };

    // Facts take their reserved slice FIRST; episodes get the remainder — so a
    // dense cluster of short facts can't starve verbose episodes, and vice versa.
    const { selectedFacts, factTokensUsed } = selectFacts(
      opts.facts ?? [],
      memoryBudget,
      text => this.promptBuilder.countTokens(text),
      names
    );
    const episodeBudget = Math.max(0, memoryBudget - factTokensUsed);

    const {
      selectedMemories: relevantMemories,
      tokensUsed: memoryTokensUsed,
      memoriesDropped: memoriesDroppedCount,
      droppedDueToSize,
    } = this.contextWindowManager.selectMemoriesWithinBudget(
      dedupedMemories,
      episodeBudget,
      context.userTimezone,
      names
    );

    if (memoriesDroppedCount > 0 || selectedFacts.length > 0) {
      logger.info(
        {
          kept: relevantMemories.length,
          total: dedupedMemories.length,
          tokensUsed: memoryTokensUsed,
          budget: memoryBudget,
          episodeBudget,
          dropped: memoriesDroppedCount,
          oversized: droppedDueToSize,
          factsKept: selectedFacts.length,
          factsRetrieved: opts.facts?.length ?? 0,
          factTokensUsed,
        },
        'Memory budget applied'
      );
    }

    return {
      relevantMemories,
      memoryTokensUsed,
      memoriesDroppedCount,
      selectedFacts,
      factTokensUsed,
    };
  }

  /**
   * Safely count memory tokens, returning 0 if no memories
   */
  private countMemoryTokensSafe(memories: MemoryDocument[]): number {
    if (memories.length === 0) {
      return 0;
    }
    return this.promptBuilder.countMemoryTokens(memories);
  }
}
