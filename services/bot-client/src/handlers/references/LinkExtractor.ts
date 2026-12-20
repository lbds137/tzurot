/**
 * Link Extractor
 *
 * Extracts referenced messages from Discord message links
 */

import {
  type Message,
  type Channel,
  type TextChannel,
  type ThreadChannel,
  type DMChannel,
  type NewsChannel,
} from 'discord.js';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type ParsedMessageLink } from '@tzurot/common-types/utils/messageLinkParser';
import { verifyUserCanAccessChannel } from '../../utils/channelAccess.js';

const logger = createLogger('LinkExtractor');

/**
 * Service for extracting referenced messages from Discord message links
 */
export class LinkExtractor {
  /**
   * Fetch a message from a parsed Discord link
   * @param link - Parsed message link (the link being expanded)
   * @param invokingMessage - Message that contains the link (its author is
   *   the user whose access is being verified). Named to disambiguate from
   *   the linked-to message, which is what this method FETCHES.
   * @returns Discord message or null if not accessible
   */
  async fetchMessageFromLink(
    link: ParsedMessageLink,
    invokingMessage: Message
  ): Promise<Message | null> {
    try {
      // Resolve the source channel. DM links (`guildId === null`) skip the guild
      // fetch — DM channels don't belong to any guild. The downstream access check
      // (`verifyUserCanAccessChannel` → `channel.isDMBased()` branch) verifies
      // the invoking user is the recipient of that DM.
      let channel = await this.resolveSourceChannel(link, invokingMessage);

      // If not in channels cache, it might be a thread - fetch it
      if (!channel) {
        try {
          logger.debug(
            {
              channelId: link.channelId,
              messageId: link.messageId,
            },
            'Channel not in cache, fetching...'
          );

          channel = await invokingMessage.client.channels.fetch(link.channelId);

          logger.debug(
            {
              channelId: link.channelId,
              channelType: channel?.type,
              isThread: (channel?.isThread?.() ?? false) === true,
            },
            'Channel fetched successfully'
          );
        } catch (fetchError) {
          logger.warn(
            {
              err: fetchError,
              channelId: link.channelId,
              messageId: link.messageId,
            },
            'Failed to fetch channel'
          );
          return null;
        }
      }

      if (!channel || !this.isTextBasedChannel(channel)) {
        logger.info(
          {
            channelId: link.channelId,
            hasChannel: channel !== null && channel !== undefined,
            isTextBased: (channel?.isTextBased?.() ?? false) === true,
            hasMessages: channel !== null && channel !== undefined && 'messages' in channel,
          },
          '[LinkExtractor] Channel not text-based or inaccessible'
        );
        return null;
      }

      // SECURITY: verify the invoking user (not just the bot) has access to the
      // source channel before fetching. Without this check, the bot's credentials
      // would let anyone expand a message link from a channel they cannot see,
      // leaking private content into the AI reply via context assembly.
      // See docs/reference/architecture/epic-identity-hardening.md.
      const invokerCanAccess = await verifyUserCanAccessChannel(channel, invokingMessage.author.id);
      if (!invokerCanAccess) {
        // Access denial is a security event — log at info so it surfaces in
        // production logs for probe/abuse detection (e.g., "is someone
        // pasting staff-channel links hoping the bot will expand them?").
        logger.info(
          {
            messageId: link.messageId,
            channelId: link.channelId,
            guildId: link.guildId,
            invokerId: invokingMessage.author.id,
          },
          'Invoking user lacks access to source channel — skipping expansion'
        );
        return null;
      }

      // All four channel types resolved upstream expose `.messages.fetch()`.
      // NewsChannel is included because Discord announcement channels are text-based
      // and pass `isTextBasedChannel()`, even if uncommon in practice.
      const fetchedMessage = await (
        channel as TextChannel | ThreadChannel | DMChannel | NewsChannel
      ).messages.fetch(link.messageId);

      logger.info(
        {
          messageId: link.messageId,
          channelId: link.channelId,
          author: fetchedMessage.author.username,
        },
        'Successfully fetched message from link'
      );

      return fetchedMessage;
    } catch (error) {
      // Differentiate between expected and unexpected errors
      const discordError = error as Error & { code?: number };
      const errorCode = discordError.code;

      if (errorCode === 10008) {
        // Unknown Message - deleted or never existed (expected)
        logger.debug({ messageId: link.messageId }, 'Message not found (deleted or inaccessible)');
      } else if (errorCode === 50001 || errorCode === 50013) {
        // Missing Access / Missing Permissions (expected)
        logger.debug({ messageId: link.messageId }, 'No permission to access message');
      } else {
        // Unexpected error - log at WARN level for investigation
        logger.warn(
          {
            err: error,
            messageId: link.messageId,
            guildId: link.guildId,
            channelId: link.channelId,
          },
          'Unexpected error fetching message from link'
        );
      }
      return null;
    }
  }

  /**
   * Resolve the source channel for a parsed link, handling DM links separately
   * from guild links. Returns null if the bot can't reach the channel/guild.
   *
   * Guild path: returns the cached channel (may be undefined if not in cache —
   * the caller's thread-fetch fallback handles that case via
   * `client.channels.fetch`, which also resolves threads).
   *
   * DM path: returns the result of `client.channels.fetch(channelId)` directly
   * (or null on error). The caller's thread-fetch fallback is a no-op retry
   * for this path — DM channels aren't threads, so a successful fetch yields a
   * non-null channel and the fallback is skipped; a failed fetch already logged
   * and returned null here, so the fallback's retry just produces the same
   * failure.
   */
  private async resolveSourceChannel(
    link: ParsedMessageLink,
    invokingMessage: Message
  ): Promise<Channel | null> {
    if (link.guildId === null) {
      try {
        return await invokingMessage.client.channels.fetch(link.channelId);
      } catch (fetchError) {
        logger.info(
          { channelId: link.channelId, messageId: link.messageId, err: fetchError },
          'DM channel not accessible for message link'
        );
        return null;
      }
    }

    let guild = invokingMessage.client.guilds.cache.get(link.guildId);
    if (!guild) {
      try {
        logger.debug(
          { guildId: link.guildId, messageId: link.messageId },
          'Guild not in cache, attempting fetch...'
        );
        guild = await invokingMessage.client.guilds.fetch(link.guildId);
        logger.info({ guildId: link.guildId, guildName: guild.name }, 'Successfully fetched guild');
      } catch (fetchError) {
        logger.info(
          { guildId: link.guildId, messageId: link.messageId, err: fetchError },
          'Guild not accessible for message link'
        );
        return null;
      }
    }
    return guild.channels.cache.get(link.channelId) ?? null;
  }

  /**
   * Check if channel is text-based and supports message fetching
   * @param channel - Discord channel
   * @returns True if channel is text-based
   */
  private isTextBasedChannel(channel: Channel | null): boolean {
    return channel !== null && channel.isTextBased() && 'messages' in channel;
  }
}
