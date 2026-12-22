/**
 * Tests for the display text in settingsConfig — labels, choice descriptions,
 * and the shared disable-only sentence. Display text only: keys, ids and
 * stored values are pinned elsewhere.
 */

import { describe, it, expect } from 'vitest';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import {
  DashboardView,
  SettingType,
  type SettingsData,
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
} from './types.js';
import {
  ALL_SETTINGS,
  DISABLE_ONLY_SENTENCE,
  EXTENDED_CONTEXT_SETTINGS,
} from './settingsConfig.js';
import { SYSTEM_SETTINGS_DEFINITIONS } from './systemSettingsConfig.js';
import { buildSettingEmbed } from './SettingsDashboardBuilder.js';
import { CHANNEL_SETTINGS_CONFIG } from '../../../commands/channel/settings.js';
import { CHARACTER_SETTINGS_CONFIG } from '../../../commands/character/settings.js';

const MAX_LABEL_LENGTH = 40;
const MAX_FIELD_VALUE_LENGTH = 1024;

/**
 * The drill-down "What each choice does" lines, pinned literally per enum
 * setting. A described choice that loses its description drops its line here,
 * so this fails rather than silently passing.
 */
const EXPECTED_CHOICE_LINES: Record<string, readonly string[]> = {
  crossChannelRenderMode: [
    '💬 **Full text**: Both sides, exactly as written.',
    '🙋 **Leave them out**: Only what people said to it.',
  ],
  sameChannelRenderMode: [
    '💬 **Full text**: Every reply exactly as written.',
    '📝 **Summaries**: A short note of what it said. Helps stop it copying its own style.',
    '🙋 **Leave them out**: Only what people said to it.',
  ],
  shareHistoryAcrossPersonalities: [
    "📜 **Always**: Characters see each other's replies, and what people say to them.",
    '🏰 **In servers only**: Shared in servers. In DMs, each character reads only its own conversation with you.',
    '✉️ **In DMs only**: Shared in DMs. In servers, each character reads only its own conversation with you.',
    '🔒 **Never**: Each character reads only its own conversation with you.',
  ],
  footerStyle: [
    '🔣 **Compact**: The model, with modes as emoji: 🌱 fresh, 👻 incognito, 📍 auto-reply, 🆓 free, ⏰ late.',
    '🔤 **Words**: The model, with every mode spelled out.',
    '🚫 **Off**: Hides the model line. If Off is your default, voice messages also drop the line saying who wrote the transcript.',
  ],
  voiceResponseMode: [
    '🔊 **Always**: It answers out loud every time.',
    '🎙️ **Only when you send voice**: It answers out loud only when you send a voice message.',
    '🔇 **Never**: It answers in text only.',
  ],
};

describe('settingsConfig display text', () => {
  it('names the recent-messages setting in plain words', () => {
    const maxMessages = EXTENDED_CONTEXT_SETTINGS.find(s => s.id === 'maxMessages');
    expect(maxMessages?.label).toBe('Recent messages to read');
  });

  it.each([
    ['ALL_SETTINGS', ALL_SETTINGS],
    ['SYSTEM_SETTINGS_DEFINITIONS', SYSTEM_SETTINGS_DEFINITIONS],
  ])('keeps every %s label within the 40-character limit', (_name, settings) => {
    const tooLong = settings
      .filter(s => s.label.length > MAX_LABEL_LENGTH)
      .map(s => `${s.id}: ${s.label.length}`);
    expect(tooLong).toEqual([]);
  });

  it('gives every disable-only setting the shared disable-only sentence', () => {
    const disableOnly = [
      ...CHANNEL_SETTINGS_CONFIG.settings,
      ...CHARACTER_SETTINGS_CONFIG.settings,
    ].filter(s => s.disableOnly === true);
    expect(disableOnly.length).toBeGreaterThan(0);
    for (const setting of disableOnly) {
      expect(setting.helpText).toContain(DISABLE_ONLY_SENTENCE);
    }
    expect(DISABLE_ONLY_SENTENCE).toBe(
      'Only each person can turn this on for themselves. Here you can turn it off or use the default.'
    );
  });

  describe('choice descriptions in the drill-down', () => {
    const config: SettingsDashboardConfig = {
      level: 'global',
      entityType: 'test-settings',
      titlePrefix: 'Test',
      color: DISCORD_COLORS.BLURPLE,
      settings: ALL_SETTINGS,
      scopeNote: () => 'test scope',
    };

    it('covers exactly the enum settings that carry described choices', () => {
      const described = ALL_SETTINGS.filter(
        s => s.type === SettingType.ENUM && s.choices?.some(c => c.description !== undefined)
      ).map(s => s.id);
      expect(described.sort()).toEqual(Object.keys(EXPECTED_CHOICE_LINES).sort());
    });

    it.each(Object.entries(EXPECTED_CHOICE_LINES))(
      '%s lists each described choice and stays within the field cap',
      (id, expectedLines) => {
        const setting = ALL_SETTINGS.find(s => s.id === id);
        if (setting === undefined) throw new Error(`${id} setting missing`);

        const session: SettingsDashboardSession = {
          level: 'global',
          entityId: 'test-entity',
          entityName: 'Test Entity',
          userId: 'user-123',
          messageId: 'msg-123',
          channelId: 'channel-123',
          lastActivityAt: new Date(),
          view: DashboardView.OVERVIEW,
          data: {
            [id]: {
              localValue: null,
              hasLocalOverride: false,
              effectiveValue: null,
              source: 'admin',
              parentValue: null,
            },
          } as SettingsData,
        };

        const embed = buildSettingEmbed(config, session, setting).toJSON();
        const field = embed.fields?.find(f => f.name === 'What each choice does');
        expect(field).toBeDefined();
        expect(field?.value.length).toBeLessThanOrEqual(MAX_FIELD_VALUE_LENGTH);
        expect(field?.value).toBe(expectedLines.join('\n'));
      }
    );
  });
});
