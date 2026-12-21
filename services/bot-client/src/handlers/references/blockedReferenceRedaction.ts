/**
 * Denylist context filter for the reference path (replies, message links).
 *
 * The live channel fetch drops BLOCK-denied users' messages from context; this
 * applies the same predicate to extracted references so a blocked user's text
 * is not carried into the prompt through a quote. MUTE entries never reach
 * here: the predicate is the BLOCK-mode checker, so muted authors stay.
 */

import { UNKNOWN_USER_DISCORD_ID } from '@tzurot/common-types/constants/message';
import {
  type ReferencedMessage,
  type StoredReferencedMessage,
} from '@tzurot/common-types/types/schemas/message';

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
function toHiddenReference(ref: ReferencedMessage): ReferencedMessage {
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

/**
 * Redact references authored by a BLOCK-denied user, in place of the originals.
 * Runs on the flat reference list, so nested (depth > 0) references are covered.
 *
 * Limit: the author is read from `discordUserId`. A forwarded snapshot carries
 * `UNKNOWN_USER_DISCORD_ID` (Discord strips author identity from snapshots, and
 * the reference has no forwarded-origin field), so a forward cannot be matched
 * against the denylist and is returned unchanged.
 *
 * @param isBlockDenied - undefined means no filtering
 */
export function redactBlockedReferences(
  references: ReferencedMessage[],
  isBlockDenied: ((discordUserId: string) => boolean) | undefined
): ReferencedMessage[] {
  if (isBlockDenied === undefined) {
    return references;
  }
  return references.map(ref =>
    ref.discordUserId !== UNKNOWN_USER_DISCORD_ID && isBlockDenied(ref.discordUserId)
      ? toHiddenReference(ref)
      : ref
  );
}
