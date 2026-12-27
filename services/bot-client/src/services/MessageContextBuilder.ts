/**
 * Message Context Builder
 *
 * Builds AI context from Discord messages.
 * Helper modules extracted to contextBuilder/ subdirectory.
 */

import { MESSAGE_LIMITS } from '@tzurot/common-types/constants/message';
import { type ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import { isTypingChannel } from '@tzurot/common-types/types/discord-types';
import type { ModeEndedNotice } from '@tzurot/common-types/types/memory-modes';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { Message } from 'discord.js';
import type { ServiceClient } from '@tzurot/clients';
import type { MessageContext } from '../types.js';
import { extractDiscordEnvironment } from '../utils/discordContext.js';
import { buildMessageContent } from '../utils/MessageContentBuilder.js';
import {
  buildBlockDeniedChecker,
  buildBlockDeniedIds,
} from './contextBuilder/blockDeniedChecker.js';
import { excludeFetchedMessages } from './contextBuilder/excludeFetchedMessages.js';
import {
  hasVoiceAttachments,
  type ForwardedAuthorPersonalityResolver,
} from '../utils/forwardedMessageUtils.js';
import { MentionResolver } from './MentionResolver.js';
import { DiscordChannelFetcher, type FetchableChannel } from './DiscordChannelFetcher.js';
import { deriveBotSuffix } from '../utils/webhookNaming.js';
import { redisService } from '../redis.js';
import type { DenylistCache } from './DenylistCache.js';
import { TranscriptRetriever } from '../handlers/references/TranscriptRetriever.js';
import {
  extractGuildMemberInfo,
  resolveEffectiveMember,
  resolveUserContext,
} from './contextBuilder/index.js';
import type { ContextBuildOptions } from './contextBuilder/ContextBuildOptions.js';
import {
  buildRawAssemblyInputs,
  captureRawExtendedContext,
  type RawExtendedContextSnapshot,
} from './contextBuilder/RawEnvelopeBuilder.js';
import {
  extractReferencesAndMentions,
  type ReferencesAndMentionsResult,
} from './contextBuilder/ReferenceExtractor.js';

const logger = createLogger('MessageContextBuilder');

/**
 * The invoker's history reset point, server details and timezone, as this turn
 * uses and ships them. An anonymous summon withholds all three. The server
 * details are also what the worker stores as the invoker's guild info.
 */
function shippedSummonSurfaces(
  isAnonymousSummon: boolean,
  guildMemberInfo: ReturnType<typeof extractGuildMemberInfo>,
  userContext: { contextEpoch: Date | undefined; userTimezone: string | undefined }
): {
  contextEpoch: Date | undefined;
  rawActiveGuildMemberInfo: ReturnType<typeof extractGuildMemberInfo>;
  userTimezone: string | undefined;
} {
  if (isAnonymousSummon) {
    return {
      contextEpoch: undefined,
      rawActiveGuildMemberInfo: undefined,
      userTimezone: undefined,
    };
  }
  return {
    contextEpoch: userContext.contextEpoch,
    rawActiveGuildMemberInfo: guildMemberInfo,
    userTimezone: userContext.userTimezone,
  };
}

/**
 * The `turnMode` slice of a built context. The mode read at message arrival
 * (when the caller holds one) wins over the freshly resolved one; with neither,
 * the key is omitted.
 */
function turnModeSlice(
  atArrival: MessageContext['turnMode'],
  resolved: MessageContext['turnMode']
): Pick<MessageContext, 'turnMode'> {
  const turnMode = atArrival ?? resolved;
  return turnMode !== undefined ? { turnMode } : {};
}

/** Assemble and log the final `ContextBuildResult`, forwarding `endedMode` only when present. */
function buildContextResult(
  base: Omit<ContextBuildResult, 'endedMode'>,
  historyLength: number,
  referencedMessagesCount: number,
  endedMode: ModeEndedNotice | undefined
): ContextBuildResult {
  logger.debug(
    {
      activePersonaId: base.context.activePersonaId,
      activePersonaName: base.context.activePersonaName,
      historyLength,
      referencedMessagesCount,
    },
    'Context built successfully'
  );
  return endedMode !== undefined ? { ...base, endedMode } : base;
}

/**
 * Result of building message context
 */
interface ContextBuildResult {
  /** Full AI context ready to send to api-gateway */
  context: MessageContext;
  /** User's database UUID */
  userId: string;
  /** Persona ID for this user+personality combination */
  personaId: string;
  /** Persona display name */
  personaName: string | null;
  /** Message content with Discord links replaced by [Reference N] */
  messageContent: string;
  /**
   * The trigger message to persist; the refetched one when extraction ran,
   * otherwise the original.
   */
  triggerMessage: Message;
  /**
   * Embed XML extracted from the trigger message, present whenever the single
   * `buildMessageContent` call produced any (including weigh-in).
   */
  triggerEmbedsXml?: string[];
  /** One-time ended notice when a timed privacy mode expired before this turn. */
  endedMode?: ModeEndedNotice;
}

/** Result of fetching extended context from Discord */
interface ExtendedContextResult {
  history: ConversationMessage[];
  /**
   * Raw-envelope snapshot: the Discord-fetched messages with their persona-ID
   * placeholders intact, plus the extended-context and reactor user lists —
   * what the worker-side context assembler needs to run the user upserts and
   * persona resolution itself. Absent when no extended context is fetched
   * (extended context not configured, no bot user id, or a channel type that
   * cannot fetch).
   */
  raw?: RawExtendedContextSnapshot;
}

/** Parameters for extended context fetching */
interface ExtendedContextParams {
  message: Message;
  personality: LoadedPersonality;
  history: ConversationMessage[];
  contextEpoch: Date | undefined;
  options: ContextBuildOptions;
  invokerDiscordId?: string;
  /** BLOCK-mode denylist predicate, built once per context build and shared with reference extraction */
  isBlockDenied?: (discordUserId: string) => boolean;
}

/**
 * Builds AI context from Discord messages.
 *
 * **Post-login invariant**: callers must invoke this builder only after the
 * Discord gateway is ready. The `cachedBotSuffix` field lazily reads
 * `Client.user.tag` on first call; pre-login that field is `null` and the
 * cache would freeze at `''` for the service lifetime, breaking
 * personality-name attribution in extended-context fetches. Today this is
 * unreachable because the sole entry point (`fetchExtendedContext`) is
 * driven by message events, which only fire post-`ready`. If a new
 * non-message entry point is added, either thread the bot suffix in as a
 * constructor dependency or assert `Client.isReady()` here.
 */
export class MessageContextBuilder {
  private mentionResolver: MentionResolver;
  private channelFetcher: DiscordChannelFetcher;
  private transcriptRetriever: TranscriptRetriever;
  private denylistCache?: DenylistCache;
  /**
   * Resolver used to attribute a forwarded message's original author when the
   * forward is seen only through extended context (never processed, never
   * persisted). Optional: without it those forwards stay unattributed.
   */
  private resolveForwardedAuthorPersonalityId?: ForwardedAuthorPersonalityResolver;
  /**
   * Cached canonical bot suffix (e.g. ` · Tzurot`). The bot's Discord tag
   * doesn't change at runtime, so a single lookup per service instance is
   * sufficient. Lazily computed on first context build because the Discord
   * `Client` isn't fully populated until login completes.
   *
   * Safe against the pre-login edge case because `fetchExtendedContext` —
   * the sole entry point that triggers caching — is only reachable from
   * message-handler code that fires after the gateway is ready. If a future
   * caller invokes the builder before login, the cache would freeze at `''`
   * for the service lifetime; revisit then.
   */
  private cachedBotSuffix: string | null = null;

  constructor(
    private serviceClient: ServiceClient,
    denylistCache?: DenylistCache,
    resolveForwardedAuthorPersonalityId?: ForwardedAuthorPersonalityResolver
  ) {
    // MentionResolver is now a stateless guild-cache rewriter (channel/role only);
    // user→persona resolution moved worker-side, so no Prisma/PersonaResolver here.
    this.mentionResolver = new MentionResolver();
    this.channelFetcher = new DiscordChannelFetcher();
    this.transcriptRetriever = new TranscriptRetriever();
    this.denylistCache = denylistCache;
    this.resolveForwardedAuthorPersonalityId = resolveForwardedAuthorPersonalityId;
  }

  /**
   * Resolve the canonical bot suffix for webhook-username parsing, caching
   * the result for subsequent calls. The optional-chain dereferences live
   * here so `fetchExtendedContext` stays under its complexity budget.
   */
  private getBotSuffix(message: Message): string {
    if (this.cachedBotSuffix !== null) {
      return this.cachedBotSuffix;
    }
    this.cachedBotSuffix = deriveBotSuffix(message.client?.user?.tag ?? null);
    return this.cachedBotSuffix;
  }

  /**
   * Resolve the invoking human Discord user ID for history link access checks.
   * Returns undefined for missing users, bot users, or the bot itself.
   */
  private resolveInvokerDiscordId(
    effectiveUser: Message['author'] | null | undefined,
    botUserId: string | undefined
  ): string | undefined {
    if (
      effectiveUser === null ||
      effectiveUser === undefined ||
      effectiveUser.bot === true ||
      effectiveUser.id === botUserId
    ) {
      return undefined;
    }
    return effectiveUser.id;
  }

  /**
   * Fetch extended context from Discord channel and merge with history.
   */

  private async fetchExtendedContext(
    params: ExtendedContextParams
  ): Promise<ExtendedContextResult> {
    const { message, personality, history, contextEpoch, options } = params;
    let mergedHistory = history;

    if (options.extendedContext === undefined || options.botUserId === undefined) {
      return { history: mergedHistory };
    }

    if (!isTypingChannel(message.channel)) {
      logger.debug(
        { channelId: message.channel.id, channelType: message.channel.type },
        'Channel does not support extended context fetching'
      );
      return { history: mergedHistory };
    }

    logger.debug(
      {
        channelId: message.channel.id,
        maxMessages: options.extendedContext.maxMessages,
        maxAge: options.extendedContext.maxAge,
        maxImages: options.extendedContext.maxImages,
      },
      'Fetching extended context from Discord'
    );

    // Three cases. Chat anchors on the user's NEW message and reads BEFORE it
    // (`before = message.id`). A plain weigh-in ("read the room") anchors on the
    // latest existing message, which IS part of the room, so it is included:
    // no `before`, the most recent N. A weigh-in reroll reads BEFORE the old
    // reply's earliest chunk (`liveFetchBefore`), so the room is as it stood
    // when that reply was posted. `liveFetchBefore` is honoured only in weigh-in
    // mode; chat always anchors on the trigger message.
    const fetchBefore = options.isWeighInMode === true ? options.liveFetchBefore : message.id;

    const liveFetch = await this.channelFetcher.fetchRecentMessages(
      message.channel as FetchableChannel,
      {
        limit: options.extendedContext.maxMessages,
        before: fetchBefore,
        botUserId: options.botUserId,
        botSuffix: this.getBotSuffix(message),
        personalityName: personality.displayName,
        personalityId: personality.id,
        getTranscript: (discordMessageId, attachmentUrl) =>
          this.transcriptRetriever.retrieveTranscript(discordMessageId, attachmentUrl),
        getOurPersonalityId: (discordMessageId: string) =>
          redisService.getWebhookPersonality(discordMessageId),
        contextEpoch,
        maxAge: options.extendedContext.maxAge,
        isBlockDenied: params.isBlockDenied,
        resolveForwardedAuthorPersonalityId: this.resolveForwardedAuthorPersonalityId,
        invokerDiscordId: params.invokerDiscordId,
      }
    );

    // The exclusion list is belt-and-braces for a weigh-in reroll, whose
    // `liveFetchBefore` already cuts the old reply. Triggered rerolls need none
    // because `before: message.id` cuts it.
    const fetchResult = excludeFetchedMessages(liveFetch, options.excludeDiscordMessageIds);

    // Capture the raw envelope snapshot of the fetched messages for the worker
    // (which re-derives persona ids, guild info, and image attachments from it).
    const rawSnapshot = captureRawExtendedContext(fetchResult);

    // Extended-context users/reactors are NOT provisioned or persona-resolved
    // here — the worker re-runs the batch upsert + persona remap from the raw
    // snapshot (ContextAssembler.mergeExtendedContext) and re-derives guild info +
    // image attachments from it, so bot-client ships neither. bot-client's local
    // merged history keeps the raw author placeholders; only message ids +
    // timestamps feed the reference-dedup that still reads it.

    if (fetchResult.messages.length === 0) {
      return { history: mergedHistory, raw: rawSnapshot };
    }

    // Merge Discord messages with DB history
    mergedHistory = this.channelFetcher.mergeWithHistory(fetchResult.messages, history);

    logger.info(
      {
        channelId: message.channel.id,
        discordMessages: fetchResult.keptCount,
        dbMessages: history.length,
        totalMerged: mergedHistory.length,
      },
      'Extended context merged with conversation history'
    );

    // Opportunistic sync (fire and forget)
    // This is idempotent and safe for concurrent execution:
    // - Only updates EXISTING messages (no creates = no duplicate writes)
    // - Updates are idempotent (set content to X, set content to X again = same result)
    // - Deletes use soft-delete with timestamps (concurrent deletes are harmless)
    if (fetchResult.rawMessages) {
      this.channelFetcher
        .syncWithDatabase(
          fetchResult.rawMessages,
          message.channel.id,
          personality.id,
          // The sync's delete window is bounded by the fetch's own `before` id
          // (chat: the anchor; weigh-in reroll: the old reply's earliest chunk).
          // A plain weigh-in fetch is unbounded and sends no anchor, so the
          // gateway bounds the window at the newest observed message
          // (applyDeletes' newest-observed fallback): a message deleted after
          // the snapshot's newest message is caught by a later snapshot that
          // spans it, with no clock dependency.
          fetchBefore
        )
        .catch(err => {
          logger.warn(
            { err, channelId: message.channel.id },
            'Opportunistic sync failed (non-blocking)'
          );
        });
    }

    return { history: mergedHistory, raw: rawSnapshot };
  }

  /** Extract referenced messages and resolve mentions - delegates to ReferenceExtractor */
  private async extractRefsAndMentions(opts: {
    message: Message;
    content: string;
    history: ConversationMessage[];
    isWeighInMode?: boolean;
    maxReferences?: number;
    isBlockDenied?: (discordUserId: string) => boolean;
  }): Promise<ReferencesAndMentionsResult> {
    return extractReferencesAndMentions({
      mentionResolver: this.mentionResolver,
      message: opts.message,
      content: opts.content,
      history: opts.history,
      isWeighInMode: opts.isWeighInMode ?? false,
      maxReferences: opts.maxReferences ?? MESSAGE_LIMITS.DEFAULT_MAX_MESSAGES,
      isBlockDenied: opts.isBlockDenied,
    });
  }

  /**
   * Build complete AI context from a Discord message
   *
   * Handles:
   * - User/persona lookup
   * - Conversation history retrieval
   * - Extended context (optional): fetches recent Discord channel messages
   * - Reference extraction (with deduplication)
   * - Attachment extraction
   * - Environment context
   *
   * @param message - The Discord message to process
   * @param personality - The target personality
   * @param content - Message content (may be voice transcript)
   * @param options - Additional options including extended context
   */
  async buildContext(
    message: Message,
    personality: LoadedPersonality,
    content: string,
    options: ContextBuildOptions = {}
  ): Promise<ContextBuildResult> {
    // Step 1: Determine effective user and member
    // For slash commands, overrideUser/overrideMember specifies the command invoker
    // For @mentions, we use message.author (the actual message sender)
    const effectiveUser = options.overrideUser ?? message.author;
    const effectiveMember = await resolveEffectiveMember(message, options);
    const displayName =
      effectiveMember?.displayName ?? effectiveUser.globalName ?? effectiveUser.username;
    const guildMemberInfo = extractGuildMemberInfo(effectiveMember, message.guild?.id);

    // Step 2: Resolve user identity, persona, and context epoch
    // Pass effective user info (not message.author) for correct BYOK and persona resolution
    const userContext = await resolveUserContext(
      { id: effectiveUser.id, username: effectiveUser.username, bot: effectiveUser.bot },
      personality,
      displayName,
      { serviceClient: this.serviceClient }
    );
    const { internalUserId, discordUserId, personaId, personaName } = userContext;
    // An incognito (anonymous) summon must NOT bound the shared channel history
    // by the invoking user's persona-scoped STM-reset epoch (a recent
    // /conversation reset would otherwise silently truncate it). A personal
    // summon keeps the epoch. Mirror of the worker-side
    // ContextAssembler.resolvePersonaContext incognito handling.
    const isAnonymousSummon = (options.incognito ?? options.isWeighInMode) === true;
    const shipped = shippedSummonSurfaces(isAnonymousSummon, guildMemberInfo, userContext);

    // Step 3: Fetch extended context from Discord (if enabled).
    // bot-client no longer reads channel history from Postgres — the worker's
    // ContextAssembler re-fetches and re-merges it from the thin envelope. The
    // base history passed here is empty: it now feeds ONLY the local
    // reference-dedup, whose output is vestigial — the shipped rawReferences +
    // rewritten content are dedup-invariant (locked by
    // MessageReferenceExtractor.test.ts), and the Discord fetch's raw snapshot
    // (the only reference data that ships) is captured independently of it.
    // One predicate for both consumers (live fetch and reference extraction),
    // so they cannot disagree about who is denied.
    const isBlockDenied = buildBlockDeniedChecker(this.denylistCache, message, personality.id);
    const extendedContext = await this.fetchExtendedContext({
      isBlockDenied,
      message,
      personality,
      history: [],
      contextEpoch: shipped.contextEpoch,
      options,
      invokerDiscordId: this.resolveInvokerDiscordId(effectiveUser, options.botUserId),
    });
    const history = extendedContext.history;

    // Cross-channel history is re-derived worker-side (ContextAssembler queries
    // the DB + gates on the persona/incognito state itself). bot-client only
    // ships the cached channel-environment names (via rawAssemblyInputs) so the
    // worker can decorate its groups — see buildKnownChannelEnvironments.

    // Step 4: Extract references and resolve mentions
    // maxReferences shares the same budget as maxMessages (no additive surprise)
    const refsAndMentions = await this.extractRefsAndMentions({
      message,
      content,
      history,
      isWeighInMode: options.isWeighInMode,
      maxReferences: options.extendedContext?.maxMessages,
      isBlockDenied,
    });
    const { messageContent } = refsAndMentions;

    // Step 5: Convert conversation history to API format
    // Include messageMetadata so referenced messages can be formatted at prompt time
    // tokenCount rides along but no longer drives any budget decision — the worker
    // measures the rendered entry (measureHistoryEntryTokens); see the field's own doc
    // Extract attachments (including embed preview images and forwarded snapshot
    // attachments) and embed XML in a single pass on the trigger message (the
    // refetched one when reference extraction ran, otherwise the original).
    // Voice transcripts are handled upstream (passed in via content parameter).
    const triggerMessage = refsAndMentions.refreshedMessage ?? message;
    const { attachments: allAttachments, embedsXml: triggerEmbedsXml } = await buildMessageContent(
      triggerMessage,
      {
        includeEmbeds: true, // Parse trigger embeds once for both the envelope and persistence
        includeAttachments: false, // We only need attachment metadata, not text descriptions
      }
    );

    // Raw-envelope assembly inputs: the Discord-origin source the worker's
    // ContextAssembler re-derives the whole message context from. Always built.
    const rawAssemblyInputs = buildRawAssemblyInputs(message, extendedContext.raw, {
      rawReferencedMessages: refsAndMentions.rawReferencedMessages,
      rawMentionedChannels: refsAndMentions.rawMentionedChannels,
      rawMentionedRoles: refsAndMentions.rawMentionedRoles,
      rawAuthorDisplayName: displayName,
      rawActiveGuildMemberInfo: shipped.rawActiveGuildMemberInfo,
      rawBlockDeniedDiscordIds: buildBlockDeniedIds(this.denylistCache, message, personality.id),
      rawMessageEmbedsXml:
        refsAndMentions.refreshedMessage !== undefined &&
        triggerEmbedsXml !== undefined &&
        triggerEmbedsXml.length > 0
          ? triggerEmbedsXml
          : undefined,
    });

    // Thin envelope is the only payload shape: kind:'envelope' carries none of
    // the re-derivable fields (conversationHistory, referencedMessages,
    // mentions, the guild/attachment surfaces) — the worker assembles them all
    // from rawAssemblyInputs.
    const variant = { kind: 'envelope' as const };

    // Build complete context
    // Note: userId is the Discord ID (for BYOK resolution)
    // userInternalId is the internal UUID (for usage logging and database operations)
    // discordUsername is used for disambiguation when persona name matches personality name
    // effectiveUser is either overrideUser (slash commands) or message.author (@mentions)
    const context: MessageContext = {
      // Just kind:'envelope' — the re-derivable fields never ship; the worker
      // assembles them from rawAssemblyInputs below.
      ...variant,
      userId: discordUserId,
      userInternalId: internalUserId,
      userName: effectiveUser.username,
      discordUsername: effectiveUser.username, // For collision detection in prompt building
      channelId: message.channel.id,
      serverId: message.guild?.id,
      messageContent,
      activePersonaId: personaId,
      activePersonaName: personaName ?? undefined,
      attachments: allAttachments.length > 0 ? allAttachments : undefined,
      environment: extractDiscordEnvironment(message),
      // crossChannelHistory is absent: the worker assembles cross-channel groups
      // itself (ContextAssembler.assembleCrossChannel queries the DB directly).
      // Detect voice messages for TTS voice-only mode
      isVoiceMessage: hasVoiceAttachments(message),
      rawAssemblyInputs,
      userTimezone: shipped.userTimezone, // User's timezone preference for date/time formatting
      ...turnModeSlice(options.turnMode, userContext.turnMode),
    };

    return buildContextResult(
      {
        context,
        userId: internalUserId,
        personaId,
        personaName,
        messageContent,
        triggerMessage,
        triggerEmbedsXml,
      },
      history.length,
      refsAndMentions.rawReferencedMessages?.length ?? 0,
      userContext.endedMode
    );
  }
}
