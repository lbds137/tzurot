/**
 * Checks whether a held coalescing survivor was deleted during the hold.
 *
 * A message whose live fetch fails with Discord Unknown Message (10008) is
 * checked against PluralKit before being dropped: PluralKit deletes the
 * original after reposting it through a webhook, and a reposted message still
 * gets its answer. Any other fetch failure or an unavailable lookup keeps the
 * survivor so transient outages never silently drop replies.
 */

import { DiscordAPIError, RESTJSONErrorCodes, type Message } from 'discord.js';
import { lookupPluralKitMessage } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type {
  CoalescingReleaseReason,
  LostSkippedPayload,
  PendingSurvivorRelease,
  SurvivorSubmitOpts,
} from './coalescingHoldability.js';
import type { StartFanOutInput } from './multiTagCoordinatorHelpers.js';

const logger = createLogger('heldMessageCheck');

const UNKNOWN_MESSAGE_CODE: number = RESTJSONErrorCodes.UnknownMessage;

function isUnknownMessageError(error: unknown): boolean {
  if (error instanceof DiscordAPIError) {
    return Number(error.code) === UNKNOWN_MESSAGE_CODE;
  }
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { code: unknown }).code === UNKNOWN_MESSAGE_CODE
  );
}

/**
 * Return true only when Discord confirms the held message is gone (Unknown
 * Message, 10008) and PluralKit reports it was not reposted (`not-found`).
 * Channels without a `messages` manager, non-10008 errors, reposted originals,
 * and unavailable lookups all return false so the message is answered.
 */
export async function isHeldMessageGone(message: Message): Promise<boolean> {
  const channel: Message['channel'] | undefined = message.channel;
  if (
    channel === undefined ||
    channel === null ||
    !('messages' in channel) ||
    channel.messages === undefined ||
    channel.messages === null
  ) {
    return false;
  }

  try {
    await channel.messages.fetch({ message: message.id, force: true });
    return false;
  } catch (err) {
    if (!isUnknownMessageError(err)) {
      logger.debug({ messageId: message.id, err }, 'Held message check failed; keeping survivor');
      return false;
    }
  }

  const lookup = await lookupPluralKitMessage(message.id);
  if (lookup.kind === 'not-found') {
    return true;
  }
  if (lookup.kind === 'found') {
    logger.info(
      { messageId: message.id, copyId: lookup.copyId },
      'Held survivor was reposted by PluralKit; keeping survivor'
    );
    return false;
  }
  logger.debug(
    { messageId: message.id, rateLimited: lookup.rateLimited },
    'PluralKit lookup unavailable for deleted held message; keeping survivor'
  );
  return false;
}

/**
 * Run step 1 for a released survivor: drop it and release the cycle when the
 * message was deleted during the hold, otherwise submit with the carried opts.
 */
export async function handleReleasedSurvivor<T>(
  input: StartFanOutInput,
  personalityId: string,
  releaseContext: PendingSurvivorRelease,
  callbacks: {
    onGone: (
      channelId: string,
      personalityId: string,
      cycleId: number,
      reason: CoalescingReleaseReason,
      lost?: LostSkippedPayload
    ) => Promise<void>;
    onAlive: (opts: SurvivorSubmitOpts) => Promise<T>;
  }
): Promise<T | { kind: 'held' }> {
  if (await isHeldMessageGone(input.message)) {
    const channelId = input.channel.id;
    logger.info(
      {
        channelId,
        personalityId,
        messageId: input.message.id,
        skippedCount: releaseContext.skippedMessages.length,
      },
      'Dropping held survivor: message was deleted during hold'
    );
    await callbacks.onGone(channelId, personalityId, releaseContext.cycleId, 'message-gone', {
      skippedCount: releaseContext.skippedMessages.length,
      skippedContexts: releaseContext.skippedContexts,
    });
    return { kind: 'held' };
  }

  return callbacks.onAlive({
    skipUserMessageSave: true,
    skippedMessages: releaseContext.skippedMessages,
    skippedContexts: releaseContext.skippedContexts,
    turnMode: releaseContext.turnMode,
  });
}
