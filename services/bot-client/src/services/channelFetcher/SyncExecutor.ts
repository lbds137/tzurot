/**
 * Database sync executor for DiscordChannelFetcher.
 *
 * Maps the fetched Discord message Collection to the plain observed-message
 * shape and runs edit/delete sync via the gateway endpoint. The diff algorithm
 * lives in common-types so the api-gateway sync endpoint and bot-client share
 * one implementation.
 */

import type { Message, Collection } from 'discord.js';
import type { ObservedSyncMessage } from '@tzurot/common-types/services/conversationSyncDiff';
import { syncConversationViaGateway } from '../../utils/gatewayWriteHelpers.js';
import type { SyncResult } from './types.js';

/**
 * The marker for a webhook post that is not known to be ours, else undefined.
 * Discord does not fill `applicationId` on every webhook post, so one of our own
 * can carry the marker too; the gateway sorts those out by their stored rows.
 */
export function foreignWebhookMarker(message: Message): ObservedSyncMessage['foreignWebhook'] {
  const { webhookId, applicationId } = message;
  if (typeof webhookId !== 'string' || webhookId.length === 0) {
    return undefined;
  }
  if (typeof applicationId !== 'string') {
    return {};
  }
  return applicationId === message.client.user?.id ? undefined : { applicationId };
}

/**
 * Map a fetched Discord message Collection to the plain shape the sync
 * algorithm (and the gateway sync endpoint) consumes.
 */
export function toObservedSyncMessages(
  discordMessages: Collection<string, Message>
): ObservedSyncMessage[] {
  return [...discordMessages.values()].map(m => {
    const foreignWebhook = foreignWebhookMarker(m);
    return {
      id: m.id,
      content: m.content,
      createdAt: m.createdAt,
      ...(foreignWebhook !== undefined && { foreignWebhook }),
    };
  });
}

/**
 * Perform opportunistic sync between Discord messages and database.
 */
export function executeDatabaseSync(
  discordMessages: Collection<string, Message>,
  channelId: string,
  personalityId: string,
  observedBefore?: string
): Promise<SyncResult> {
  const observed = toObservedSyncMessages(discordMessages);
  // The gateway endpoint IS the sync path: never throws, zero counts on
  // failure — opportunistic, same contract as the old local runSync.
  return syncConversationViaGateway(channelId, personalityId, observed, observedBefore);
}
