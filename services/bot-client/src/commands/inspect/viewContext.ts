/**
 * Viewer-aware rendering context for the /inspect command.
 *
 * Threaded through view builders so they can redact character internals
 * (system prompt, memory previews) when the inspecting user does not own
 * the personality the diagnostic log was generated against.
 *
 * Computed once per interaction from `interaction.user.id` (not cached from
 * the original /inspect invocation). This is the defense-in-depth path —
 * ephemeral replies already prevent other users from seeing the buttons,
 * but each click still re-evaluates ownership against the clicker.
 *
 * The context also carries the bot-owner bit on its own (`isBotOwner`),
 * separate from `canViewCharacter` — it gates header-id-tag masking at the
 * dispatch seam in `maskHeaderIdTags.ts`, which is a different axis than
 * character-internal redaction (see that field's doc comment).
 */

import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';
import type { DiagnosticLog } from './types.js';

export interface ViewContext {
  /**
   * True if the inspecting user can see character-internal data
   * (system prompt content, memory preview text). False means the
   * relevant view builders redact those fields with a 🔒 affordance.
   *
   * - Bot owner → true (bot owner has full diagnostic access)
   * - Personality owner (non-empty `meta.personalityOwnerDiscordId` matching
   *   `inspectorDiscordId`) → true
   * - Non-owner → false
   * - Missing, `null`, or empty `meta.personalityOwnerDiscordId` → false for
   *   non-bot-owners (fails closed); bot owner still receives true.
   */
  canViewCharacter: boolean;

  /**
   * True if the inspecting user is the BOT owner (not the personality
   * owner). Gates header-id-tag masking in `maskHeaderIdTags.ts`'s
   * `payloadForViewer`: a character owner who is not the bot owner still
   * gets a masked payload, because this bit — not `canViewCharacter` —
   * is the one that decides.
   */
  isBotOwner: boolean;
}

/**
 * Compute the view context for a given inspector + diagnostic log.
 *
 * @param log - the resolved diagnostic log
 * @param inspectorDiscordId - Discord user ID of the user clicking the button
 *   (or running the slash command). MUST be the clicker's id, not the
 *   original /inspect invoker — see file header.
 */
export function computeViewContext(log: DiagnosticLog, inspectorDiscordId: string): ViewContext {
  const ownerDiscordId = log.data.meta.personalityOwnerDiscordId;
  const botOwner = isBotOwner(inspectorDiscordId);
  const canViewCharacter =
    botOwner ||
    (typeof ownerDiscordId === 'string' &&
      ownerDiscordId.length > 0 &&
      ownerDiscordId === inspectorDiscordId);
  return { canViewCharacter, isBotOwner: botOwner };
}
