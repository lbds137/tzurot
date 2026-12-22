/**
 * Topic pages for the cascade dashboards: the four pages every settings
 * dashboard shares (Chat history, Long-term memory, Voice, Display and images).
 * Each setting sits on exactly one page. The admin dashboard adds its System
 * pages on top (systemSettingsConfig.ts).
 */

import { ENTITY_EMOJI } from '@tzurot/common-types/constants/uxVocabulary';
import {
  isDisallowedTierOverrideValue,
  type ConfigOverrideSource,
} from '@tzurot/common-types/schemas/api/configOverrides';
import {
  DISABLE_ONLY_SENTENCE,
  DISPLAY_SETTINGS,
  EXTENDED_CONTEXT_SETTINGS,
  MEMORY_SETTINGS,
} from './settingsConfig.js';
import type { SettingDefinition, SettingsPage } from './types.js';

const DISABLE_ONLY_HELP_SUFFIX = ` ${DISABLE_ONLY_SENTENCE}`;

/**
 * The memory and cross-channel settings for one tier. When a tier is given,
 * opt-in sharing settings whose enabling is disallowed there are shallow-copied
 * with `disableOnly: true` and updated help text, without mutating
 * `MEMORY_SETTINGS`.
 */
function tierMemorySettings(tier: ConfigOverrideSource | undefined): SettingDefinition[] {
  if (tier === undefined) {
    return MEMORY_SETTINGS;
  }
  return MEMORY_SETTINGS.map(setting => {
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
}

/**
 * The four cascade topic pages plus the flat setting list. Pages reference
 * settings by id, so the `disableOnly` copies from `tierMemorySettings` reach
 * every page through `settings`. The voice page takes the tier's voice subset
 * (admin includes the transcription toggle; other tiers pass
 * VOICE_CASCADE_SETTINGS).
 */
export function buildCascadePages(
  voiceSettings: SettingDefinition[],
  options?: { tier?: ConfigOverrideSource }
): {
  pages: SettingsPage[];
  settings: SettingDefinition[];
} {
  const memorySettings = tierMemorySettings(options?.tier);
  const settings = [
    ...memorySettings,
    ...EXTENDED_CONTEXT_SETTINGS,
    ...DISPLAY_SETTINGS,
    ...voiceSettings,
  ];
  return {
    settings,
    pages: [
      {
        id: 'history',
        label: 'Chat history',
        emoji: '💬',
        settingIds: [
          'sameChannelRenderMode',
          'sameChannelVerbatimExchanges',
          'crossChannelRenderMode',
          'crossChannelHistoryEnabled',
          'crossChannelMaxMessages',
          'shareHistoryAcrossPersonalities',
          'maxMessages',
          'maxAge',
        ],
      },
      {
        id: 'ltm',
        label: 'Long-term memory',
        emoji: ENTITY_EMOJI.memory,
        settingIds: ['shareLtmAcrossPersonalities', 'memoryScoreThreshold', 'memoryLimit'],
      },
      {
        id: 'voice',
        label: 'Voice',
        emoji: '🔊',
        settingIds: voiceSettings.map(setting => setting.id),
      },
      {
        id: 'display',
        label: 'Display and images',
        emoji: '🎨',
        settingIds: ['footerStyle', 'maxImages'],
      },
    ],
  };
}
