/**
 * Denylist context filter for the reference path (replies, message links).
 *
 * The live channel fetch drops BLOCK-denied users' messages from context; this
 * applies the same predicate to extracted references so a blocked user's text
 * is not carried into the prompt through a quote. MUTE entries never reach
 * here: the predicate is the BLOCK-mode checker, so muted authors stay.
 */

import { UNKNOWN_USER_DISCORD_ID } from '@tzurot/common-types/constants/message';
import { type ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { toHiddenReference } from '@tzurot/common-types/utils/hiddenReference';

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
