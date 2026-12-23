/**
 * Tests for SettingsDashboardBuilder
 */

import { describe, it, expect } from 'vitest';
import { ButtonStyle, escapeMarkdown } from 'discord.js';
import {
  buildOverviewEmbed,
  buildSettingEmbed,
  buildSettingsSelectMenu,
  buildOverviewMessage,
  buildSettingMessage,
  getSettingById,
} from './SettingsDashboardBuilder.js';
import {
  buildEnumButtons,
  buildEditButtons,
  buildBooleanButtons,
  buildHomeRow,
} from './settingsButtonBuilders.js';
import {
  type SettingDefinition,
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
  type SettingsData,
  SettingType,
  DashboardView,
} from './types.js';
import type { APIButtonComponentWithCustomId, APIStringSelectComponent } from 'discord.js';
import { EXTENDED_CONTEXT_SETTINGS, MEMORY_SETTINGS, ALL_SETTINGS } from './settingsConfig.js';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import { ADMIN_SETTINGS_CONFIG } from '../../../commands/admin/settings.js';
import { CHARACTER_SETTINGS_CONFIG } from '../../../commands/character/settings.js';
import { CHANNEL_SETTINGS_CONFIG } from '../../../commands/channel/settings.js';
import { USER_DEFAULTS_CONFIG } from '../../../commands/settings/defaults/edit.js';
import { CHARACTER_OVERRIDES_CONFIG } from '../../../commands/character/overrides.js';

// Test fixtures
const createTestConfig = (): SettingsDashboardConfig => ({
  level: 'global',
  entityType: 'test-settings',
  titlePrefix: 'Test',
  color: DISCORD_COLORS.BLURPLE,
  settings: EXTENDED_CONTEXT_SETTINGS,
  scopeNote: () => 'test scope',
});

const createTestSession = (
  dataOverrides: Partial<SettingsData> = {}
): SettingsDashboardSession => ({
  level: 'channel',
  entityId: 'test-entity',
  entityName: 'Test Entity',
  userId: 'user-123',
  messageId: 'msg-123',
  channelId: 'channel-123',
  lastActivityAt: new Date(),
  view: DashboardView.OVERVIEW,
  data: {
    maxMessages: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: 50,
      source: 'admin',
      parentValue: 50,
    },
    maxAge: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: 7200,
      source: 'admin',
      parentValue: 7200,
    },
    maxImages: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: 10,
      source: 'admin',
      parentValue: 10,
    },
    crossChannelHistoryEnabled: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: false,
      source: 'hardcoded',
      parentValue: false,
    },
    shareLtmAcrossPersonalities: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: false,
      source: 'hardcoded',
      parentValue: false,
    },
    memoryScoreThreshold: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: 0.5,
      source: 'hardcoded',
      parentValue: 0.5,
    },
    memoryLimit: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: 20,
      source: 'hardcoded',
      parentValue: 20,
    },
    footerStyle: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: 'compact',
      source: 'hardcoded',
      parentValue: true,
    },
    voiceResponseMode: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: 'always',
      source: 'hardcoded',
      parentValue: 'always',
    },
    voiceTranscriptionEnabled: {
      localValue: null,
      hasLocalOverride: false,
      effectiveValue: true,
      source: 'hardcoded',
      parentValue: true,
    },
    ...dataOverrides,
  },
});

// Helper to extract embed fields
function getEmbedFields(embed: ReturnType<typeof buildOverviewEmbed>) {
  const json = embed.toJSON();
  return json.fields ?? [];
}

// Helper to extract select menu from action row
function getSelectMenu(
  row: ReturnType<typeof buildSettingsSelectMenu>
): APIStringSelectComponent | undefined {
  const json = row.toJSON();
  return json.components?.[0] as APIStringSelectComponent | undefined;
}

describe('SettingsDashboardBuilder', () => {
  describe('buildOverviewEmbed', () => {
    it('should create embed with correct title', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const embed = buildOverviewEmbed(config, session);
      const json = embed.toJSON();

      expect(json.title).toBe('Test Settings');
    });

    it('should include entity name in description', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const embed = buildOverviewEmbed(config, session);
      const json = embed.toJSON();

      expect(json.description).toContain('Test Entity');
    });

    it('renders the scope note between the base description and the select-a-setting hint', () => {
      const config: SettingsDashboardConfig = {
        ...createTestConfig(),
        scopeNote: () => 'SCOPE_NOTE_MARKER',
      };
      const session = createTestSession();

      const embed = buildOverviewEmbed(config, session);
      const description = embed.toJSON().description ?? '';

      const baseIndex = description.indexOf('Test Entity');
      const scopeIndex = description.indexOf('SCOPE_NOTE_MARKER');
      const hintIndex = description.indexOf('Select a setting below to modify it.');

      expect(baseIndex).toBeGreaterThanOrEqual(0);
      expect(scopeIndex).toBeGreaterThan(baseIndex);
      expect(hintIndex).toBeGreaterThan(scopeIndex);
    });

    it("combines session.descriptionNote with the config's when both are set", () => {
      const config: SettingsDashboardConfig = {
        ...createTestConfig(),
        descriptionNote: 'CONFIG_NOTE',
      };
      const session = { ...createTestSession(), descriptionNote: 'SESSION_NOTE' };

      const description = buildOverviewEmbed(config, session).toJSON().description ?? '';

      expect(description).toContain('SESSION_NOTE');
      expect(description).toContain('CONFIG_NOTE');
      // Session note (per-invocation context) renders ahead of the static one.
      expect(description.indexOf('SESSION_NOTE')).toBeLessThan(description.indexOf('CONFIG_NOTE'));
    });

    it('passes session.entityName to scopeNote', () => {
      const config: SettingsDashboardConfig = {
        ...createTestConfig(),
        scopeNote: name => `scope for ${name}`,
      };
      const session = { ...createTestSession(), entityName: 'Named Entity' };

      const embed = buildOverviewEmbed(config, session);
      const description = embed.toJSON().description ?? '';

      expect(description).toContain('scope for Named Entity');
    });

    describe('escapes masked-link markdown in entityName', () => {
      // entityName carries a user-chosen name (a character name has no
      // markdown restriction — see
      // packages/common-types/src/schemas/api/personality.ts). A masked-link
      // name must not render as a clickable link inside the bot's own
      // dashboard; the fix escapes once at the render site with the same
      // { maskedLink: true } form the reset-confirmation embed already uses.
      const maliciousName = '[click](https://evil.example)';
      const expectedEscaped = escapeMarkdown(maliciousName, { maskedLink: true });
      // Sanity: maskedLink escaping inserts a backslash before the opening
      // `[` rather than stripping text, so the escaped form still contains
      // the raw substring — the assertions below pin the ESCAPED shape
      // (backslash present), not the absence of the raw text.
      if (expectedEscaped === maliciousName) {
        throw new Error('escapeMarkdown({ maskedLink: true }) did not transform the fixture');
      }

      it('neutralizes a masked link in the default baseDescription', () => {
        const config = createTestConfig();
        const session = { ...createTestSession(), entityName: maliciousName };

        const description = buildOverviewEmbed(config, session).toJSON().description ?? '';

        expect(description).toContain(`**${expectedEscaped}**`);
      });

      it('neutralizes a masked link passed to scopeNote', () => {
        const config: SettingsDashboardConfig = {
          ...createTestConfig(),
          scopeNote: name => `scope for ${name}`,
        };
        const session = { ...createTestSession(), entityName: maliciousName };

        const description = buildOverviewEmbed(config, session).toJSON().description ?? '';

        expect(description).toContain(`scope for ${expectedEscaped}`);
      });

      it('a plain name still renders unchanged apart from normal escaping', () => {
        const config = createTestConfig();
        const session = { ...createTestSession(), entityName: 'Xeo (xeo)' };

        const description = buildOverviewEmbed(config, session).toJSON().description ?? '';

        expect(description).toContain('**Xeo (xeo)**');
      });
    });

    describe('real dashboard scope notes', () => {
      it("renders the global dashboard's approved scope line", () => {
        const session = createTestSession();
        const embed = buildOverviewEmbed(ADMIN_SETTINGS_CONFIG, session);
        const description = embed.toJSON().description ?? '';

        expect(description).toContain(
          "🌐 Applies to everyone, bot-wide. Character, channel, and each user's own settings override these."
        );
      });

      it("renders the character-settings dashboard's approved scope line", () => {
        const session = { ...createTestSession(), entityName: 'Xeo (xeo)' };
        const embed = buildOverviewEmbed(CHARACTER_SETTINGS_CONFIG, session);
        const description = embed.toJSON().description ?? '';

        expect(description).toContain(
          "🎭 Applies to everyone talking to **Xeo (xeo)**. Channel settings and each user's own settings override these."
        );
      });

      it("renders the channel dashboard's approved scope line", () => {
        const session = createTestSession();
        const embed = buildOverviewEmbed(CHANNEL_SETTINGS_CONFIG, session);
        const description = embed.toJSON().description ?? '';

        expect(description).toContain(
          "📍 Applies to members in this channel who haven't set their own value. Personal settings override these."
        );
      });

      it("renders the user-defaults dashboard's approved scope line", () => {
        const session = createTestSession();
        const embed = buildOverviewEmbed(USER_DEFAULTS_CONFIG, session);
        const description = embed.toJSON().description ?? '';

        expect(description).toContain(
          '👤 Applies only to your conversations, with every character. Your per-character overrides still win.'
        );
      });

      it("renders the character-overrides dashboard's approved scope line", () => {
        const session = { ...createTestSession(), entityName: 'Xeo (xeo)' };
        const embed = buildOverviewEmbed(CHARACTER_OVERRIDES_CONFIG, session);
        const description = embed.toJSON().description ?? '';

        expect(description).toContain(
          '👤 Applies only to your conversations with **Xeo (xeo)**. Nothing overrides these.'
        );
      });
    });

    it('should have fields for each setting', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);

      expect(fields).toHaveLength(3); // maxMessages, maxAge, maxImages
    });

    it('should show override status when local value set', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: 25,
          hasLocalOverride: true,
          effectiveValue: 25,
          source: 'channel',
          parentValue: 50,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      expect(maxMessagesField?.value).toContain(
        "From this channel's settings. The value set here isn't being used."
      );
    });

    it('should say who decided when inheriting', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      expect(maxMessagesField?.value).toContain("From the bot's setting for everyone.");
    });

    it('should say the admin chose it for admin-sourced values', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 75,
          source: 'admin',
          parentValue: 75,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      expect(maxMessagesField?.value).toContain("From the bot's setting for everyone.");
    });

    it('should say the character decided for personality-sourced values', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 60,
          source: 'personality',
          parentValue: 60,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      // The SOURCE enum stays 'personality' internally; the friendly label is
      // the user-facing terminology, which standardized on 'character'.
      expect(maxMessagesField?.value).toContain("From this character's settings.");
    });

    it('should say the channel decided for channel-sourced values', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 40,
          source: 'channel',
          parentValue: 40,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      expect(maxMessagesField?.value).toContain("From this channel's settings.");
    });

    it('should say your defaults decided for user-default-sourced values', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 30,
          source: 'user-default',
          parentValue: 30,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      expect(maxMessagesField?.value).toContain('From your own defaults.');
    });

    it('should say your choice for this character decided for user-personality-sourced values', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 25,
          source: 'user-personality',
          parentValue: 25,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      expect(maxMessagesField?.value).toContain('From your choice for this character.');
    });

    it('should say the built-in default decided for hardcoded-sourced values', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 50,
          source: 'hardcoded',
          parentValue: 50,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxMessagesField = fields.find(f => f.name?.includes('Recent messages to read'));

      expect(maxMessagesField?.value).toContain('Built-in default.');
    });

    it('should format duration values', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxAge: {
          localValue: 7200,
          hasLocalOverride: true,
          effectiveValue: 7200,
          source: 'admin',
          parentValue: 7200,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxAgeField = fields.find(f => f.name?.includes('Oldest message to read'));

      expect(maxAgeField?.value).toContain('2 hours'); // Duration.fromSeconds(7200).toHuman()
    });

    it('should show "Off (no limit)" for null duration', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxAge: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: null,
          source: 'admin',
          parentValue: null,
        },
      });

      const embed = buildOverviewEmbed(config, session);
      const fields = getEmbedFields(embed);
      const maxAgeField = fields.find(f => f.name?.includes('Oldest message to read'));

      expect(maxAgeField?.value).toContain('Off (no limit)');
    });
  });

  describe('buildSettingEmbed', () => {
    it('should create embed with setting title', () => {
      const config = createTestConfig();
      const session = createTestSession();
      const setting = EXTENDED_CONTEXT_SETTINGS[0]; // maxMessages

      const embed = buildSettingEmbed(config, session, setting);
      const json = embed.toJSON();

      expect(json.title).toBe('💬 Recent messages to read');
    });

    it('should include setting description', () => {
      const config = createTestConfig();
      const session = createTestSession();
      const setting = EXTENDED_CONTEXT_SETTINGS[0]; // maxMessages

      const embed = buildSettingEmbed(config, session, setting);
      const json = embed.toJSON();

      expect(json.description).toBe(setting.description);
    });

    it('should show current value field', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: 30,
          hasLocalOverride: true,
          effectiveValue: 30,
          source: 'channel',
          parentValue: 50,
        },
      });
      const setting = EXTENDED_CONTEXT_SETTINGS[0]; // maxMessages

      const embed = buildSettingEmbed(config, session, setting);
      const fields = getEmbedFields(embed);
      const currentValue = fields.find(f => f.name === 'Current Value');

      expect(currentValue?.value).toContain('30');
    });

    it('should show status field', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: 30,
          hasLocalOverride: true,
          effectiveValue: 30,
          source: 'channel',
          parentValue: 50,
        },
      });
      const setting = EXTENDED_CONTEXT_SETTINGS[0]; // maxMessages

      const embed = buildSettingEmbed(config, session, setting);
      const fields = getEmbedFields(embed);
      const status = fields.find(f => f.name === 'Who decided');

      expect(status?.value).toContain(
        "From this channel's settings. The value set here isn't being used."
      );
    });

    it('names the bot in the global title when the session knows it, else the config prefix', () => {
      const globalConfig = { ...createTestConfig(), titlePrefix: 'Global' };
      const fallbackTitle = buildOverviewEmbed(globalConfig, createTestSession()).toJSON().title;
      expect(fallbackTitle).toBe('Global Settings');
      const namedSession = { ...createTestSession(), botName: 'TestBot' };
      const namedTitle = buildOverviewEmbed(globalConfig, namedSession).toJSON().title;
      expect(namedTitle).toBe('TestBot settings');
    });

    it('escapes markdown in the bot name in a global title', () => {
      const globalConfig = { ...createTestConfig(), titlePrefix: 'Global' };
      const starSession = { ...createTestSession(), botName: 'Test*Bot' };
      expect(buildOverviewEmbed(globalConfig, starSession).toJSON().title).toBe(
        'Test\\*Bot settings'
      );
    });

    it('should show entity name in footer', () => {
      const config = createTestConfig();
      const session = createTestSession();
      const setting = EXTENDED_CONTEXT_SETTINGS[0]; // maxMessages

      const embed = buildSettingEmbed(config, session, setting);
      const json = embed.toJSON();

      expect(json.footer?.text).toContain('Test Entity');
    });

    it('should show help text when available', () => {
      const config = createTestConfig();
      const session = createTestSession();
      const setting = EXTENDED_CONTEXT_SETTINGS[0]; // maxMessages has helpText

      const embed = buildSettingEmbed(config, session, setting);
      const fields = getEmbedFields(embed);
      const helpField = fields.find(f => f.name === 'Help');

      expect(helpField).toBeDefined();
      expect(helpField?.value).toBeTruthy();
    });

    it('If you use the default renders the PARENT, not the effective value (owner-reported regression)', () => {
      // Owner repro (TASK-839): admin default Oldest message to read = 30 days, user sets
      // override "Off" -> the drill-down must show the admin's 30 days.
      // The field should show the admin's value, not the user's own effective OFF.
      const config = createTestConfig();
      const THIRTY_DAYS_SECONDS = 2592000;
      const session = createTestSession({
        maxAge: {
          localValue: null,
          hasLocalOverride: true,
          effectiveValue: null,
          source: 'user-default',
          parentValue: THIRTY_DAYS_SECONDS,
        },
      });
      const setting = EXTENDED_CONTEXT_SETTINGS[1]; // maxAge (DURATION)

      const embed = buildSettingEmbed(config, session, setting);
      const fields = getEmbedFields(embed);
      const parentValueField = fields.find(f => f.name === 'If you use the default');

      expect(parentValueField?.value).toBe('30 days');
      expect(parentValueField?.value).not.toBe('Off');
    });

    describe('NUMERIC setting with nullDisplay', () => {
      // crossChannelMaxMessages declares `nullDisplay: 'Same as "Recent
      // messages to read"'` — pins that a null effective/parent value renders that
      // text (never the literal string "null").
      const numericWithNullDisplay = MEMORY_SETTINGS.find(s => s.id === 'crossChannelMaxMessages');
      if (numericWithNullDisplay === undefined) {
        throw new Error('crossChannelMaxMessages setting not found in MEMORY_SETTINGS');
      }

      const numericConfig: SettingsDashboardConfig = {
        level: 'global',
        entityType: 'test-settings',
        titlePrefix: 'Test',
        color: DISCORD_COLORS.BLURPLE,
        settings: [numericWithNullDisplay],
        scopeNote: () => 'test scope',
      };

      it('Current Value renders the nullDisplay text when the effective value is null', () => {
        const session = createTestSession({
          crossChannelMaxMessages: {
            localValue: null,
            hasLocalOverride: false,
            effectiveValue: null,
            source: 'hardcoded',
            parentValue: null,
          },
        });

        const embed = buildSettingEmbed(numericConfig, session, numericWithNullDisplay);
        const fields = getEmbedFields(embed);
        const currentValue = fields.find(f => f.name === 'Current Value');

        expect(currentValue?.value).toContain('Same as "Recent messages to read"');
        expect(currentValue?.value).not.toContain('null');
      });

      it('If you use the default renders the nullDisplay text when the parent value is null', () => {
        const session = createTestSession({
          crossChannelMaxMessages: {
            localValue: 20,
            hasLocalOverride: true,
            effectiveValue: 20,
            source: 'channel',
            parentValue: null,
          },
        });

        const embed = buildSettingEmbed(numericConfig, session, numericWithNullDisplay);
        const fields = getEmbedFields(embed);
        const parentValueField = fields.find(f => f.name === 'If you use the default');

        expect(parentValueField?.value).toBe('Same as "Recent messages to read"');
      });

      it('renders the numeric value plainly when not null', () => {
        const session = createTestSession({
          crossChannelMaxMessages: {
            localValue: 20,
            hasLocalOverride: true,
            effectiveValue: 20,
            source: 'channel',
            parentValue: null,
          },
        });

        const embed = buildSettingEmbed(numericConfig, session, numericWithNullDisplay);
        const fields = getEmbedFields(embed);
        const currentValue = fields.find(f => f.name === 'Current Value');

        expect(currentValue?.value).toContain('20');
      });

      it('sameChannelVerbatimExchanges Current Value renders its own nullDisplay text when null', () => {
        const verbatimExchangesSetting = MEMORY_SETTINGS.find(
          s => s.id === 'sameChannelVerbatimExchanges'
        );
        if (verbatimExchangesSetting === undefined) {
          throw new Error('sameChannelVerbatimExchanges setting not found in MEMORY_SETTINGS');
        }

        const verbatimExchangesConfig: SettingsDashboardConfig = {
          level: 'global',
          entityType: 'test-settings',
          titlePrefix: 'Test',
          color: DISCORD_COLORS.BLURPLE,
          settings: [verbatimExchangesSetting],
          scopeNote: () => 'test scope',
        };
        const session = createTestSession({
          sameChannelVerbatimExchanges: {
            localValue: null,
            hasLocalOverride: false,
            effectiveValue: null,
            source: 'hardcoded',
            parentValue: null,
          },
        });

        const embed = buildSettingEmbed(verbatimExchangesConfig, session, verbatimExchangesSetting);
        const fields = getEmbedFields(embed);
        const currentValue = fields.find(f => f.name === 'Current Value');

        expect(currentValue?.value).toContain('10 (built-in default)');
        expect(currentValue?.value).not.toContain('null');
      });
    });
  });

  describe('buildSettingsSelectMenu', () => {
    it('should create menu with correct custom ID', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const row = buildSettingsSelectMenu(config, session);
      const menu = getSelectMenu(row);

      expect(menu?.custom_id).toBe('test-settings::select::test-entity');
    });

    it('should have options for each setting', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const row = buildSettingsSelectMenu(config, session);
      const menu = getSelectMenu(row);

      expect(menu?.options).toHaveLength(3);
    });

    it('should include setting labels and values', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const row = buildSettingsSelectMenu(config, session);
      const menu = getSelectMenu(row);
      const maxMessagesOption = menu?.options?.find(
        (o: { value?: string }) => o.value === 'maxMessages'
      );

      expect(maxMessagesOption?.label).toBe('Recent messages to read');
    });

    it('should include current value in description', () => {
      const config = createTestConfig();
      const session = createTestSession({
        maxMessages: {
          localValue: 30,
          hasLocalOverride: true,
          effectiveValue: 30,
          source: 'channel',
          parentValue: 50,
        },
      });

      const row = buildSettingsSelectMenu(config, session);
      const menu = getSelectMenu(row);
      const maxMessagesOption = menu?.options?.find(
        (o: { value?: string }) => o.value === 'maxMessages'
      );

      expect(maxMessagesOption?.description).toContain('30');
    });

    it("truncates an overflowing LIST value so the option description stays within Discord's 100-char cap", () => {
      const listSetting: SettingDefinition = {
        id: 'archiveSplitRenderPersonalities',
        label: 'Split-Render Personalities',
        emoji: '🧩',
        description: 'Personality slugs that render verbatim.',
        type: SettingType.LIST,
        plainDisplay: true,
      };
      const config: SettingsDashboardConfig = {
        ...createTestConfig(),
        settings: [...EXTENDED_CONTEXT_SETTINGS, listSetting],
      };
      // Two max-length (50-char) slugs: "Current: " + slug + ", " + slug = 111 chars, over the cap.
      const slugA = 'a'.repeat(50);
      const slugB = 'b'.repeat(50);
      const session: SettingsDashboardSession = {
        ...createTestSession(),
        data: {
          ...createTestSession().data,
          archiveSplitRenderPersonalities: {
            localValue: [slugA, slugB],
            hasLocalOverride: true,
            effectiveValue: [slugA, slugB],
            source: 'admin',
            parentValue: [slugA, slugB],
          },
        },
      };

      const row = buildSettingsSelectMenu(config, session);
      const menu = getSelectMenu(row);
      const listOption = menu?.options?.find(
        (o: { value?: string }) => o.value === 'archiveSplitRenderPersonalities'
      );

      expect(listOption?.description?.length).toBeLessThanOrEqual(100);
      expect(listOption?.description).toMatch(/^Current: /);
    });
  });

  describe('buildOverviewMessage', () => {
    it('should return embed and components', () => {
      const config = createTestConfig();
      const session = createTestSession();

      const message = buildOverviewMessage(config, session);

      expect(message.embeds).toHaveLength(1);
      expect(message.components).toHaveLength(1); // select menu only (no Close — D18)
    });

    it('renders the Reset page row only when the current page is resettable', () => {
      const pagedConfig: SettingsDashboardConfig = {
        ...createTestConfig(),
        pages: [
          { id: 'p0', label: 'Page One', settingIds: EXTENDED_CONTEXT_SETTINGS.map(s => s.id) },
        ],
      };
      const session = createTestSession();

      const message = buildOverviewMessage(pagedConfig, session);

      expect(message.components).toHaveLength(3); // select + pagination + reset page
      const resetRow = message.components[2].toJSON() as {
        components: Array<{ custom_id: string; label: string; style: number }>;
      };
      expect(resetRow.components).toHaveLength(1);
      expect(resetRow.components[0].custom_id).toBe(
        `test-settings::reset::${session.entityId}::page:p0`
      );
      expect(resetRow.components[0].label).toBe('Reset page');
      // ButtonStyle.Danger = 4 — destructive styling carries the weight.
      expect(resetRow.components[0].style).toBe(4);
    });

    it('omits the Reset page row on a flat config and on a page holding a plain setting', () => {
      const session = createTestSession();
      const flat = buildOverviewMessage(createTestConfig(), session);
      // No `pages` at all: select-menu-only shape, no pagination or reset row.
      expect(flat.components).toHaveLength(1);

      const plainPageConfig: SettingsDashboardConfig = {
        ...createTestConfig(),
        settings: [
          ...EXTENDED_CONTEXT_SETTINGS,
          {
            id: 'sysFlag',
            label: 'Sys Flag',
            emoji: '🎛️',
            description: 'A system flag.',
            type: SettingType.BOOLEAN,
            plainDisplay: true,
          },
        ],
        pages: [
          {
            id: 'p0',
            label: 'Page One',
            settingIds: [...EXTENDED_CONTEXT_SETTINGS.map(s => s.id), 'sysFlag'],
          },
        ],
      };
      const withPlain = buildOverviewMessage(plainPageConfig, session);
      expect(withPlain.components).toHaveLength(2); // select + pagination, no reset row
    });
  });

  describe('buildSettingMessage', () => {
    it('should return embed and components for numeric setting', () => {
      const config = createTestConfig();
      const session = createTestSession();
      const setting = EXTENDED_CONTEXT_SETTINGS[0]; // maxMessages (NUMERIC)

      const message = buildSettingMessage(config, session, setting);

      expect(message.embeds).toHaveLength(1);
      expect(message.components).toHaveLength(2); // edit buttons + back button
    });

    it('should return embed and components for duration setting', () => {
      const config = createTestConfig();
      const session = createTestSession();
      const setting = EXTENDED_CONTEXT_SETTINGS[1]; // maxAge (DURATION)

      const message = buildSettingMessage(config, session, setting);

      expect(message.embeds).toHaveLength(1);
      expect(message.components).toHaveLength(2); // edit buttons + back button
    });

    it('should return embed and components for enum setting', () => {
      const config = createTestConfig();
      const session = createTestSession();
      const enumSetting: SettingDefinition = {
        id: 'voiceResponseMode',
        label: 'Voice Response Mode',
        emoji: '🔊',
        description: 'Controls voice responses.',
        type: SettingType.ENUM,
        choices: [
          { value: 'always', label: 'Always', emoji: '🔊' },
          { value: 'voice-only', label: 'Voice Only', emoji: '🎙️' },
          { value: 'never', label: 'Never', emoji: '🔇' },
        ],
      };

      const message = buildSettingMessage(config, session, enumSetting);

      expect(message.embeds).toHaveLength(1);
      expect(message.components).toHaveLength(2); // enum buttons + back button
    });
  });

  describe('getSettingById (config-scoped)', () => {
    // Config-scoping is a behavior fix: the old global lookup let a forged
    // customId address settings a dashboard deliberately excludes.
    const fullConfig: SettingsDashboardConfig = { ...createTestConfig(), settings: ALL_SETTINGS };

    it('should return setting definition by ID', () => {
      const setting = getSettingById(fullConfig, 'maxMessages');

      expect(setting).toBeDefined();
      expect(setting?.id).toBe('maxMessages');
      expect(setting?.type).toBe(SettingType.NUMERIC);
    });

    it('should return undefined for unknown ID', () => {
      const setting = getSettingById(fullConfig, 'nonexistent');

      expect(setting).toBeUndefined();
    });

    it('excludes settings outside the config (the forged-customId hole)', () => {
      // A config carrying only extended-context settings must NOT resolve a
      // voice setting, even though it exists globally.
      const narrowConfig = createTestConfig();
      expect(getSettingById(narrowConfig, 'voiceTranscriptionEnabled')).toBeUndefined();
      expect(getSettingById(fullConfig, 'voiceTranscriptionEnabled')).toBeDefined();
    });

    it('should find all extended context settings', () => {
      expect(getSettingById(fullConfig, 'maxMessages')).toBeDefined();
      expect(getSettingById(fullConfig, 'maxAge')).toBeDefined();
      expect(getSettingById(fullConfig, 'maxImages')).toBeDefined();
    });

    it('should find all memory settings', () => {
      expect(getSettingById(fullConfig, 'crossChannelHistoryEnabled')).toBeDefined();
      expect(getSettingById(fullConfig, 'shareLtmAcrossPersonalities')).toBeDefined();

      const crossChannel = getSettingById(fullConfig, 'crossChannelHistoryEnabled');
      expect(crossChannel?.type).toBe(SettingType.TRI_STATE);

      const shareLtm = getSettingById(fullConfig, 'shareLtmAcrossPersonalities');
      expect(shareLtm?.type).toBe(SettingType.TRI_STATE);
    });

    it('should find display settings', () => {
      expect(getSettingById(fullConfig, 'footerStyle')).toBeDefined();

      const footerStyle = getSettingById(fullConfig, 'footerStyle');
      expect(footerStyle?.type).toBe(SettingType.ENUM);
    });

    it('should find voice settings', () => {
      expect(getSettingById(fullConfig, 'voiceTranscriptionEnabled')).toBeDefined();
      expect(getSettingById(fullConfig, 'voiceResponseMode')).toBeDefined();

      const transcription = getSettingById(fullConfig, 'voiceTranscriptionEnabled');
      expect(transcription?.type).toBe(SettingType.TRI_STATE);

      const responseMode = getSettingById(fullConfig, 'voiceResponseMode');
      expect(responseMode?.type).toBe(SettingType.ENUM);
      expect(responseMode?.choices).toHaveLength(3);
    });
  });

  describe('paged configs (topic pages with a home page)', () => {
    const PAGED_SETTINGS: SettingDefinition[] = [
      ...EXTENDED_CONTEXT_SETTINGS,
      {
        id: 'sysFlag',
        label: 'Sys Flag',
        emoji: '🎛️',
        description: 'A system flag.',
        type: SettingType.BOOLEAN,
        plainDisplay: true,
      },
      {
        id: 'sysModel',
        label: 'Sys Model',
        emoji: '🤖',
        description: 'A system model field.',
        type: SettingType.TEXT,
        plainDisplay: true,
      },
    ];
    const pagedConfig = (): SettingsDashboardConfig => ({
      ...createTestConfig(),
      settings: PAGED_SETTINGS,
      pages: [
        {
          id: 'context',
          label: 'Context',
          settingIds: EXTENDED_CONTEXT_SETTINGS.map(s => s.id),
        },
        { id: 'system', label: 'System · Flags', settingIds: ['sysFlag', 'sysModel'] },
      ],
    });
    const pagedSession = (page: number): SettingsDashboardSession => ({
      ...createTestSession(),
      page,
      data: {
        ...createTestSession().data,
        sysFlag: {
          localValue: true,
          hasLocalOverride: true,
          effectiveValue: true,
          source: 'admin',
          parentValue: true,
        },
        sysModel: {
          localValue: 'openrouter/auto',
          hasLocalOverride: true,
          effectiveValue: 'openrouter/auto',
          source: 'admin',
          parentValue: 'openrouter/auto',
        },
      },
    });

    it('escapes markdown in the bot name in a page title', () => {
      const pagedStar = { ...pagedSession(0), botName: 'Test*Bot' };
      expect(buildOverviewEmbed(pagedConfig(), pagedStar).toJSON().title).toBe(
        'Context · Test\\*Bot settings'
      );
    });

    it('overview renders only the current topic page fields, titled by topic with the shared footer', () => {
      const embed = buildOverviewEmbed(pagedConfig(), pagedSession(0)).toJSON();
      expect(embed.title).toBe('Context · Test Settings');
      expect(embed.fields).toHaveLength(EXTENDED_CONTEXT_SETTINGS.length);
      expect(embed.footer?.text).toContain('Use the menu below to edit settings');

      const page2 = buildOverviewEmbed(pagedConfig(), pagedSession(1)).toJSON();
      expect(page2.title).toBe('System · Flags · Test Settings');
      expect(page2.fields).toHaveLength(2);
    });

    it('clamps an out-of-range session page (shrunk page list) to the last topic page', () => {
      const embed = buildOverviewEmbed(pagedConfig(), pagedSession(99)).toJSON();
      expect(embed.title).toBe('System · Flags · Test Settings');
    });

    it('home row: one Back button to the home page, Secondary, with its emoji set apart from the label', () => {
      const row = buildHomeRow(pagedConfig(), pagedSession(0)).toJSON();
      const buttons = row.components as APIButtonComponentWithCustomId[];
      expect(buttons.map(b => b.label)).toEqual(['Back']);
      expect(buttons[0].custom_id).toBe('test-settings::index::test-entity');
      expect(buttons[0].emoji?.name).toBe('◀️');
      expect(buttons[0].style).toBe(ButtonStyle.Secondary);
    });

    it('the home row appears on the second topic page too (no Prev or Next to disable)', () => {
      const row = buildHomeRow(pagedConfig(), pagedSession(1)).toJSON();
      expect((row.components as APIButtonComponentWithCustomId[]).map(b => b.label)).toEqual([
        'Back',
      ]);
    });

    it('overview renders the Back row on paged configs and NO second row on flat (D18)', () => {
      const paged = buildOverviewMessage(pagedConfig(), pagedSession(0));
      const secondRow = paged.components[1].toJSON();
      const labels = (secondRow.components as APIButtonComponentWithCustomId[]).map(b => b.label);
      expect(labels).toEqual(['Back']);
      expect(labels).not.toContain('Close');

      // Flat config: select menu only — native dismiss replaces Close.
      const flat = buildOverviewMessage(createTestConfig(), createTestSession());
      expect(flat.components).toHaveLength(1);
    });

    it('select menu scopes to the current page', () => {
      const row = buildSettingsSelectMenu(pagedConfig(), pagedSession(1)).toJSON();
      const select = row.components[0] as APIStringSelectComponent;
      expect(select.options.map(o => o.value)).toEqual(['sysFlag', 'sysModel']);
    });

    it("select menu throws past Discord's 25-option cap", () => {
      const manySettings: SettingDefinition[] = Array.from({ length: 26 }, (_, i) => ({
        id: `s${i}`,
        label: `S${i}`,
        emoji: '⚙️',
        description: 'x',
        type: SettingType.NUMERIC,
      }));
      const config: SettingsDashboardConfig = { ...createTestConfig(), settings: manySettings };
      const session: SettingsDashboardSession = {
        ...createTestSession(),
        data: Object.fromEntries(
          manySettings.map(s => [
            s.id,
            {
              localValue: null,
              hasLocalOverride: false,
              effectiveValue: 1,
              source: 'hardcoded',
              parentValue: 1,
            },
          ])
        ),
      };
      expect(() => buildSettingsSelectMenu(config, session)).toThrow(/25-option limit/);
    });
  });

  describe('plain display mode (non-cascading settings)', () => {
    const plainSetting: SettingDefinition = {
      id: 'sysThreshold',
      label: 'Sys Threshold',
      emoji: '📦',
      description: 'A system integer.',
      type: SettingType.NUMERIC,
      min: 1,
      max: 50,
      plainDisplay: true,
    };
    const booleanSetting: SettingDefinition = {
      id: 'sysFlag',
      label: 'Sys Flag',
      emoji: '🎛️',
      description: 'A system flag.',
      type: SettingType.BOOLEAN,
      plainDisplay: true,
    };
    const enumSetting: SettingDefinition = {
      id: 'sysProvider',
      label: 'Sys Provider',
      emoji: '🔀',
      description: 'A system enum.',
      type: SettingType.ENUM,
      plainDisplay: true,
      choices: [
        { value: 'openrouter', label: 'OpenRouter', emoji: '🔧' },
        { value: 'zai-coding', label: 'z.ai Coding', emoji: '🔧' },
      ],
    };
    const plainData = (): SettingsData => ({
      ...createTestSession().data,
      sysThreshold: {
        localValue: 6,
        hasLocalOverride: true,
        effectiveValue: 6,
        source: 'admin',
        parentValue: 6,
      },
      sysFlag: {
        localValue: true,
        hasLocalOverride: true,
        effectiveValue: true,
        source: 'admin',
        parentValue: true,
      },
      sysProvider: {
        localValue: 'openrouter',
        hasLocalOverride: true,
        effectiveValue: 'openrouter',
        source: 'admin',
        parentValue: 'openrouter',
      },
    });
    const config = (): SettingsDashboardConfig => ({
      ...createTestConfig(),
      settings: [...EXTENDED_CONTEXT_SETTINGS, plainSetting, booleanSetting, enumSetting],
    });
    const session = (): SettingsDashboardSession => ({
      ...createTestSession(),
      data: plainData(),
    });

    it('drill-down omits Who decided AND If you use the default (the adapter shape would render nonsense)', () => {
      const embed = buildSettingEmbed(config(), session(), plainSetting).toJSON();
      const names = (embed.fields ?? []).map(f => f.name);
      expect(names).toContain('Current Value');
      expect(names).not.toContain('Who decided');
      expect(names).not.toContain('If you use the default');
    });

    it('cascade settings on the SAME mixed config keep full status display', () => {
      const cascadeSetting = EXTENDED_CONTEXT_SETTINGS[0];
      const embed = buildSettingEmbed(config(), session(), cascadeSetting).toJSON();
      const names = (embed.fields ?? []).map(f => f.name);
      expect(names).toContain('Who decided');
    });

    it('edit buttons omit Reset-to-Auto for plain settings', () => {
      const row = buildEditButtons(config(), session(), plainSetting).toJSON();
      const labels = (row.components as APIButtonComponentWithCustomId[]).map(b => b.label);
      expect(labels).toEqual(['Edit Value']);
    });

    it('enum buttons omit the Auto button for plain settings', () => {
      const row = buildEnumButtons(config(), session(), enumSetting).toJSON();
      const labels = (row.components as APIButtonComponentWithCustomId[]).map(b => b.label);
      expect(labels).toEqual(['OpenRouter', 'z.ai Coding']);
    });

    it('BOOLEAN renders two-state buttons (no Auto) with the active state highlighted', () => {
      const row = buildBooleanButtons(config(), session(), booleanSetting).toJSON();
      const buttons = row.components as APIButtonComponentWithCustomId[];
      expect(buttons.map(b => b.label)).toEqual(['Enable', 'Disable']);
      expect(buttons[0].style).toBe(ButtonStyle.Success); // effective true
    });

    it('buildSettingMessage routes BOOLEAN to the two-state buttons (no modal fallthrough)', () => {
      const message = buildSettingMessage(config(), session(), booleanSetting);
      const controlRow = message.components[0].toJSON();
      const labels = (controlRow.components as APIButtonComponentWithCustomId[]).map(b => b.label);
      expect(labels).toEqual(['Enable', 'Disable']);
    });

    it('a missing value (stale pre-deploy session) renders a placeholder, not a crash', () => {
      const staleSession: SettingsDashboardSession = {
        ...createTestSession(),
        data: createTestSession().data, // lacks the sys* keys entirely
      };
      const embed = buildSettingEmbed(config(), staleSession, plainSetting).toJSON();
      const current = (embed.fields ?? []).find(f => f.name === 'Current Value');
      expect(current?.value).toContain('—');
    });
  });

  describe('LIST setting display (empty and populated slug lists)', () => {
    const listSetting: SettingDefinition = {
      id: 'archiveSplitRenderPersonalities',
      label: 'Split-Render Personalities',
      emoji: '🧩',
      description: 'Personality slugs that render verbatim.',
      type: SettingType.LIST,
      plainDisplay: true,
    };
    const listConfig = (): SettingsDashboardConfig => ({
      ...createTestConfig(),
      settings: [...EXTENDED_CONTEXT_SETTINGS, listSetting],
    });
    const listSession = (value: string[]): SettingsDashboardSession => ({
      ...createTestSession(),
      data: {
        ...createTestSession().data,
        archiveSplitRenderPersonalities: {
          localValue: value,
          hasLocalOverride: true,
          effectiveValue: value,
          source: 'admin',
          parentValue: value,
        },
      },
    });

    it('renders (none) for an empty list on the overview embed', () => {
      const embed = buildOverviewEmbed(listConfig(), listSession([])).toJSON();
      const field = (embed.fields ?? []).find(f => f.name.includes('Split-Render'));
      expect(field?.value).toContain('(none)');
    });

    it('renders joined slugs for a populated list', () => {
      const embed = buildOverviewEmbed(
        listConfig(),
        listSession(['slug-one', 'slug-two'])
      ).toJSON();
      const field = (embed.fields ?? []).find(f => f.name.includes('Split-Render'));
      expect(field?.value).toContain('slug-one, slug-two');
    });

    it('never wraps an empty display in a bare bold marker', () => {
      const embed = buildOverviewEmbed(listConfig(), listSession([])).toJSON();
      const field = (embed.fields ?? []).find(f => f.name.includes('Split-Render'));
      expect(field?.value).not.toBe('**');
      expect(field?.value).not.toContain('****');
    });

    it('renders a non-array (stale-session) value via String() instead of crashing or showing (none)', () => {
      // A stale session written before this setting existed as a LIST could
      // hold anything in effectiveValue — the fallback must degrade
      // gracefully rather than assume an array.
      const staleSession = listSession(['placeholder']);
      staleSession.data.archiveSplitRenderPersonalities.effectiveValue =
        'legacy-string-value' as unknown as string[];

      const embed = buildOverviewEmbed(listConfig(), staleSession).toJSON();
      const field = (embed.fields ?? []).find(f => f.name.includes('Split-Render'));

      expect(field?.value).toContain('legacy-string-value');
      expect(field?.value).not.toContain('(none)');
    });
  });

  describe('settings copy invariants', () => {
    it('keeps the privacy note on cross-channel history — informed-consent copy a sweep must not drop', () => {
      const setting = ALL_SETTINGS.find(s => s.id === 'crossChannelHistoryEnabled');
      // Owner-mandated informed consent: the setting's risk (venue leakage —
      // a character referencing private-channel talk somewhere more public)
      // must stay named at the decision point.
      expect(setting?.helpText).toContain('Privacy note');
      expect(setting?.helpText).toContain('more public');
    });
  });

  describe('a plain enum that says why, and says when it could not load', () => {
    const setting: SettingDefinition = {
      id: 'mood',
      label: 'Mood',
      emoji: '🎭',
      description: 'A mood.',
      type: SettingType.ENUM,
      plainDisplay: true,
      missingDisplay: 'Could not load.',
      choices: [{ value: 'calm', label: 'Calm', emoji: '🙂' }],
    };
    const config = (): SettingsDashboardConfig => ({
      ...createTestConfig(),
      settings: [setting],
      pages: [
        {
          id: 'moods',
          label: 'Moods',
          emoji: '🎭',
          note: 'A note for this page.',
          settingIds: ['mood'],
        },
      ],
    });
    const loaded = (): SettingsDashboardSession =>
      createTestSession({
        mood: {
          localValue: 'calm',
          hasLocalOverride: false,
          effectiveValue: 'calm',
          source: 'admin',
          parentValue: 'calm',
          decidedText: 'Chosen by the list.',
        },
      });

    it('shows the decided line, the choice buttons and the page note', () => {
      const message = buildSettingMessage(config(), loaded(), setting);
      expect(message.embeds[0].toJSON().fields).toContainEqual(
        expect.objectContaining({ name: 'Who decided', value: 'Chosen by the list.' })
      );
      expect(message.components).toHaveLength(2);
      expect(buildOverviewEmbed(config(), loaded()).toJSON().description).toContain(
        'A note for this page.'
      );
    });

    it('replaces the config scope text with the note, on the noted page only', () => {
      const base = config();
      const withSentinels: SettingsDashboardConfig = {
        ...base,
        scopeNote: () => 'SCOPE-SENTINEL',
        descriptionNote: 'CONFIG-NOTE-SENTINEL',
        pages: [
          ...(base.pages ?? []),
          { id: 'plain', label: 'Plain', emoji: '📄', settingIds: ['mood'] },
        ],
      };
      const describeAt = (page: number): string =>
        buildOverviewEmbed(withSentinels, {
          ...loaded(),
          descriptionNote: 'SESSION-SENTINEL',
          page,
        }).toJSON().description ?? '';

      const noted = describeAt(0);
      expect(noted).not.toContain('SCOPE-SENTINEL');
      expect(noted).not.toContain('CONFIG-NOTE-SENTINEL');
      expect(noted).toContain('SESSION-SENTINEL');
      expect(noted).toContain('Select a setting below');

      const plain = describeAt(1);
      expect(plain).toContain('SCOPE-SENTINEL');
      expect(plain).toContain('CONFIG-NOTE-SENTINEL');
      expect(plain).toContain('SESSION-SENTINEL');
    });

    it('shows the could-not-load text and drops the choice buttons', () => {
      const session = createTestSession();
      const message = buildSettingMessage(config(), session, setting);
      expect(message.embeds[0].toJSON().fields).toContainEqual(
        expect.objectContaining({ name: 'Current Value', value: '**Could not load.**' })
      );
      expect(message.components).toHaveLength(1);
    });
  });
});
