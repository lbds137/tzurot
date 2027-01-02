/**
 * Topic pages for the cascade dashboards: the four pages every settings
 * dashboard shares (Chat history, Long-term memory, Voice, Display and images).
 * Each setting sits on exactly one page. The admin dashboard adds its System
 * pages on top (systemSettingsConfig.ts).
 */

import { ENTITY_EMOJI } from '@tzurot/common-types/constants/uxVocabulary';
import {
  isDisallowedTierOverrideValue,
  isFieldAllowedAtTier,
  type WritableConfigTier,
} from '@tzurot/common-types/schemas/api/configOverrides';
import { ALL_SETTINGS, DISABLE_ONLY_SENTENCE } from './settingsConfig.js';
import type { SettingDefinition, SettingsPage } from './types.js';

const DISABLE_ONLY_HELP_SUFFIX = ` ${DISABLE_ONLY_SENTENCE}`;

const CASCADE_PAGE_TEMPLATES: readonly SettingsPage[] = [
  {
    id: 'history',
    label: 'Chat history',
    emoji: '💬',
    settingIds: [
      'sameChannelRenderMode',
      'sameChannelVerbatimExchanges',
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
    settingIds: ['voiceTranscriptionEnabled', 'voiceResponseMode'],
  },
  {
    id: 'display',
    label: 'Display and images',
    emoji: '🎨',
    settingIds: ['footerStyle', 'maxImages'],
  },
];

/**
 * The four cascade topic pages plus the flat setting list for a given writable
 * cascade tier. Both field visibility (`isFieldAllowedAtTier`) and disable-only
 * constraints (`isDisallowedTierOverrideValue`) derive directly from
 * `CONFIG_FIELD_TIER_POLICIES`, without mutating shared setting definitions.
 */
export function buildCascadePages(tier: WritableConfigTier): {
  pages: SettingsPage[];
  settings: SettingDefinition[];
} {
  const settings = ALL_SETTINGS.filter(setting => isFieldAllowedAtTier(tier, setting.id)).map(
    setting => {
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
    }
  );

  const allowedIds = new Set(settings.map(setting => setting.id));
  const pages: SettingsPage[] = CASCADE_PAGE_TEMPLATES.map(page => ({
    ...page,
    settingIds: page.settingIds.filter(id => allowedIds.has(id)),
  }));

  return { settings, pages };
}
