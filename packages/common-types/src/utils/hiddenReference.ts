/**
 * Placeholder shapes for references whose author is denylisted (BLOCK mode).
 *
 * Shared by bot-client (live reply/link references, history-link references)
 * and ai-worker (references stored on history rows), so both sides redact to
 * the identical placeholder.
 */

import { UNKNOWN_USER_DISCORD_ID } from '../constants/message.js';
import type { ReferencedMessage, StoredReferencedMessage } from '../types/schemas/message.js';

/** Content of a reference whose author is denylisted. */
export const HIDDEN_REFERENCE_CONTENT = 'message hidden';

/** Neutral display used for the hidden reference's author fields. */
export const HIDDEN_REFERENCE_AUTHOR = 'hidden';

/**
 * Replace a reference with a placeholder. Only the fields that keep the
 * `[Reference N]` link resolvable and the location readable survive; content,
 * embeds, attachments and every author-identity field are dropped, so the
 * worker has nothing to enrich (image descriptions, transcripts, personas).
 */
export function toHiddenReference(ref: ReferencedMessage): ReferencedMessage {
  return {
    referenceNumber: ref.referenceNumber,
    discordMessageId: ref.discordMessageId,
    sourceChannelId: ref.sourceChannelId,
    discordUserId: UNKNOWN_USER_DISCORD_ID,
    authorUsername: HIDDEN_REFERENCE_AUTHOR,
    authorDisplayName: HIDDEN_REFERENCE_AUTHOR,
    content: HIDDEN_REFERENCE_CONTENT,
    embeds: '',
    timestamp: ref.timestamp,
    locationContext: ref.locationContext,
  };
}

/**
 * Stored-history shape of the same placeholder. Keeps only the fields that
 * locate the message; content, embeds, attachments and every author-identity
 * field (`authorDiscordId`, `authorRole`, `authorPersonalityId`) are dropped.
 */
export function toHiddenStoredReference(ref: StoredReferencedMessage): StoredReferencedMessage {
  return {
    discordMessageId: ref.discordMessageId,
    sourceChannelId: ref.sourceChannelId,
    authorUsername: HIDDEN_REFERENCE_AUTHOR,
    authorDisplayName: HIDDEN_REFERENCE_AUTHOR,
    content: HIDDEN_REFERENCE_CONTENT,
    timestamp: ref.timestamp,
    locationContext: ref.locationContext,
  };
}
