/**
 * Bot-character message identification and display-name parsing.
 *
 * Shared leaf module used by `ReplyResolutionService` (tier-3 reply fallback)
 * and `messageCharacterLookup` (message context-menu fallback when the stored
 * conversation-history row has been swept).
 */

import { deriveBotSuffix, stripBotSuffix } from './webhookNaming.js';

/** Minimal Discord message fields needed to identify a bot-authored character reply. */
export interface BotCharacterMessageLike {
  content: string;
  webhookId?: string | null;
  applicationId?: string | null;
  author?: { id?: string; username?: string } | null;
}

/** Classification of a Discord message by bot ownership and parsed character display name. */
export type CharacterMessageIdentity =
  { kind: 'not-character' } | { kind: 'bot-character'; displayName: string | null };

const DM_PREFIX_PATTERN = /^\*\*([^:\n]+?):\*\*/;

function isNonEmpty(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && value.length > 0;
}

/**
 * Check whether a message could be a character reply emitted by this bot
 * instance: in DMs, authored directly by the bot; in guilds, sent through a
 * webhook that does not belong to another bot application.
 */
export function isValidBotCharacterMessage(
  message: BotCharacterMessageLike,
  clientUserId: string,
  isDM: boolean
): boolean {
  if (isDM) {
    return isNonEmpty(clientUserId) && message.author?.id === clientUserId;
  }

  if (!isNonEmpty(message.webhookId)) {
    return false;
  }

  if (isNonEmpty(message.applicationId) && message.applicationId !== clientUserId) {
    return false;
  }

  return true;
}

/**
 * Extract the character display name from a DM `**Name:**` content prefix or a
 * guild webhook username carrying this bot's suffix. Returns `null` when no
 * recognized prefix or suffix is present.
 */
export function parseCharacterDisplayName(
  message: BotCharacterMessageLike,
  isDM: boolean,
  botTag: string | null
): string | null {
  if (isDM) {
    if (message.content.length > 0) {
      const prefixMatch = DM_PREFIX_PATTERN.exec(message.content);
      if (prefixMatch !== null) {
        return prefixMatch[1];
      }
    }
    return null;
  }

  if (isNonEmpty(message.author?.username)) {
    const botSuffix = deriveBotSuffix(botTag);
    return botSuffix.length > 0 ? stripBotSuffix(message.author.username, botSuffix) : null;
  }

  return null;
}

/**
 * Classify a Discord message as either not a character reply or a bot-owned
 * character reply with its parsed display name (or `null` when the guild
 * webhook's `applicationId` proves bot ownership even without a parseable
 * username suffix).
 */
export function identifyBotCharacterMessage(
  message: BotCharacterMessageLike,
  clientUserId: string,
  isDM: boolean,
  botTag: string | null
): CharacterMessageIdentity {
  if (!isValidBotCharacterMessage(message, clientUserId, isDM)) {
    return { kind: 'not-character' };
  }

  const displayName = parseCharacterDisplayName(message, isDM, botTag);
  if (displayName !== null) {
    return { kind: 'bot-character', displayName };
  }

  if (!isDM && isNonEmpty(message.applicationId) && message.applicationId === clientUserId) {
    return { kind: 'bot-character', displayName: null };
  }

  return { kind: 'not-character' };
}
