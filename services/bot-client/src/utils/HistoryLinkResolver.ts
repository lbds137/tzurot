/**
 * History Link Resolver
 *
 * Resolves Discord message links within extended context (historical messages).
 * Unlike the main MessageReferenceExtractor which uses [Reference N] format,
 * this injects resolved content inline as blockquotes for better context flow.
 *
 * Budget Management:
 * - Every resolved message counts against the total message budget
 * - If we resolve 10 links from 100 messages, we trim to 90 oldest messages
 * - This ensures total context stays bounded
 *
 * Key Differences from MessageReferenceExtractor:
 * - No embed processing delay (historical messages already have embeds)
 * - Depth limit of 1 (no recursive link resolution)
 * - Inline blockquote format instead of [Reference N]
 * - Budget-aware (resolved messages count against limit)
 */

import type { Channel, Client, Message } from 'discord.js';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { type StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getConfig } from '@tzurot/common-types/config/config';
import {
  MessageLinkParser,
  type ParsedMessageLink,
} from '@tzurot/common-types/utils/messageLinkParser';
import { toHiddenStoredReference } from '../handlers/references/blockedReferenceRedaction.js';
import { buildMessageContent } from './MessageContentBuilder.js';
import { verifyUserCanAccessChannel } from './channelAccess.js';
import { resolveWebhookAwareDisplayName } from './webhookNaming.js';

const logger = createLogger('HistoryLinkResolver');

/**
 * Result of resolving links in history
 */
interface LinkResolutionResult {
  /** Messages with links resolved (possibly trimmed to budget) */
  messages: Message[];
  /** Number of links successfully resolved */
  resolvedCount: number;
  /** Number of links that failed to resolve */
  failedCount: number;
  /** Number of links skipped (already in context) */
  skippedCount: number;
  /** Number of messages trimmed to stay within budget */
  trimmedCount: number;
  /** Resolved references grouped by source message ID, for structured XML formatting */
  resolvedReferences: Map<string, StoredReferencedMessage[]>;
}

/**
 * Options for link resolution
 */
interface LinkResolutionOptions {
  /** Discord client for fetching messages */
  client: Client;
  /** Maximum total messages (including resolved links) */
  budget: number;
  /** Discord user ID whose channel access is verified before resolving links; fails closed when missing or empty */
  invokerDiscordId?: string;
  /** Guild ID of the channel whose history is being resolved, or null for DM channels; guild channel history restricts resolution to same-guild links */
  sourceGuildId: string | null;
  /** BLOCK-mode denylist predicate; links to a denied author's message resolve to a hidden placeholder. Absent = no filtering */
  isBlockDenied?: (discordUserId: string) => boolean;
  /** Maximum concurrent fetch operations (default: 5) */
  concurrencyLimit?: number;
  /** Timeout per fetch in ms (default: 3000) */
  fetchTimeout?: number;
}

/** Internal context passed to per-link fetch helpers */
interface LinkFetchContext {
  client: Client;
  fetchTimeout: number;
  invokerDiscordId: string | undefined;
  sourceGuildId: string | null;
}

/**
 * Resolved link info for injection
 */
interface ResolvedLink {
  /** The original link URL */
  url: string;
  /** Message ID containing the link */
  sourceMessageId: string;
  /** Resolved content to inject */
  content: string;
  /** Author display name of the resolved message */
  author: string;
  /** Discord message ID of the resolved message */
  messageId: string;
  /** Username of the resolved message author */
  authorUsername: string;
  /** ISO 8601 timestamp of the resolved message */
  timestamp: string;
  /** Discord user ID of the resolved message author (for persona resolution) */
  authorDiscordId: string;
  /** Attachments from the resolved message (for vision cache lookup) */
  attachments: AttachmentMetadata[];
}

/**
 * Resolve Discord message links in historical messages
 *
 * @param messages - Messages to process (newest first)
 * @param options - Resolution options
 * @returns Messages with links resolved inline
 */
export async function resolveHistoryLinks(
  messages: Message[],
  options: LinkResolutionOptions
): Promise<LinkResolutionResult> {
  const {
    client,
    budget,
    invokerDiscordId,
    sourceGuildId,
    isBlockDenied,
    concurrencyLimit = 5,
    fetchTimeout = 3000,
  } = options;

  // Build set of message IDs already in context (for deduplication)
  const contextMessageIds = new Set(messages.map(m => m.id));

  // Scan all messages for links
  const linksToResolve: { link: ParsedMessageLink; sourceMessage: Message }[] = [];
  const instanceOrigin = getConfig().DISCORD_INSTANCE_ORIGIN;

  for (const msg of messages) {
    const links = MessageLinkParser.parseMessageLinks(msg.content, instanceOrigin);
    for (const link of links) {
      // Skip if target message is already in our context
      if (contextMessageIds.has(link.messageId)) {
        logger.debug(
          { messageId: link.messageId, sourceId: msg.id },
          'Skipping link - target already in context'
        );
        continue;
      }
      linksToResolve.push({ link, sourceMessage: msg });
    }
  }

  if (linksToResolve.length === 0) {
    logger.debug('No links to resolve');
    return {
      messages,
      resolvedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      trimmedCount: 0,
      resolvedReferences: new Map(),
    };
  }

  logger.info(
    { linkCount: linksToResolve.length, messageCount: messages.length },
    'Found links to resolve'
  );

  // Deduplicate links (same target message from different sources)
  const uniqueLinks = deduplicateLinks(linksToResolve);
  const skippedCount = linksToResolve.length - uniqueLinks.length;

  // Calculate how many links we can resolve
  // Strategy: Resolve links, then trim oldest messages to stay within budget
  // Cap at budget to prevent excessive fetching (worst case: all messages have links)
  const maxLinksToResolve = Math.min(uniqueLinks.length, budget);
  const linksToFetch = uniqueLinks.slice(0, maxLinksToResolve);

  if (linksToFetch.length < uniqueLinks.length) {
    logger.info(
      {
        total: uniqueLinks.length,
        fetching: linksToFetch.length,
        budget,
        currentCount: messages.length,
      },
      'Limiting links due to budget'
    );
  }

  // Resolve links with concurrency limit
  const resolvedLinks = await resolveLinksWithConcurrency(
    linksToFetch,
    { client, fetchTimeout, invokerDiscordId, sourceGuildId },
    concurrencyLimit
  );

  const resolvedCount = resolvedLinks.length;
  const failedCount = linksToFetch.length - resolvedCount;

  // Process resolved content: strip URLs and build structured references
  const { messages: processedMessages, resolvedReferences } = injectResolvedLinks(
    messages,
    resolvedLinks,
    isBlockDenied
  );

  // Trim oldest messages to stay within budget
  // Budget = original messages + resolved links
  // If we resolved N links, we need to trim N messages from the end (oldest)
  const trimmedCount = Math.max(0, processedMessages.length + resolvedCount - budget);
  const finalMessages =
    trimmedCount > 0
      ? processedMessages.slice(0, processedMessages.length - trimmedCount)
      : processedMessages;

  logger.info(
    {
      resolvedCount,
      failedCount,
      skippedCount,
      trimmedCount,
      finalCount: finalMessages.length,
    },
    'Link resolution complete'
  );

  return {
    messages: finalMessages,
    resolvedCount,
    failedCount,
    skippedCount: skippedCount + (uniqueLinks.length - linksToFetch.length),
    trimmedCount,
    resolvedReferences,
  };
}

/**
 * Deduplicate links targeting the same message
 * Keeps the first occurrence (from newest message)
 */
function deduplicateLinks(
  links: { link: ParsedMessageLink; sourceMessage: Message }[]
): { link: ParsedMessageLink; sourceMessage: Message }[] {
  const seen = new Set<string>();
  return links.filter(({ link }) => {
    if (seen.has(link.messageId)) {
      return false;
    }
    seen.add(link.messageId);
    return true;
  });
}

/**
 * Resolve links with concurrency limit
 */
async function resolveLinksWithConcurrency(
  links: { link: ParsedMessageLink; sourceMessage: Message }[],
  context: LinkFetchContext,
  concurrencyLimit: number
): Promise<ResolvedLink[]> {
  const results: ResolvedLink[] = [];
  // Memoize channel access checks for the lifetime of this single resolution pass.
  // Keyed by channel.id because invokerDiscordId is constant across the pass.
  const accessCheckCache = new Map<string, Promise<boolean>>();

  // Process in batches
  for (let i = 0; i < links.length; i += concurrencyLimit) {
    const batch = links.slice(i, i + concurrencyLimit);

    const batchResults = await Promise.all(
      batch.map(async ({ link, sourceMessage }) => {
        try {
          const resolved = await fetchAndFormatMessage(link, context, accessCheckCache);
          if (resolved !== null) {
            return {
              url: link.fullUrl,
              sourceMessageId: sourceMessage.id,
              content: resolved.content,
              author: resolved.author,
              messageId: resolved.messageId,
              authorUsername: resolved.authorUsername,
              timestamp: resolved.timestamp,
              authorDiscordId: resolved.authorDiscordId,
              attachments: resolved.attachments,
            };
          }
        } catch (error) {
          logger.debug(
            { messageId: link.messageId, error: (error as Error).message },
            'Failed to resolve link'
          );
        }
        return null;
      })
    );

    for (const result of batchResults) {
      if (result !== null) {
        results.push(result);
      }
    }
  }

  return results;
}

/** Resolve the target channel for a history link without fetching messages */
async function resolveTargetChannel(
  link: ParsedMessageLink,
  client: Client
): Promise<Channel | null> {
  if (link.guildId === null) {
    try {
      return await client.channels.fetch(link.channelId);
    } catch {
      logger.debug({ channelId: link.channelId }, 'DM channel not accessible');
      return null;
    }
  }

  const guild = client.guilds.cache.get(link.guildId);
  if (guild === undefined) {
    logger.debug({ guildId: link.guildId }, 'Guild not accessible');
    return null;
  }

  return guild.channels.cache.get(link.channelId) ?? null;
}

/**
 * Intentional defense-in-depth check on the resolved channel: even after the
 * parsed link's `guildId` matches `sourceGuildId`, verify the resolved channel
 * itself belongs to `sourceGuildId` before proceeding.
 */
function matchesSourceGuild(channel: Channel, sourceGuildId: string | null): boolean {
  if (sourceGuildId === null) {
    return true;
  }
  return !channel.isDMBased() && 'guild' in channel && channel.guild?.id === sourceGuildId;
}

/** Verify channel access with per-pass memoization keyed by channel ID */
function verifyChannelAccessCached(
  channel: Channel,
  invokerDiscordId: string,
  accessCheckCache: Map<string, Promise<boolean>>
): Promise<boolean> {
  const cached = accessCheckCache.get(channel.id);
  if (cached !== undefined) {
    return cached;
  }
  const checkPromise = verifyUserCanAccessChannel(channel, invokerDiscordId);
  accessCheckCache.set(channel.id, checkPromise);
  return checkPromise;
}

/**
 * Fetch and format a message from a link.
 *
 * Every history link verifies `verifyUserCanAccessChannel(channel, invokerDiscordId)`
 * before fetching, fails closed on missing invoker or lookup failure, and restricts
 * guild-channel history to same-guild links.
 */
async function fetchAndFormatMessage(
  link: ParsedMessageLink,
  context: LinkFetchContext,
  accessCheckCache: Map<string, Promise<boolean>>
): Promise<{
  content: string;
  author: string;
  messageId: string;
  authorUsername: string;
  timestamp: string;
  authorDiscordId: string;
  attachments: AttachmentMetadata[];
} | null> {
  const { client, fetchTimeout, invokerDiscordId, sourceGuildId } = context;

  try {
    if (invokerDiscordId === undefined || invokerDiscordId.trim().length === 0) {
      logger.debug(
        { messageId: link.messageId, channelId: link.channelId },
        'Missing invoker Discord ID — skipping resolution'
      );
      return null;
    }

    if (sourceGuildId !== null && link.guildId !== sourceGuildId) {
      logger.debug(
        { messageId: link.messageId, linkGuildId: link.guildId, sourceGuildId },
        'Link guild does not match source guild — skipping resolution'
      );
      return null;
    }

    // Resolution paths differ by link type:
    // - Guild links: cache-only (`guilds.cache.get` -> `channels.cache.get`).
    // - DM links: `client.channels.fetch` (cache-first, falls back to network).
    const channel = await resolveTargetChannel(link, client);

    if (channel === null || !('messages' in channel)) {
      logger.debug({ channelId: link.channelId }, 'Channel not accessible or not text-based');
      return null;
    }

    if (!matchesSourceGuild(channel, sourceGuildId)) {
      logger.debug(
        { channelId: link.channelId, sourceGuildId },
        'Resolved channel does not match source guild — skipping resolution'
      );
      return null;
    }

    const canAccess = await verifyChannelAccessCached(channel, invokerDiscordId, accessCheckCache);
    if (!canAccess) {
      // Log denials at info (same rationale as LinkExtractor) so denied
      // resolution attempts remain visible in production logs.
      logger.info(
        {
          messageId: link.messageId,
          channelId: link.channelId,
          guildId: link.guildId,
          invokerId: invokerDiscordId,
        },
        'Invoking user lacks access to linked history channel — skipping resolution'
      );
      return null;
    }

    // Fetch message with timeout
    const fetchPromise = channel.messages.fetch(link.messageId);
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Fetch timeout')), fetchTimeout)
    );

    const message = await Promise.race([fetchPromise, timeoutPromise]);

    // Build content using shared utility
    // includeAttachments: false — attachments are stored separately in structured metadata
    // for downstream vision cache lookup instead of being inlined as [Attachments: ...] text
    const { content, attachments } = await buildMessageContent(message, {
      includeEmbeds: true,
      includeAttachments: false,
    });

    // Webhook-authored (character) messages: member is null and globalName is
    // null for webhook pseudo-users, so the fallback lands on the raw webhook
    // username — strip our bot suffix like every other reference producer.
    const author = resolveWebhookAwareDisplayName(
      message.member?.displayName ??
        message.author.globalName ??
        message.author.username ??
        'Unknown',
      message.webhookId,
      client.user?.tag
    );

    return {
      content,
      author,
      messageId: message.id,
      authorUsername: message.author.username ?? 'unknown',
      timestamp: message.createdAt.toISOString(),
      authorDiscordId: message.author.id,
      attachments,
    };
  } catch (error) {
    logger.debug(
      { messageId: link.messageId, error: (error as Error).message },
      'Failed to fetch message'
    );
    return null;
  }
}

/**
 * Build a StoredReferencedMessage from a resolved link. A link whose target
 * author is BLOCK-denied becomes the hidden placeholder (denylist context
 * filter): the per-author filter in the channel fetch runs after link
 * resolution, so the target's text would otherwise ship via this reference.
 */
function buildStoredReference(
  resolved: ResolvedLink,
  isBlockDenied?: (discordUserId: string) => boolean
): StoredReferencedMessage {
  const truncatedContent =
    resolved.content.length <= 500 ? resolved.content : resolved.content.substring(0, 497) + '...';
  const reference: StoredReferencedMessage = {
    discordMessageId: resolved.messageId,
    authorUsername: resolved.authorUsername,
    authorDisplayName: resolved.author,
    content: truncatedContent,
    timestamp: resolved.timestamp,
    locationContext: '',
    authorDiscordId: resolved.authorDiscordId,
    attachments: resolved.attachments.length > 0 ? resolved.attachments : undefined,
  };
  return isBlockDenied?.(resolved.authorDiscordId) === true
    ? toHiddenStoredReference(reference)
    : reference;
}

/**
 * Process resolved links: strip URLs from message content and build structured references.
 * Returns both the modified messages and a map of source message ID → StoredReferencedMessage[].
 */
function injectResolvedLinks(
  messages: Message[],
  resolvedLinks: ResolvedLink[],
  isBlockDenied?: (discordUserId: string) => boolean
): { messages: Message[]; resolvedReferences: Map<string, StoredReferencedMessage[]> } {
  const resolvedReferences = new Map<string, StoredReferencedMessage[]>();

  const urlToResolved = new Map<string, ResolvedLink>();
  for (const resolved of resolvedLinks) {
    urlToResolved.set(resolved.url, resolved);
  }
  const instanceOrigin = getConfig().DISCORD_INSTANCE_ORIGIN;

  for (const msg of messages) {
    const links = MessageLinkParser.parseMessageLinks(msg.content, instanceOrigin);
    if (links.length === 0) {
      continue;
    }

    let newContent = msg.content;

    for (const link of links) {
      const resolved = urlToResolved.get(link.fullUrl);
      if (resolved !== undefined) {
        newContent = newContent.replace(link.fullUrl, ' ');
        const ref = buildStoredReference(resolved, isBlockDenied);
        const existing = resolvedReferences.get(msg.id) ?? [];
        existing.push(ref);
        resolvedReferences.set(msg.id, existing);
      }
    }

    // Clean up extra spaces from stripped URLs
    newContent = newContent.replace(/ {2,}/g, ' ').trim();

    // Empty content means the user shared only a link — use placeholder
    if (newContent.length === 0) {
      newContent = '[shared a message]';
    }

    // Mutate in-place — safe because these are fetched snapshots, not cached
    if (newContent !== msg.content) {
      Object.defineProperty(msg, 'content', {
        value: newContent,
        writable: true,
        configurable: true,
      });
    }
  }

  return { messages, resolvedReferences };
}
