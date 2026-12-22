/**
 * Settings Configuration
 *
 * Defines the available settings for the settings dashboard.
 * Shared across /admin settings, /channel settings, /character settings,
 * /character overrides, and /settings defaults.
 *
 * Settings are grouped by category:
 * - EXTENDED_CONTEXT_SETTINGS: message count, age, image limits
 * - MEMORY_SETTINGS: LTM and cross-channel history behavior
 * - DISPLAY_SETTINGS: model footer indicator
 * - VOICE_SETTINGS: transcription (admin tier) + voice response mode
 */

import {
  isDisallowedTierOverrideValue,
  type ConfigOverrideSource,
} from '@tzurot/common-types/schemas/api/configOverrides';
import { SettingType, type SettingDefinition } from './types.js';

/** Standing voice-enabled note shared verbatim by the user-facing cascade configs. */
export const VOICE_ENABLED_DESCRIPTION_NOTE =
  "🔊 Voice replies also need the character's voice enabled by its creator — `/voice view` shows whether it is.";

/**
 * Dashboard settings definitions
 */
export const EXTENDED_CONTEXT_SETTINGS: SettingDefinition[] = [
  {
    id: 'maxMessages',
    label: 'Recent messages to read',
    emoji: '💬',
    description:
      'How many recent messages the character reads before it replies. ' +
      'More gives it more to go on, but replies take longer.',
    type: SettingType.NUMERIC,
    min: 1,
    max: 100,
    placeholder: 'Enter a number (1-100) or "default"',
    helpText: 'Discord API limit: 100 messages per fetch',
  },
  {
    id: 'maxAge',
    label: 'Oldest message to read',
    emoji: '⏱️',
    description:
      'Messages older than this are skipped. "off" means any age, up to the message limit.',
    type: SettingType.DURATION,
    placeholder: 'e.g., 2h, 30m, 1d, or "off"',
    helpText: 'Examples: 30m (30 minutes), 2h (2 hours), 1d (1 day)',
  },
  {
    id: 'maxImages',
    label: 'Images to look at',
    emoji: '🖼️',
    description:
      'How many recent images from earlier messages the character looks at. ' +
      'At 0 it skips images from earlier messages.',
    type: SettingType.NUMERIC,
    min: 0,
    max: 20,
    placeholder: 'Enter a number (0-20) or "default"',
    helpText: '0 = lazy mode (process on reference), higher values = proactive processing',
  },
];

/**
 * Memory and cross-channel settings definitions
 */
export const MEMORY_SETTINGS: SettingDefinition[] = [
  {
    id: 'crossChannelHistoryEnabled',
    label: 'Read other channels',
    emoji: '🔀',
    description:
      'Lets the character also read its conversations with the same person in other channels, ' +
      'when there is room.',
    type: SettingType.TRI_STATE,
    helpText:
      'When enabled, fills unused context with conversation history from other channels ' +
      "where you've talked to this character. Privacy note: the character may reference " +
      'those conversations anywhere it talks to you — including channels more public than ' +
      'the one they happened in — so leave this disabled if you keep some conversations separate.',
  },
  {
    id: 'crossChannelRenderMode',
    label: 'Replies from other channels',
    emoji: '🗣️',
    description:
      'What the character sees from other channels: the whole conversation, or only what ' +
      'people said to it. Applies only when "Read other channels" is on.',
    type: SettingType.ENUM,
    choices: [
      {
        value: 'both',
        label: 'Full text',
        emoji: '💬',
        description: 'Both sides, exactly as written.',
      },
      {
        value: 'user-only',
        label: 'Leave them out',
        emoji: '🙋',
        description: 'Only what people said to it.',
      },
    ],
    helpText: 'Only applies when Read other channels is enabled.',
  },
  {
    id: 'crossChannelMaxMessages',
    label: 'Messages from other channels',
    emoji: '🔢',
    description: 'How many recent messages to read from other channels, all of them together.',
    type: SettingType.NUMERIC,
    min: 1,
    max: 100,
    placeholder: 'Enter a number (1-100) or "default"',
    nullDisplay: 'Same as Recent messages to read',
    helpText:
      'Applies only when Read other channels is enabled. This is a total across ' +
      'channels, not per channel, and it counts messages as fetched — with ' +
      'Replies from other channels set to Leave them out, the character sees fewer ' +
      'than this number, since the replies are dropped after the fetch.',
  },
  {
    id: 'sameChannelRenderMode',
    label: 'Older replies in this channel',
    emoji: '📜',
    description: "How the character's own older replies appear when it rereads this channel.",
    type: SettingType.ENUM,
    choices: [
      {
        value: 'both',
        label: 'Full text',
        emoji: '💬',
        description: 'Every reply exactly as written.',
      },
      {
        value: 'summarized',
        label: 'Summaries',
        emoji: '📝',
        description: 'A short note of what it said. Helps stop it copying its own style.',
      },
      {
        value: 'user-only',
        label: 'Leave them out',
        emoji: '🙋',
        description: 'Only what people said to it.',
      },
    ],
    helpText: 'The most recent exchanges always stay verbatim — see Keep word for word.',
  },
  {
    id: 'sameChannelVerbatimExchanges',
    label: 'Keep word for word',
    emoji: '🔒',
    description:
      'How many of the latest exchanges stay exactly as written. ' +
      "An exchange ends with the character's reply.",
    type: SettingType.NUMERIC,
    min: 1,
    max: 50,
    placeholder: 'Enter a number (1-50) or "default"',
    nullDisplay: '10 (built-in default)',
    helpText: 'Has no effect while "Older replies in this channel" is set to Full text.',
  },
  {
    id: 'shareLtmAcrossPersonalities',
    label: 'Share memories between characters',
    emoji: '🧠',
    description:
      "Lets each character use long-term memories from the same person's talks with other characters.",
    type: SettingType.TRI_STATE,
    helpText:
      'When enabled, long-term memories are shared across all characters ' +
      'instead of being per-character',
  },
  {
    id: 'shareHistoryAcrossPersonalities',
    label: "See each other's chat",
    emoji: '📜',
    description:
      "Whether characters in the same channel see each other's replies and the messages " +
      'people send them.',
    type: SettingType.ENUM,
    choices: [
      {
        value: 'always',
        label: 'Always',
        emoji: '📜',
        description: "Characters see each other's replies, and what people say to them.",
      },
      {
        value: 'guilds-only',
        label: 'In servers only',
        emoji: '🏰',
        description:
          'Shared in servers. In DMs, each character reads only its own conversation with you.',
      },
      {
        value: 'dms-only',
        label: 'In DMs only',
        emoji: '✉️',
        description:
          'Shared in DMs. In servers, each character reads only its own conversation with you.',
      },
      {
        value: 'never',
        label: 'Never',
        emoji: '🔒',
        description: 'Each character reads only its own conversation with you.',
      },
    ],
    helpText:
      'In DMs, not sharing covers everything a character picks up on its own. ' +
      "Replying directly to another character's message still shows it that message, " +
      'since you quoted it on purpose. In servers, not sharing covers saved history only: ' +
      'recent messages still visible in the channel can still be included, since everyone ' +
      'there can already see them.',
  },
  {
    id: 'memoryScoreThreshold',
    label: 'How closely a memory must match',
    emoji: '📊',
    description:
      'From 0 to 1. Higher brings back only close matches; lower brings back more, ' +
      'including loose ones.',
    type: SettingType.NUMERIC,
    min: 0,
    max: 1,
    placeholder: 'Enter a number (0-1) or "default"',
    helpText: 'Default: 0.5. Range 0 (everything) to 1 (exact match only)',
  },
  {
    id: 'memoryLimit',
    label: 'Memories per reply',
    emoji: '📝',
    description:
      'The most long-term memories a character can use for one reply. 0 turns memories off.',
    type: SettingType.NUMERIC,
    min: 0,
    max: 100,
    placeholder: 'Enter a number (0-100) or "default"',
    helpText: 'Default: 20. Set to 0 to disable memory retrieval',
  },
];

/**
 * Display settings definitions
 */
export const DISPLAY_SETTINGS: SettingDefinition[] = [
  {
    id: 'footerStyle',
    label: 'Line under each reply',
    emoji: '🏷️',
    description: 'How the line under each reply looks. Fallback and failure notices always show.',
    type: SettingType.ENUM,
    choices: [
      {
        value: 'compact',
        label: 'Compact',
        emoji: '🔣',
        description:
          'The model, with modes as emoji: 🌱 fresh, 👻 incognito, 📍 auto-reply, 🆓 free, ⏰ late.',
      },
      {
        value: 'words',
        label: 'Words',
        emoji: '🔤',
        description: 'The model, with every mode spelled out.',
      },
      {
        value: 'off',
        label: 'Off',
        emoji: '🚫',
        description:
          'Hides the model line. If Off is your default, voice messages also drop the line ' +
          'saying who wrote the transcript.',
      },
    ],
  },
];

/**
 * Voice transcription setting — admin tier only.
 * voiceTranscriptionEnabled is only read in VoiceMessageProcessor.ts at the admin level.
 */
const VOICE_TRANSCRIPTION_SETTING: SettingDefinition = {
  id: 'voiceTranscriptionEnabled',
  label: 'Turn voice messages into text',
  emoji: '🎙️',
  description:
    'Writes out voice messages so characters can read them. ' +
    'Needs the voice engine service (VOICE_ENGINE_URL).',
  type: SettingType.TRI_STATE,
  helpText: 'Requires a running voice engine service (VOICE_ENGINE_URL)',
};

/**
 * Voice response mode setting — available at all cascade tiers.
 * voiceResponseMode is read through the full cascade in TTSStep.
 */
const VOICE_RESPONSE_MODE_SETTING: SettingDefinition = {
  id: 'voiceResponseMode',
  label: 'Spoken replies',
  emoji: '🔊',
  description: 'When a character answers out loud.',
  type: SettingType.ENUM,
  choices: [
    {
      value: 'always',
      label: 'Always',
      emoji: '🔊',
      description: 'It answers out loud every time.',
    },
    {
      value: 'voice-only',
      label: 'Only when you send voice',
      emoji: '🎙️',
      description: 'It answers out loud only when you send a voice message.',
    },
    {
      value: 'never',
      label: 'Never',
      emoji: '🔇',
      description: 'It answers in text only.',
    },
  ],
  helpText: 'The character also needs a voice set up.',
};

/** All voice settings (admin tier only — includes transcription) */
export const VOICE_SETTINGS: SettingDefinition[] = [
  VOICE_TRANSCRIPTION_SETTING,
  VOICE_RESPONSE_MODE_SETTING,
];

/**
 * Voice cascade settings (voiceResponseMode only — for non-admin tiers).
 * voiceTranscriptionEnabled is only read at admin tier, so exposing it
 * in non-admin dashboards would mislead users.
 */
export const VOICE_CASCADE_SETTINGS: SettingDefinition[] = [VOICE_RESPONSE_MODE_SETTING];

/**
 * All known settings across all groups. Single source of truth for setting lookups.
 * Note: VOICE_CASCADE_SETTINGS is intentionally excluded — it's a render-time subset
 * of VOICE_SETTINGS, not a separate group. All voice settings are included via VOICE_SETTINGS.
 */
export const ALL_SETTINGS: SettingDefinition[] = [
  ...EXTENDED_CONTEXT_SETTINGS,
  ...MEMORY_SETTINGS,
  ...DISPLAY_SETTINGS,
  ...VOICE_SETTINGS,
];

/**
 * The sentence that says who can turn a sharing setting on. Shared by the
 * help text here and the rejection in settingsUpdate.ts, so the two never
 * drift apart.
 */
export const DISABLE_ONLY_SENTENCE =
  'Only each person can turn this on for themselves. Here you can turn it off or use the default.';

const DISABLE_ONLY_HELP_SUFFIX = ` ${DISABLE_ONLY_SENTENCE}`;

/**
 * The shared D14 concern-page grouping for cascade dashboards (design-system
 * §3.3 pagination-by-concern): Memory · Context & Display · Voice. One map for
 * every tier — the caller passes its tier's voice subset (admin includes the
 * transcription toggle; other tiers pass VOICE_CASCADE_SETTINGS), which keeps
 * the 11-vs-10 discrepancy a render-time filter, not a second grouping.
 *
 * When `options.tier` is provided, opt-in sharing settings whose enabling is
 * disallowed at that tier are shallow-copied with `disableOnly: true` and
 * updated help text without mutating `MEMORY_SETTINGS`.
 */
export function buildCascadePages(
  voiceSettings: SettingDefinition[],
  options?: { tier?: ConfigOverrideSource }
): {
  pages: { id: string; label: string; settingIds: string[] }[];
  settings: SettingDefinition[];
} {
  const tier = options?.tier;
  const memorySettings: SettingDefinition[] =
    tier === undefined
      ? MEMORY_SETTINGS
      : MEMORY_SETTINGS.map(setting => {
          if (!isDisallowedTierOverrideValue(tier, setting.id, true)) {
            return setting;
          }
          const helpText =
            setting.helpText !== undefined && setting.helpText.length > 0
              ? `${setting.helpText}${DISABLE_ONLY_HELP_SUFFIX}`
              : DISABLE_ONLY_HELP_SUFFIX.trimStart();
          return {
            ...setting,
            disableOnly: true,
            helpText,
          };
        });
  const settings = [
    ...memorySettings,
    ...EXTENDED_CONTEXT_SETTINGS,
    ...DISPLAY_SETTINGS,
    ...voiceSettings,
  ];
  return {
    settings,
    pages: [
      { id: 'memory', label: 'Memory', settingIds: memorySettings.map(s => s.id) },
      {
        id: 'context-display',
        label: 'Context & Display',
        settingIds: [...EXTENDED_CONTEXT_SETTINGS, ...DISPLAY_SETTINGS].map(s => s.id),
      },
      { id: 'voice', label: 'Voice', settingIds: voiceSettings.map(s => s.id) },
    ],
  };
}
