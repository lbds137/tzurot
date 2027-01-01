/**
 * Prompt Builder - Builds the cacheable system message (constraints, personality
 * identity, protocol, location, participants, chat log) and the human message,
 * whose volatile prefix carries the per-request content (datetime, facts,
 * memories, referenced messages).
 */

import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { type MessageContent } from '@tzurot/common-types/types/ai';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type VolatileSectionId } from '@tzurot/common-types/constants/promptSections';
import { formatFullDateTime } from '@tzurot/common-types/utils/dateFormatting';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { escapeXmlContent } from '@tzurot/common-types/utils/promptSanitizer';
import type {
  MemoryDocument,
  ConversationContext,
  ParticipantInfo,
  FactForPrompt,
} from './ConversationalRAGTypes.js';
import type { ProcessedAttachment } from './MultimodalProcessor.js';
import { formatParticipantsContext } from './prompt/ParticipantFormatter.js';
import { extractCharacterParticipants } from '../jobs/utils/participantUtils.js';
import { formatEmbedsSection } from '../jobs/utils/xmlMetadataFormatters.js';
import { formatMemoriesContextWithStats, formatFactsContext } from './prompt/MemoryFormatter.js';
import { dropFactsCoveredByArchive } from './prompt/dropFactsCoveredByArchive.js';
import { layoutSections, type PromptSection, type SectionDescription } from './prompt/sections.js';
import { formatPersonalityFields } from './prompt/PersonalityFieldsFormatter.js';
import { formatVoiceAnchor } from './prompt/VoiceAnchorFormatter.js';
import { formatRecentDays } from './prompt/RecentDaysFormatter.js';
import {
  formatEnvironmentContext,
  formatCurrentLocationLine,
} from './prompt/EnvironmentFormatter.js';
import { buildAttachmentDescriptions } from './RAGUtils.js';
import {
  PLATFORM_CONSTRAINTS,
  buildIdentityConstraints,
  buildOutputConstraints,
} from './prompt/HardcodedConstraints.js';
import {
  buildDisambiguatedDisplayName,
  buildMessageWithAttachments,
  wrapWithSpeakerIdentification,
  formatComplexMessageContent,
} from './prompt/MessageFormatters.js';
import * as tokenCounters from './prompt/TokenCounters.js';
import { buildSearchQuery } from './prompt/SearchQueryBuilder.js';
import { logDetailedPromptAssembly } from './prompt/PromptLogger.js';
import { buildEmojiLegendSection } from './context/emojiAssetLegend.js';
import type { AssetDescriptionRow } from './multimodal/AssetDescriptionStore.js';

const logger = createLogger('PromptBuilder');

/**
 * Options for building the system message — the CACHEABLE container.
 * Carries only stable-tier inputs plus history; everything per-request
 * volatile renders via {@link PromptBuilder.buildVolatilePrefix} instead.
 */
interface BuildSystemMessageOptions {
  personality: LoadedPersonality;
  /** Needed for persona-name resolution on the legacy protocol path. */
  context: ConversationContext;
  /**
   * Keyed by resolvedPersonaId (a UUID) — see `ParticipantInfo`/`PersonaLoadResult`
   * in ConversationalRAGTypes.ts. Renders the roster ahead of `chat_log`, where
   * the from_id bindings the log uses are resolvable in the same container.
   */
  participantPersonas: Map<string, ParticipantInfo>;
  serializedHistory?: string;
  /**
   * PR 2.3 rollout flag (`realMessagesEnabled`). Default false so every
   * existing caller (`voiceArms.ts`'s frozen arm B, `ContentBudgetManager`'s
   * pre-flag call sites once threaded) keeps today's bytes without an edit.
   * Threads to `buildOutputConstraints` (S0) and `formatParticipantsContext`
   * (S1) — the two flag-gated prompt-text additions (D6 of the PR 2.3 build
   * spec). Does NOT itself decide whether `chat_log` renders — that is
   * `serializedHistory` being `''` vs. populated, decided by the caller.
   */
  realMessagesEnabled?: boolean;
}

/** Options for building the V-tier prefix of the current user message. */
interface BuildVolatilePrefixOptions {
  personality: LoadedPersonality;
  context: ConversationContext;
  referencedMessagesFormatted?: string;
  /** Distilled active facts for the `<facts>` block (empty/absent = no block). */
  facts?: FactForPrompt[];
  relevantMemories?: MemoryDocument[];
  /**
   * Durable captions for the window's custom emoji, newest ref first, read by
   * ContextStep off `discord_asset_descriptions`. Absent/empty renders no
   * `<emoji_legend>` section at all.
   */
  emojiLegendRows?: AssetDescriptionRow[];
}

/**
 * Build the `<chat_log>` section with its role legend. The legend is stated
 * where the roles are used: sibling personas render as role="character"
 * (never "assistant"), so the model can't mistake another character's lines
 * for its own in multi-persona channels. Empty history → empty string.
 */
function buildChatLogSection(
  serializedHistory: string | undefined,
  personalityName: string
): string {
  if (serializedHistory === undefined || serializedHistory.length === 0) {
    return '';
  }
  return `<chat_log>
<instruction>The conversation so far. Each message's role says who wrote it: role="assistant" marks your own earlier lines (${escapeXmlContent(personalityName)}); role="user" marks humans (match from_id to the <participants> roster above); role="character" marks a different AI character — a conversation peer, never you (its from_id matches the roster too).</instruction>
${serializedHistory}
</chat_log>`;
}

export class PromptBuilder {
  /**
   * Build search query for memory retrieval
   *
   * Uses actual transcription/description for voice messages and images,
   * includes referenced message content for better memory recall,
   * and optionally includes recent conversation history for context-aware LTM search.
   *
   * The recentHistoryWindow solves the "pronoun problem" where users say things like
   * "what do you think about that?" - without context, LTM search can't find relevant memories.
   */
  buildSearchQuery(
    userMessage: string,
    processedAttachments: ProcessedAttachment[],
    referencedMessagesText?: string,
    recentHistoryWindow?: string
  ): string {
    return buildSearchQuery(
      userMessage,
      processedAttachments,
      referencedMessagesText,
      recentHistoryWindow
    );
  }

  /**
   * Build human message with attachments and references
   *
   * For both images and voice messages, we use text descriptions instead of
   * raw media data. This matches how we handle conversation history and:
   * - Simplifies the code (no multimodal complexity)
   * - Reduces API costs (vision/audio APIs are expensive)
   * - Provides consistent behavior between current turn and history
   *
   * The message includes speaker identification via a <from> tag to help the LLM
   * know who is speaking. The system message's roster is deliberately
   * speaker-independent so it stays in the provider's cache prefix, so it names
   * the participants but never which of them is talking now; chat_log entries
   * do name their own speaker (`from=` alongside `from_id=`, disambiguated per
   * line by `resolveSpeakerInfo`), but the live turn has no chat_log entry yet.
   * This tag is what identifies the speaker for that turn, carrying their id
   * and pronouns so it is self-describing without a lookup back into the roster.
   */
  buildHumanMessage(
    userMessage: string,
    processedAttachments: ProcessedAttachment[],
    options?: {
      activePersonaName?: string;
      /**
       * The V-tier block set from {@link buildVolatilePrefix}, prepended
       * BEFORE the `<from>`-wrapped user turn. Never escaped (system-generated
       * XML whose user-derived leaf values were escaped by each formatter) and
       * never stored — `contentForStorage` is captured before it attaches.
       */
      volatilePrefix?: string;
      activePersonaId?: string;
      /**
       * The speaker's pronouns, rendered as a `<from>` attribute. Absent when
       * the persona declares none — the roster's own `<pronouns>` element is
       * governed by the same rule.
       */
      activePersonaPronouns?: string;
      /** Discord username for disambiguation when persona name matches personality name */
      discordUsername?: string;
      /** Personality name for collision detection */
      personalityName?: string;
      /**
       * The trigger message's embeds as embed-XML strings, appended unescaped
       * to the escaped user content before speaker wrapping (same trust and
       * `<embeds>` rendering as history entries).
       */
      triggerEmbedsXml?: string[];
    }
  ): { message: HumanMessage; contentForStorage: string } {
    const {
      activePersonaName,
      volatilePrefix,
      activePersonaId,
      activePersonaPronouns,
      discordUsername,
      personalityName,
      triggerEmbedsXml,
    } = options ?? {};

    // Build message content with attachments
    let messageContent = userMessage;
    if (processedAttachments.length > 0) {
      // Coalesce is type-required, not defensive: buildAttachmentDescriptions returns
      // `string | undefined` but buildMessageWithAttachments takes `string`.
      const descriptions = buildAttachmentDescriptions(processedAttachments) ?? '';
      messageContent = buildMessageWithAttachments(userMessage, descriptions);
      logger.info(
        {
          attachmentCount: processedAttachments.length,
          hasUserText: userMessage.trim().length > 0 && userMessage !== 'Hello',
          attachmentTypes: processedAttachments.map(a => a.type),
        },
        'Built message with attachment descriptions'
      );
    }

    // Capture content BEFORE escaping and BEFORE the volatile prefix — this is
    // what persists to history/LTM, and V-tier content must never reach storage.
    const contentForStorage = messageContent;

    // Escape the user's content; the volatile prefix is system-generated XML
    // and is prepended AFTER the wrap, un-escaped. Trigger embeds (already
    // formatted by EmbedParser) append to the escaped text BEFORE the speaker
    // wrap so they stay unescaped inside `<from>` just like history `<embeds>`.
    const safeUserContent = `${escapeXmlContent(messageContent)}${formatEmbedsSection({ messageMetadata: { embedsXml: triggerEmbedsXml } })}`;

    // Add speaker identification around the user's turn only
    let turnContent = safeUserContent;
    if (activePersonaName !== undefined && activePersonaName.length > 0) {
      const displayName = buildDisambiguatedDisplayName(
        activePersonaName,
        personalityName,
        discordUsername
      );
      turnContent = wrapWithSpeakerIdentification(
        safeUserContent,
        displayName,
        activePersonaId,
        activePersonaPronouns
      );
    }

    // V prefix leads; the <from>-wrapped turn closes the message so the user's
    // actual words sit nearest the generation point.
    const finalContent =
      volatilePrefix !== undefined && volatilePrefix.length > 0
        ? turnContent.length > 0
          ? `${volatilePrefix}\n\n${turnContent}`
          : volatilePrefix
        : turnContent;

    return {
      message: new HumanMessage(finalContent),
      contentForStorage,
    };
  }

  /**
   * Build the system message — the CACHEABLE container (S0 → S1 → H).
   *
   * Order is placement-by-tier per the accepted architecture (§2.1): the
   * cross-persona-static S0 block leads so automatic-prefix providers share
   * those bytes across every persona; the per-persona S1 block follows;
   * `chat_log` (H) is last — it grows per turn, so everything before it stays
   * a stable prefix between turns. `location` and `participants` sit at the end
   * of the S1 run, ahead of `chat_log`, so the roster the log's from_id
   * attributes bind to is resolvable in the same container. The whole
   * `participants` block is byte-stable turn to turn — ordering, elements, and
   * notes are all roster-derived, with nothing tracking the current speaker
   * (see `formatParticipantsContext`). Per-request volatile
   * content (datetime, retrieval output, references) lives in
   * {@link buildVolatilePrefix}. The recency-tail
   * placement protocol/output_constraints held before this restructure was
   * deliberately traded for cacheability (the voice-consistency gate guards
   * the quality side; see the epic roadmap).
   *
   * The returned descriptions map each rendered section's tier and offset —
   * the diagnostic payload stores them so the prefix-diff tool can annotate a
   * cache-miss divergence with the section it landed in.
   */
  buildSystemMessage(options: BuildSystemMessageOptions): {
    message: SystemMessage;
    sections: SectionDescription[];
  } {
    const {
      personality,
      context,
      participantPersonas,
      serializedHistory,
      realMessagesEnabled = false,
    } = options;

    const { persona, protocol } = formatPersonalityFields(
      personality,
      context.activePersonaName !== undefined && context.activePersonaName.length > 0
        ? context.activePersonaName
        : 'User',
      personality.name,
      context.discordUsername
    );
    logger.debug(
      { personaLength: persona.length, protocolLength: protocol.length },
      'Persona and protocol lengths'
    );

    // Build <system_identity> section. personality.name is user-authored and
    // must be escaped — it was previously interpolated raw into <role>.
    // persona is per-field-escaped assembled XML; the outer escape here is a
    // defense-in-depth no-op on the (unprotected) internal field tags and
    // leaves already-escaped entities alone. The <character>/<system_identity>
    // BOUNDARY protection at the field-value escape is what stops breakout.
    const identitySection = `<system_identity>
<role>You are ${escapeXmlContent(personality.name)}.</role>
<character>
${escapeXmlContent(persona)}
</character>
</system_identity>`;

    // Identity constraints — static per persona. The name-collision note rides
    // inside the participants block below, which is where the roster it
    // disambiguates lives.
    const identityConstraintsSection = buildIdentityConstraints(
      personality.name,
      realMessagesEnabled
    );

    // Where the conversation is happening. Rendered here rather than in the
    // volatile prefix: the location is stable for the whole channel, so it
    // belongs in the cacheable prefix beside the roster it contextualizes.
    const locationSection =
      context.environment !== undefined && context.environment !== null
        ? formatEnvironmentContext(context.environment)
        : '<location type="dm">Direct Message (private one-on-one chat)</location>';

    // Conversation participants, carrying a name-collision note when any
    // roster member renders under the character's own name. Rendered ahead of
    // chat_log so the from_id bindings resolve within one container. Both the
    // roster and its notes are derived from the roster alone — never from the
    // current speaker — so this block is byte-stable across speaker changes;
    // the concrete "Name (@username)" disambiguation rides the volatile-tier
    // <from> tag instead (buildDisambiguatedDisplayName, above).
    // Sibling characters come from the FETCHED history, not the selected
    // subset, and both callers therefore see the same list — which is what the
    // budget identity in ContentBudgetManager.buildBaseComponents requires,
    // since the base measurement runs before history selection exists. Same
    // over-measure direction as `collectPersonalityNames`: a character present
    // only in a dropped entry keeps its roster line, which costs a few tokens
    // and keeps the block stable as the window slides.
    //
    // Current-channel history only, and cross-channel needs no equivalent: the
    // `<prior_conversations>` rows render through this same formatter, but
    // `getCrossChannelHistory` filters on a single `personalityId` — the
    // RESPONDER's, passed at ContextAssembler.ts's `personalityId:
    // personality.id` — so every one of those rows resolves to role="assistant"
    // and can never reach the character branch. Stated with its cite because a
    // reviewer raised it twice: the schema does carry `personalityId`, which
    // makes the gap look reachable until you read the query.
    const characters = extractCharacterParticipants(
      context.rawConversationHistory,
      personality.name,
      personality.id
    );
    const participantsSection = formatParticipantsContext(
      participantPersonas,
      personality.name,
      characters,
      context.characterBlurbs,
      realMessagesEnabled
    );

    // Conversation history as XML (legend lives in buildChatLogSection).
    // Flag-on ships `serializedHistory: ''` from the caller (real messages
    // carry the history instead), so this section already renders empty —
    // no separate omission branch needed (buildChatLogSection and
    // layoutSections both already treat an empty string as "omit").
    const chatLogSection = buildChatLogSection(serializedHistory, personality.name);

    // Protocol. Outer escape kept: it also covers the LEGACY raw-systemPrompt
    // path (author XML), and the <protocol> boundary protection stops
    // sub-section values escaping.
    const protocolSection =
      protocol.length > 0 ? `<protocol>\n${escapeXmlContent(protocol)}\n</protocol>` : '';

    const sections: PromptSection[] = [
      { id: 'platform_constraints', tier: 'S0', render: () => PLATFORM_CONSTRAINTS },
      {
        id: 'output_constraints',
        tier: 'S0',
        render: () => buildOutputConstraints(realMessagesEnabled),
      },
      { id: 'system_identity', tier: 'S1', render: () => identitySection },
      { id: 'identity_constraints', tier: 'S1', render: () => identityConstraintsSection },
      { id: 'protocol', tier: 'S1', render: () => protocolSection },
      { id: 'location', tier: 'S1', render: () => locationSection },
      { id: 'participants', tier: 'S1', render: () => participantsSection },
      { id: 'chat_log', tier: 'H', render: () => chatLogSection },
    ];

    const { text: fullSystemPrompt, descriptions: sectionDescriptions } = layoutSections(sections);

    logger.info(
      { sections: sectionDescriptions, total: fullSystemPrompt.length },
      'System prompt composition'
    );

    // Detailed prompt assembly logging (development only)
    logDetailedPromptAssembly({
      personality,
      persona,
      protocol,
      context,
      historyLength: serializedHistory?.length ?? 0,
      fullSystemPrompt,
    });

    return { message: new SystemMessage(fullSystemPrompt), sections: sectionDescriptions };
  }

  /**
   * Build the V-tier volatile prefix of the current user message: the datetime,
   * a compact current-location echo, retrieved facts and memories, and the
   * contextual references. The FULL location block and the participant roster
   * render in the system message instead — both are stable for the channel, so
   * re-rendering them whole per turn buys nothing.
   * Everything left here changes per request — placing it in the user
   * message keeps the system message byte-stable so the provider's prefix
   * cache actually hits (§2.2 of the accepted architecture; this placement is
   * also what ended the references double-render across both containers).
   *
   * Always non-empty: the `<context>` block renders unconditionally.
   */
  buildVolatilePrefix(options: BuildVolatilePrefixOptions): string {
    const { personality, context } = options;

    // Current date/time plus a one-line echo of the current channel, wrapped in
    // <context>. The full location block stays in the cacheable system prefix;
    // only this compact echo repeats here, because position matters: the
    // <location> blocks inside <prior_conversations> and the legacy location
    // spans inside memory content otherwise outnumber and out-position the
    // single system-message location, and the model anchors to the wrong
    // channel. Pinned by the volatile-prefix current_location tests below.
    const datetime = formatFullDateTime(new Date(), context.userTimezone);

    const contextSection = `<context>
<datetime>${datetime}</datetime>
${formatCurrentLocationLine(context.environment)}
</context>`;

    const names = {
      subjectName: context.activePersonaName,
      personalityName: personality.name,
      discordUsername: context.discordUsername,
      personalityId: personality.id,
    };

    const relevantMemories = options.relevantMemories ?? [];
    // @spec MEM-ARCH-008 — D10 dedup applies in split mode only
    // @spec MEM-ARCH-031 — dedup keys on rendered linked-fact ids; a mixed
    // own/foreign turn has notes (the own ones) that render NO linked facts
    // at all, so dedup must not fire unless EVERY note is split.
    const isSplitTurn =
      relevantMemories.length > 0 &&
      relevantMemories.every(m => m.metadata?.archiveRender?.mode === 'split');
    const facts = isSplitTurn
      ? dropFactsCoveredByArchive(options.facts ?? [], relevantMemories)
      : (options.facts ?? []);

    // Distilled active facts, rendered ahead of the historical archive.
    // Subject-bound to the triggering message's author — fact retrieval is
    // scoped to that persona, and unbound "the user" statements misattribute
    // in multi-user channels. Both names also resolve {user}/{assistant}
    // statement placeholders (extraction episodes are placeholder-templated).
    const factsContext = formatFactsContext(facts, names);

    // The pair's stored recent-days digest, rendered between facts and the
    // memory archive — its own order is pinned by the volatile-prefix
    // ordering test below.
    const recentDaysContext = formatRecentDays(context.recentDaysDigest);

    // Relevant memories from past interactions
    const { text: memoryContext, summary: archiveSummary } = formatMemoriesContextWithStats(
      relevantMemories,
      context.userTimezone,
      names
    );

    // Referenced messages (from replies and message links) — rendered ONLY
    // here; the system message never carries them.
    const referencesContext = options.referencedMessagesFormatted ?? '';

    // Restates the character's card register (traits/tone/examples) nearest
    // the generation point, rendered LAST so it sits closest to the live
    // turn. Cache-neutral: the V tier is uncached every request, unlike the
    // system message's copies of these same fields. Pinned by the ordering
    // test ("orders the volatile prefix context → facts → recent_days →
    // memories → references → voice_anchor") and the cacheability-invariant test
    // ("keeps every V-tier tag OUT of the system message").
    const voiceAnchor = formatVoiceAnchor(personality);

    // The id type requires every section here to have a declared audience.
    const sections: (PromptSection & { id: VolatileSectionId })[] = [
      { id: 'context', tier: 'V', render: () => contextSection },
      { id: 'facts', tier: 'V', render: () => factsContext },
      { id: 'recent_days', tier: 'V', render: () => recentDaysContext },
      { id: 'memory_archive', tier: 'V', render: () => memoryContext },
      { id: 'contextual_references', tier: 'V', render: () => referencesContext },
      // Captions for the window's custom emoji — one short line per distinct
      // emoji with a durable row, beside the chat log the markup appears in.
      // Empty when the window carries no described emoji (layoutSections omits
      // the section).
      {
        id: 'emoji_legend',
        tier: 'V',
        render: () => buildEmojiLegendSection(options.emojiLegendRows ?? []),
      },
      { id: 'voice_anchor', tier: 'V', render: () => voiceAnchor },
    ];

    const { text, descriptions } = layoutSections(sections);
    logger.info({ sections: descriptions, total: text.length }, 'Volatile prefix composition');
    // IDs and COUNTS only — never memory or fact text (00-critical.md § Logging).
    logger.info(archiveSummary, 'Memory archive render composition');
    return text;
  }

  /**
   * Format user message with context metadata
   */
  formatUserMessage(message: MessageContent, context: ConversationContext): string {
    // Add proxy message prefix if applicable
    const proxyPrefix =
      context.isProxyMessage === true &&
      context.userName !== undefined &&
      context.userName.length > 0
        ? `[Message from ${context.userName}]\n`
        : '';

    // Handle string messages directly
    if (typeof message === 'string') {
      return proxyPrefix + message || 'Hello';
    }

    // Handle complex message objects
    if (typeof message === 'object' && message !== null) {
      const { content, refPrefix, attachmentSuffix } = formatComplexMessageContent(message);
      const result = refPrefix + proxyPrefix + content + attachmentSuffix;
      return result || 'Hello';
    }

    return proxyPrefix || 'Hello';
  }

  /**
   * Count tokens for a text string
   */
  countTokens(text: string): number {
    return tokenCounters.countTokens(text);
  }

  /**
   * Count tokens for memories
   */
  countMemoryTokens(memories: MemoryDocument[]): number {
    return tokenCounters.countMemoryTokens(memories);
  }
}
