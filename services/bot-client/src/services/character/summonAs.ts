/**
 * The `as` option on `/chime-in` and `/random`: who the character thinks is
 * asking. One module owns the option's choices, its texts, the resolver that
 * turns it into the engine's anonymity flag, and the private-summon notice.
 *
 * `as=me` keeps the invoker's persona and memories; `as=stranger` drops them
 * and keeps nothing. A summon that is a stranger only by default (no `as`
 * chosen) gets no notice: the notice is for a choice the person made.
 */

import { escapeMarkdown, type ChatInputCommandInteraction } from 'discord.js';
import { FOOTER_MODE_TAGS } from '@tzurot/common-types/constants/footerVocabulary';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('summon-as');

/** The option's name on the command. */
export const SUMMON_AS_OPTION_NAME = 'as';

/** Value of the `Me` choice. */
export const SUMMON_AS_ME = 'me';

/** Value of the `A stranger` choice. */
export const SUMMON_AS_STRANGER = 'stranger';

/** Choices offered on the `as` option, in display order. */
export const SUMMON_AS_CHOICES = [
  { name: 'Me — my persona and memories', value: SUMMON_AS_ME },
  { name: 'A stranger — no persona, no memories, nothing kept', value: SUMMON_AS_STRANGER },
] as const;

/** Description of the `as` option on `/random`, which can carry a message. */
export const SUMMON_AS_DESCRIPTION_RANDOM =
  'Who the character thinks is asking. Default: a stranger, or you if you send a message.';

/** Description of the `as` option on `/chime-in`, which never carries a message. */
export const SUMMON_AS_DESCRIPTION_CHIME_IN =
  'Who the character thinks is asking. Default: a stranger.';

const STRANGER_MESSAGE_LINE =
  "Your message is posted here under your persona's name (or your Discord name if you have none), so people in the channel can see it. The character doesn't know who you are for this reply. Later on, it can still read that message in this channel, with the name on it.";

/**
 * Resolve the anonymity flag for a summon from its `as` option.
 *
 * `as` wins when present. With no `as`, the raw old `incognito` boolean is read
 * as a fallback, because a client holding the old command definition may still
 * send it for one release. Returns null when neither was given, so the engine's
 * own default applies.
 *
 * Returns true (the private side) for any other `as` string and logs a warning
 * without its value.
 */
export function readSummonIncognito(interaction: ChatInputCommandInteraction): boolean | null {
  const { options } = interaction;
  const as = options.getString(SUMMON_AS_OPTION_NAME);
  if (as === SUMMON_AS_STRANGER) {
    return true;
  }
  if (as === SUMMON_AS_ME) {
    return false;
  }
  if (as !== null) {
    logger.warn('Unrecognized summon as value; treating it as a stranger');
    return true;
  }
  // Fallback for a client holding the old `incognito` option. Whether Discord
  // still sends an option the current definition no longer lists is unverified;
  // the read is harmless if it never does. Remove one release after `as` ships
  // (TASK-1839).
  return options.getBoolean('incognito');
}

/**
 * The private notice for one summoned stranger. The name is escaped here, since
 * display names are author-authored and the line is bold-wrapped.
 */
export function buildStrangerNotice(displayName: string, hasMessage: boolean): string {
  const head = `${FOOTER_MODE_TAGS.stranger.emoji} **${escapeMarkdown(displayName)} was summoned as a stranger.** It isn't given your persona or its memories of you, and it won't remember this.`;
  return hasMessage ? `${head}\n${STRANGER_MESSAGE_LINE}` : head;
}

/** The private notice for a tag fan-out of several characters the person chose a stranger for. */
export function buildStrangerTagNotice(): string {
  return `${FOOTER_MODE_TAGS.stranger.emoji} **You summoned these characters as a stranger.** They aren't given your persona or their memories of you, and they won't remember this.`;
}
