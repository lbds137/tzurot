/**
 * "Who decided" sentence for a cascading setting on a settings dashboard.
 *
 * One plain sentence says whose choice is IN EFFECT. When this page's own tier
 * holds the value, the sentence says so; otherwise it names the tier that does
 * hold it. A local override that is NOT the value in effect says so explicitly,
 * because the page's own value is not what the bot is using.
 */

import { escapeMarkdown } from 'discord.js';
import type { DashboardLevel, SettingSource } from './types.js';

export interface WhoDecidedInput {
  /** The dashboard page's level (decides this page's own source tier) */
  level: DashboardLevel;
  /** The tier whose value is currently in effect */
  source: SettingSource;
  /** Whether this page's own tier holds a value for the setting */
  hasLocalOverride: boolean;
  /** The bot's username when the dashboard opened; absent on older sessions */
  botName?: string;
}

/** Each page's own source tier. Global pages hold the admin tier. */
const OWN_TIER: Record<DashboardLevel, SettingSource> = {
  global: 'admin',
  channel: 'channel',
  personality: 'personality',
  'user-default': 'user-default',
  'user-personality': 'user-personality',
};

/** Sentence for a page whose own tier holds the value in effect. */
const OWN_SENTENCE: Record<DashboardLevel, string> = {
  global: 'You chose this for everyone.',
  channel: 'Set for this channel.',
  personality: 'Set for this character.',
  'user-default': 'You chose this for yourself.',
  'user-personality': 'You chose this for this character.',
};

const NOT_IN_USE = " The value set here isn't being used.";

function inheritedSentence(source: SettingSource, botName: string | undefined): string {
  switch (source) {
    case 'admin':
      return botName === undefined
        ? "From the bot's setting for everyone."
        : `From ${botName}'s setting for everyone.`;
    case 'personality':
      return "From this character's settings.";
    case 'channel':
      return "From this channel's settings.";
    case 'user-default':
      return 'From your own defaults.';
    case 'user-personality':
      return 'From your choice for this character.';
    case 'hardcoded':
      return 'Built-in default.';
  }
}

/**
 * Build the "who decided" sentence for one setting on one dashboard page.
 */
export function describeWhoDecided({
  level,
  source,
  hasLocalOverride,
  botName,
}: WhoDecidedInput): string {
  const ownTier = OWN_TIER[level];
  if (hasLocalOverride && source === ownTier) {
    return OWN_SENTENCE[level];
  }
  // The bot's name is free text in a description: escape it like every other
  // name that reaches a dashboard render site. An empty name is absent.
  const safeBotName =
    botName !== undefined && botName.length > 0
      ? escapeMarkdown(botName, { maskedLink: true })
      : undefined;
  const inherited = inheritedSentence(source, safeBotName);
  return hasLocalOverride ? `${inherited}${NOT_IN_USE}` : inherited;
}
