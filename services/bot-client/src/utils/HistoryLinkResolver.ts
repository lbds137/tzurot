/**
 * History Link Resolver
 *
 * Resolves Discord message links within extended context (historical messages).
 * Unlike the main MessageReferenceExtractor which uses [Reference N] format,
 * this injects resolved content inline as blockquotes for better context flow.
 *
 * Access rule: a link resolves only when the talking user AND at least one
 * eligible poster of a message carrying it can access the target channel
 * (see `linkPosterAccess.ts`; the gate itself lives in `historyLinkFetch.ts`).
 * Carriers posted by webhooks or bots have no eligible poster, so they never
 * carry a resolution on their own.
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

import type { Client, Message } from 'discord.js';
import { type StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getConfig } from '@tzurot/common-types/config/config';
import {
  MessageLinkParser,
  type ParsedMessageLink,
} from '@tzurot/common-types/utils/messageLinkParser';
import { toHiddenStoredReference } from '@tzurot/common-types/utils/hiddenReference';
import {
  resolveLinksWithConcurrency,
  type LinkToResolve,
  type ResolvedLink,
} from './historyLinkFetch.js';
import { eligibleLinkPosterId } from './linkPosterAccess.js';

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

  // Group by target, keeping every distinct carrier message per target so all
  // eligible posters can vouch for the resolution.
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
 * Group links by target message, keeping EVERY distinct carrier message per
 * target. The group's eligible posters (via `eligibleLinkPosterId`, deduped)
 * are the access candidates: the link resolves when at least one of them can
 * reach the target channel, alongside the talking user.
 */
function deduplicateLinks(
  links: { link: ParsedMessageLink; sourceMessage: Message }[]
): LinkToResolve[] {
  const byTarget = new Map<string, LinkToResolve>();
  for (const { link, sourceMessage } of links) {
    const existing = byTarget.get(link.messageId);
    const posterId = eligibleLinkPosterId(sourceMessage);
    if (existing === undefined) {
      byTarget.set(link.messageId, {
        link,
        posterIds: posterId === null ? [] : [posterId],
        sourceMessageId: sourceMessage.id,
      });
      continue;
    }
    if (posterId !== null && !existing.posterIds.includes(posterId)) {
      existing.posterIds.push(posterId);
    }
  }
  return [...byTarget.values()];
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
