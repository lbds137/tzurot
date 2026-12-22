/**
 * Tests for the topic-page builder shared by the cascade dashboards.
 */

import { describe, it, expect } from 'vitest';
import { isDisallowedTierOverrideValue } from '@tzurot/common-types/schemas/api/configOverrides';
import { buildCascadePages } from './settingsTopicPages.js';
import {
  DISABLE_ONLY_SENTENCE,
  MEMORY_SETTINGS,
  VOICE_CASCADE_SETTINGS,
  VOICE_SETTINGS,
} from './settingsConfig.js';

describe('buildCascadePages', () => {
  it('builds the four shared topic pages in table order', () => {
    const { pages } = buildCascadePages(VOICE_CASCADE_SETTINGS);
    expect(pages.map(page => page.id)).toEqual(['history', 'ltm', 'voice', 'display']);
    expect(pages[0].settingIds).toEqual([
      'sameChannelRenderMode',
      'sameChannelVerbatimExchanges',
      'crossChannelRenderMode',
      'crossChannelHistoryEnabled',
      'crossChannelMaxMessages',
      'shareHistoryAcrossPersonalities',
      'maxMessages',
      'maxAge',
    ]);
    expect(pages[1].settingIds).toEqual([
      'shareLtmAcrossPersonalities',
      'memoryScoreThreshold',
      'memoryLimit',
    ]);
    expect(pages[2].settingIds).toEqual(['voiceResponseMode']);
    expect(pages[3].settingIds).toEqual(['footerStyle', 'maxImages']);
  });

  it('puts the voice settings the caller passes on the voice page', () => {
    const { pages } = buildCascadePages(VOICE_SETTINGS);
    const voice = pages.find(page => page.id === 'voice');
    expect(voice?.settingIds).toEqual(VOICE_SETTINGS.map(setting => setting.id));
  });

  it('leaves memory settings unchanged when no tier is given', () => {
    const { settings } = buildCascadePages(VOICE_CASCADE_SETTINGS);
    for (const setting of MEMORY_SETTINGS) {
      expect(settings.find(candidate => candidate.id === setting.id)).toBe(setting);
    }
    expect(settings.some(setting => setting.disableOnly === true)).toBe(false);
  });

  it('marks each opt-in sharing setting disallowed for the tier as disable-only', () => {
    const { settings } = buildCascadePages(VOICE_CASCADE_SETTINGS, { tier: 'channel' });
    const disallowed = MEMORY_SETTINGS.filter(setting =>
      isDisallowedTierOverrideValue('channel', setting.id, true)
    );
    expect(disallowed.length).toBeGreaterThan(0);
    for (const setting of disallowed) {
      const copy = settings.find(candidate => candidate.id === setting.id);
      expect(copy?.disableOnly, setting.id).toBe(true);
      expect(copy?.helpText, setting.id).toBe(`${setting.helpText} ${DISABLE_ONLY_SENTENCE}`);
    }
  });

  it('does not mutate the shared MEMORY_SETTINGS definitions', () => {
    buildCascadePages(VOICE_CASCADE_SETTINGS, { tier: 'channel' });
    expect(MEMORY_SETTINGS.some(setting => setting.disableOnly === true)).toBe(false);
  });
});
