/**
 * Tests for the topic-page builder shared by the cascade dashboards.
 */

import { describe, it, expect } from 'vitest';
import {
  WRITABLE_CONFIG_TIERS,
  type WritableConfigTier,
} from '@tzurot/common-types/schemas/api/configOverrides';
import { buildCascadePages } from './settingsTopicPages.js';
import { ALL_SETTINGS, DISABLE_ONLY_SENTENCE, MEMORY_SETTINGS } from './settingsConfig.js';

const EXPECTED_HISTORY_IDS = [
  'sameChannelRenderMode',
  'sameChannelVerbatimExchanges',
  'crossChannelHistoryEnabled',
  'crossChannelMaxMessages',
  'shareHistoryAcrossPersonalities',
  'maxMessages',
  'maxAge',
];

const EXPECTED_LTM_IDS = ['shareLtmAcrossPersonalities', 'memoryScoreThreshold', 'memoryLimit'];

const EXPECTED_DISPLAY_IDS = ['footerStyle', 'maxImages'];

const EXPECTED_BY_TIER: Record<
  WritableConfigTier,
  {
    voiceIds: readonly string[];
    disableOnlyIds: readonly string[];
  }
> = {
  admin: {
    voiceIds: ['voiceTranscriptionEnabled', 'voiceResponseMode'],
    disableOnlyIds: [],
  },
  personality: {
    voiceIds: ['voiceResponseMode'],
    disableOnlyIds: ['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities'],
  },
  channel: {
    voiceIds: ['voiceResponseMode'],
    disableOnlyIds: ['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities'],
  },
  'user-default': {
    voiceIds: ['voiceResponseMode'],
    disableOnlyIds: [],
  },
  'user-personality': {
    voiceIds: ['voiceResponseMode'],
    disableOnlyIds: [],
  },
};

describe('buildCascadePages', () => {
  it.each(WRITABLE_CONFIG_TIERS)(
    'produces exact page settingIds and disableOnly flags for %s tier',
    tier => {
      const { pages, settings } = buildCascadePages(tier);
      const expected = EXPECTED_BY_TIER[tier];

      expect(pages.map(page => page.id)).toEqual(['history', 'ltm', 'voice', 'display']);
      expect(pages[0].settingIds).toEqual(EXPECTED_HISTORY_IDS);
      expect(pages[1].settingIds).toEqual(EXPECTED_LTM_IDS);
      expect(pages[2].settingIds).toEqual(expected.voiceIds);
      expect(pages[3].settingIds).toEqual(EXPECTED_DISPLAY_IDS);

      const expectedAllIds = [
        ...EXPECTED_HISTORY_IDS,
        ...EXPECTED_LTM_IDS,
        ...expected.voiceIds,
        ...EXPECTED_DISPLAY_IDS,
      ];
      expect(settings.map(s => s.id).sort()).toEqual([...expectedAllIds].sort());

      const actualDisableOnly = settings.filter(s => s.disableOnly === true).map(s => s.id);
      expect(actualDisableOnly.sort()).toEqual([...expected.disableOnlyIds].sort());

      for (const id of expected.disableOnlyIds) {
        const base = MEMORY_SETTINGS.find(s => s.id === id);
        const copy = settings.find(s => s.id === id);
        expect(copy?.helpText, `${tier}.${id}`).toBe(`${base?.helpText} ${DISABLE_ONLY_SENTENCE}`);
      }
    }
  );

  it('reuses base setting objects unchanged when no value constraint applies', () => {
    for (const tier of ['admin', 'user-default', 'user-personality'] as const) {
      const { settings } = buildCascadePages(tier);
      for (const setting of settings) {
        const base = ALL_SETTINGS.find(candidate => candidate.id === setting.id);
        expect(setting, `${tier}.${setting.id}`).toBe(base);
      }
    }
  });

  it('does not mutate the shared ALL_SETTINGS or MEMORY_SETTINGS definitions', () => {
    for (const tier of WRITABLE_CONFIG_TIERS) {
      buildCascadePages(tier);
    }
    expect(ALL_SETTINGS.some(setting => setting.disableOnly === true)).toBe(false);
    expect(MEMORY_SETTINGS.some(setting => setting.disableOnly === true)).toBe(false);
  });
});
