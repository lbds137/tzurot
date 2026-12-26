/**
 * History link fetch tier (extracted from HistoryLinkResolver for the file-size
 * limit — mirrors the channelHistoryHydration split pattern).
 *
 * Owns the per-link fetch: the same-guild restriction, the channel resolution,
 * the access gate, and the memoized checks. The access rule is two-sided — a
 * link resolves only when the talking user AND at least one eligible poster of
 * a message carrying it can access the target channel (`linkPosterAccess.ts`).
 * Access checks memoize per channel AND user for the lifetime of one resolution
 * pass: the pass checks the talking user and several posters against the same
 * channels, and a channel-only key would answer one user's check with another
 * user's cached result.
 */

import type { Channel, Client } from 'discord.js';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type ParsedMessageLink } from '@tzurot/common-types/utils/messageLinkParser';
import { verifyUserCanAccessChannel } from './channelAccess.js';
import { firstPosterWithAccess } from './linkPosterAccess.js';
import { buildMessageContent } from './MessageContentBuilder.js';
import { resolveWebhookAwareDisplayName } from './webhookNaming.js';

const logger = createLogger('HistoryLinkFetch');

/** Internal context passed to per-link fetch helpers */
export interface LinkFetchContext {
  client: Client;
  fetchTimeout: number;
  /** Discord user id whose channel access is verified before resolving links */
  invokerDiscordId: string | undefined;
  /** Guild id of the channel whose history is being resolved, or null for DMs */
  sourceGuildId: string | null;
}

/**
 * One distinct link target to resolve, with every distinct carrier message's
 * eligible poster. The link resolves when the talking user AND at least one
 * of these posters can access the target channel.
 */
export interface LinkToResolve {
  link: ParsedMessageLink;
  /** Eligible poster ids across all carriers of this link (deduped, may be empty). */
  posterIds: string[];
  /** First carrier's message id (telemetry on the resolved link). */
  sourceMessageId: string;
}

/** A resolved link ready for injection into the history. */
export interface ResolvedLink {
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
 * Resolve links with a concurrency limit, applying the two-sided access gate.
 * Access checks memoize per channel AND user for this call only.
 */
export async function resolveLinksWithConcurrency(
  links: LinkToResolve[],
  context: LinkFetchContext,
  concurrencyLimit: number
): Promise<ResolvedLink[]> {
  const results: ResolvedLink[] = [];
  const accessCheckCache = new Map<string, Promise<boolean>>();

  // Process in batches
  for (let i = 0; i < links.length; i += concurrencyLimit) {
    const batch = links.slice(i, i + concurrencyLimit);

    const batchResults = await Promise.all(
      batch.map(async carrier => {
        try {
          const resolved = await fetchAndFormatMessage(carrier, context, accessCheckCache);
          if (resolved !== null) {
            return {
              url: carrier.link.fullUrl,
              sourceMessageId: carrier.sourceMessageId,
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
            { messageId: carrier.link.messageId, error: (error as Error).message },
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

/** Verify channel access with per-pass memoization keyed by channel AND user */
function verifyChannelAccessCached(
  channel: Channel,
  userId: string,
  accessCheckCache: Map<string, Promise<boolean>>
): Promise<boolean> {
  const cacheKey = `${channel.id}:${userId}`;
  const cached = accessCheckCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const checkPromise = verifyUserCanAccessChannel(channel, userId);
  accessCheckCache.set(cacheKey, checkPromise);
  return checkPromise;
}

/**
 * The two-sided access gate for one link: the talking user, then at least one
 * eligible poster of a message carrying it, must be able to see the target
 * channel. A carrier posted by a webhook or a bot contributes no poster, so a
 * link found only in such messages never resolves here. Denials log ids only,
 * at info, so denied resolution attempts remain visible in production logs
 * (same rationale as LinkExtractor).
 */
async function canResolveLink(
  channel: Channel,
  carrier: LinkToResolve,
  invokerDiscordId: string,
  accessCheckCache: Map<string, Promise<boolean>>
): Promise<boolean> {
  const { link, posterIds } = carrier;

  const canAccess = await verifyChannelAccessCached(channel, invokerDiscordId, accessCheckCache);
  if (!canAccess) {
    logger.info(
      {
        messageId: link.messageId,
        channelId: link.channelId,
        guildId: link.guildId,
        invokerId: invokerDiscordId,
      },
      'Invoking user lacks access to linked history channel — skipping resolution'
    );
    return false;
  }

  const allowedPosterId = await firstPosterWithAccess(posterIds, posterId =>
    verifyChannelAccessCached(channel, posterId, accessCheckCache)
  );
  if (allowedPosterId === null) {
    logger.info(
      {
        messageId: link.messageId,
        channelId: link.channelId,
        guildId: link.guildId,
        invokerId: invokerDiscordId,
        posterIds,
      },
      'No eligible poster of a message carrying this link can access the channel — skipping resolution'
    );
    return false;
  }
  return true;
}

/**
 * Fetch and format a message from a link.
 *
 * Every history link verifies `verifyUserCanAccessChannel` for the talking
 * user AND for the link's eligible posters before fetching, fails closed on a
 * missing invoker, a carrier with no eligible poster, or lookup failure, and
 * restricts guild-channel history to same-guild links.
 */
async function fetchAndFormatMessage(
  carrier: LinkToResolve,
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
  const { link } = carrier;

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

    if (!(await canResolveLink(channel, carrier, invokerDiscordId, accessCheckCache))) {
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
