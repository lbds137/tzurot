/**
 * Best-effort embed delivery to the private owner channel (FEEDBACK_CHANNEL_ID).
 *
 * Shared by the surfaces that notify the owner without pinging anyone:
 * /feedback submissions and the release-broadcast completion report. Never
 * throws — every caller's primary action has already succeeded server-side,
 * so a failed post loses only the notification. Unset channel id → silent
 * no-op (the documented degrade for single-owner deployments without the
 * channel configured).
 *
 * Returns whether the embed was actually delivered, so callers that arm a
 * suppression window (nag cooldowns) can skip arming it on a failed post —
 * fire-and-forget callers may ignore the return value.
 *
 * Optional `files` ride along for callers whose detail does not fit an embed
 * (the nightly db-sync attaches its full per-table report). Omitting them
 * sends the same embed-only payload as before — the key is not added at all.
 */

import { type AttachmentBuilder, type Client, type EmbedBuilder } from 'discord.js';
import { getConfig } from '@tzurot/common-types/config/config';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('owner-channel');

type OwnerChannelSendResult = { sent: true; messageId: string | null } | { sent: false };

async function sendOwnerChannelEmbed(
  client: Client,
  embed: EmbedBuilder,
  files?: AttachmentBuilder[]
): Promise<OwnerChannelSendResult> {
  const channelId = getConfig().FEEDBACK_CHANNEL_ID;
  if (channelId === undefined) {
    return { sent: false };
  }
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel === null || !channel.isTextBased() || !('send' in channel)) {
      logger.warn({ channelId }, 'FEEDBACK_CHANNEL_ID is not a sendable text channel');
      return { sent: false };
    }
    const message: unknown = await channel.send({
      embeds: [embed],
      allowedMentions: { parse: [] },
      ...(files !== undefined && { files }),
    });
    const messageId =
      message !== null &&
      typeof message === 'object' &&
      'id' in message &&
      typeof message.id === 'string'
        ? message.id
        : null;
    return { sent: true, messageId };
  } catch (error) {
    logger.warn({ err: error, channelId }, 'Failed to post embed to owner channel');
    return { sent: false };
  }
}

export async function postOwnerChannelEmbed(
  client: Client,
  embed: EmbedBuilder,
  files?: AttachmentBuilder[]
): Promise<boolean> {
  const result = await sendOwnerChannelEmbed(client, embed, files);
  return result.sent;
}

/**
 * Post an embed to the owner channel and return the created Discord message ID,
 * or null if the channel is unconfigured, the send failed, or no ID was returned.
 */
export async function postOwnerChannelEmbedWithId(
  client: Client,
  embed: EmbedBuilder,
  files?: AttachmentBuilder[]
): Promise<string | null> {
  const result = await sendOwnerChannelEmbed(client, embed, files);
  return result.sent ? result.messageId : null;
}
