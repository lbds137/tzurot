/**
 * Options for building message context.
 * Extracted from MessageContextBuilder for max-lines compliance.
 */

import type { ResolvedExtendedContextSettings } from '@tzurot/common-types/schemas/api/adminSettings';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import type { GuildMember, User } from 'discord.js';

export interface ContextBuildOptions {
  /**
   * Extended context settings: resolved limits for fetching recent Discord messages.
   * Includes maxMessages, maxAge, and maxImages limits.
   * When provided, merges Discord messages with DB conversation history.
   */
  extendedContext?: ResolvedExtendedContextSettings;
  /**
   * Bot's Discord user ID (required for extended context to identify assistant messages)
   */
  botUserId?: string;
  /**
   * Override user for context building (slash commands).
   * When provided, this user is used for userId, persona resolution, and BYOK lookup
   * instead of message.author. Required when the anchor message isn't from the invoking user.
   */
  overrideUser?: User;
  /**
   * Override guild member for context building (slash commands).
   * When provided, this member is used for display name and guild info extraction.
   * If overrideUser is set but overrideMember is not, we'll try to fetch the member.
   */
  overrideMember?: GuildMember | null;
  /**
   * Weigh-in mode flag (slash commands without message).
   * When true, the content parameter is the weigh-in prompt, not the anchor message content.
   * This prevents link replacements from the anchor message being applied to the prompt.
   */
  isWeighInMode?: boolean;
  /**
   * Anonymity flag (separate from weigh-in framing). When true, the summon is
   * anonymous: skip the persona-scoped STM-reset epoch so the user's
   * /conversation reset doesn't bound the shared channel history. A personal
   * summon (false) keeps the epoch. Defaults to isWeighInMode at the call site.
   */
  incognito?: boolean;
  /**
   * Discord message ids to drop from the live extended-context fetch (weigh-in
   * reroll: the reply being replaced still exists on Discord while the new one
   * is generated). Belt-and-braces for a weigh-in reroll: its `liveFetchBefore`
   * cut already excludes the reply being replaced. A triggered fetch needs
   * none: its `before` cut excludes the old reply too.
   */
  excludeDiscordMessageIds?: string[];
  /**
   * Discord message id the live extended-context fetch reads BEFORE, applied
   * only when `isWeighInMode` is true (weigh-in reroll: its old reply's earliest
   * chunk, so nothing posted after that reply reaches the model; plain weigh-in
   * without it: unbounded). Chat mode ignores this field and always reads before
   * the trigger message. The same id bounds the opportunistic sync.
   */
  liveFetchBefore?: string;
  /**
   * The privacy mode read when the message arrived. Wins over the one freshly
   * resolved while this context is built.
   */
  turnMode?: TurnMode;
}
