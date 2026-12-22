/**
 * Tests for SettingsDashboardHandler
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { escapeMarkdown } from 'discord.js';
import {
  createSettingsDashboard,
  handleSettingsSelectMenu,
  handleSettingsButton,
} from './SettingsDashboardHandler.js';
import { handleSettingsModal } from './settingsModalSubmit.js';
import {
  type SettingsDashboardConfig,
  type SettingsData,
  type SettingDefinition,
  SettingType,
  isSettingsInteraction,
  parseSettingsCustomId,
} from './types.js';
import { EXTENDED_CONTEXT_SETTINGS, VOICE_SETTINGS } from './settingsConfig.js';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';

// Mock the session manager
const mockSessionManager = {
  set: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
};

vi.mock('../SessionManager.js', () => ({
  getSessionManager: vi.fn(() => mockSessionManager),
  DashboardSessionManager: {
    getInstance: vi.fn(() => mockSessionManager),
  },
}));

// Test fixtures
const createTestConfig = (): SettingsDashboardConfig => ({
  level: 'global',
  entityType: 'test-settings',
  titlePrefix: 'Test',
  color: DISCORD_COLORS.BLURPLE,
  settings: [...EXTENDED_CONTEXT_SETTINGS, ...VOICE_SETTINGS],
  scopeNote: () => 'test scope',
});

const createTestData = (): SettingsData => ({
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
});

const createMockInteraction = (overrides = {}) => ({
  user: { id: 'user-123' },
  deferReply: vi.fn(),
  editReply: vi.fn().mockResolvedValue({ id: 'message-123' }),
  replied: false,
  client: { user: { username: 'TestBot' } },
  ...overrides,
});

describe('SettingsDashboardHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('isSettingsInteraction', () => {
    it('should return true for matching entity type', () => {
      const customId = 'test-settings::select::entity-1';
      expect(isSettingsInteraction(customId, 'test-settings')).toBe(true);
    });

    it('should return false for non-matching entity type', () => {
      const customId = 'other-settings::select::entity-1';
      expect(isSettingsInteraction(customId, 'test-settings')).toBe(false);
    });

    it('should return false for empty custom ID', () => {
      expect(isSettingsInteraction('', 'test-settings')).toBe(false);
    });

    it('should match personality-settings entity type', () => {
      const customId = 'personality-settings::set::aurora::enabled:true';
      expect(isSettingsInteraction(customId, 'personality-settings')).toBe(true);
    });

    it('should match channel-settings entity type', () => {
      const customId = 'channel-settings::back::chan-123';
      expect(isSettingsInteraction(customId, 'channel-settings')).toBe(true);
    });

    it('should match global entity type', () => {
      const customId = 'global::modal::admin::maxMessages';
      expect(isSettingsInteraction(customId, 'global')).toBe(true);
    });
  });

  describe('parseSettingsCustomId', () => {
    it('should parse select action', () => {
      const result = parseSettingsCustomId('test-settings::select::entity-1');

      expect(result).toEqual({
        entityType: 'test-settings',
        action: 'select',
        entityId: 'entity-1',
        extra: undefined,
      });
    });

    it('should parse set action with value', () => {
      const result = parseSettingsCustomId('test-settings::set::entity-1::enabled:true');

      expect(result).toEqual({
        entityType: 'test-settings',
        action: 'set',
        entityId: 'entity-1',
        extra: 'enabled:true',
      });
    });

    it('should parse back action', () => {
      const result = parseSettingsCustomId('test-settings::back::entity-1');

      expect(result).toEqual({
        entityType: 'test-settings',
        action: 'back',
        entityId: 'entity-1',
        extra: undefined,
      });
    });

    it('should parse close action', () => {
      const result = parseSettingsCustomId('test-settings::close::entity-1');

      expect(result).toEqual({
        entityType: 'test-settings',
        action: 'close',
        entityId: 'entity-1',
        extra: undefined,
      });
    });

    it('should parse edit action', () => {
      const result = parseSettingsCustomId('test-settings::edit::entity-1::maxMessages');

      expect(result).toEqual({
        entityType: 'test-settings',
        action: 'edit',
        entityId: 'entity-1',
        extra: 'maxMessages',
      });
    });

    it('should parse modal action', () => {
      const result = parseSettingsCustomId('test-settings::modal::entity-1::maxAge');

      expect(result).toEqual({
        entityType: 'test-settings',
        action: 'modal',
        entityId: 'entity-1',
        extra: 'maxAge',
      });
    });

    it('should return null for invalid format', () => {
      expect(parseSettingsCustomId('invalid')).toBeNull();
      expect(parseSettingsCustomId('only::two')).toBeNull();
      expect(parseSettingsCustomId('')).toBeNull();
    });

    it('should handle entity IDs with special characters', () => {
      const result = parseSettingsCustomId('test-settings::select::channel-123456789');

      expect(result?.entityId).toBe('channel-123456789');
    });
  });

  describe('createSettingsDashboard', () => {
    it('should defer reply and edit with dashboard', async () => {
      const config = createTestConfig();
      const data = createTestData();
      const interaction = createMockInteraction();

      await createSettingsDashboard(interaction as never, {
        config,
        data,
        entityId: 'entity-1',
        entityName: 'Test Entity',
        userId: 'user-123',
      });

      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });

    it('should include embed with correct title', async () => {
      const config = createTestConfig();
      const data = createTestData();
      const interaction = createMockInteraction();

      await createSettingsDashboard(interaction as never, {
        config,
        data,
        entityId: 'entity-1',
        entityName: 'Test Entity',
        userId: 'user-123',
      });

      const editReplyCall = interaction.editReply.mock.calls[0][0];
      const embedJson = editReplyCall.embeds[0].toJSON();

      expect(embedJson.title).toBe('TestBot settings');
    });

    it('should include the select menu only (no Close — D18)', async () => {
      const config = createTestConfig();
      const data = createTestData();
      const interaction = createMockInteraction();

      await createSettingsDashboard(interaction as never, {
        config,
        data,
        entityId: 'entity-1',
        entityName: 'Test Entity',
        userId: 'user-123',
      });

      const editReplyCall = interaction.editReply.mock.calls[0][0];
      expect(editReplyCall.components).toHaveLength(1);
    });
  });

  describe('setting value parsing', () => {
    describe('tri-state parsing', () => {
      it('should parse "true" as true', () => {
        // Test via custom ID parsing
        const customId = 'test-settings::set::entity::enabled:true';
        const parsed = parseSettingsCustomId(customId);

        expect(parsed?.extra).toBe('enabled:true');
        const [, value] = parsed!.extra!.split(':');
        expect(value).toBe('true');
      });

      it('should parse "false" as false', () => {
        const customId = 'test-settings::set::entity::enabled:false';
        const parsed = parseSettingsCustomId(customId);

        expect(parsed?.extra).toBe('enabled:false');
        const [, value] = parsed!.extra!.split(':');
        expect(value).toBe('false');
      });

      it('should parse "auto" as null', () => {
        const customId = 'test-settings::set::entity::enabled:auto';
        const parsed = parseSettingsCustomId(customId);

        expect(parsed?.extra).toBe('enabled:auto');
        const [, value] = parsed!.extra!.split(':');
        expect(value).toBe('auto');
      });
    });

    describe('numeric value extraction', () => {
      it('should extract setting ID from auto reset', () => {
        const customId = 'test-settings::set::entity::maxMessages:auto';
        const parsed = parseSettingsCustomId(customId);

        expect(parsed?.extra).toBe('maxMessages:auto');
        const [settingId] = parsed!.extra!.split(':');
        expect(settingId).toBe('maxMessages');
      });
    });
  });

  describe('edge cases', () => {
    it('should handle empty entity name', async () => {
      const config = createTestConfig();
      const data = createTestData();
      const interaction = createMockInteraction();

      await createSettingsDashboard(interaction as never, {
        config,
        data,
        entityId: 'entity-1',
        entityName: '',
        userId: 'user-123',
      });

      expect(interaction.editReply).toHaveBeenCalled();
    });

    it('should handle null values in settings data', async () => {
      const config = createTestConfig();
      const data: SettingsData = {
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
          effectiveValue: null,
          source: 'admin',
          parentValue: null,
        },
        maxImages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 0,
          source: 'admin',
          parentValue: 0,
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
      };
      const interaction = createMockInteraction();

      await createSettingsDashboard(interaction as never, {
        config,
        data,
        entityId: 'entity-1',
        entityName: 'Test',
        userId: 'user-123',
      });

      expect(interaction.editReply).toHaveBeenCalled();
    });

    it('should handle override values', async () => {
      const config = createTestConfig();
      const data: SettingsData = {
        maxMessages: {
          localValue: 25,
          hasLocalOverride: true,
          effectiveValue: 25,
          source: 'channel',
          parentValue: 50,
        },
        maxAge: {
          localValue: 3600,
          hasLocalOverride: true,
          effectiveValue: 3600,
          source: 'channel',
          parentValue: 7200,
        },
        maxImages: {
          localValue: 5,
          hasLocalOverride: true,
          effectiveValue: 5,
          source: 'channel',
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
      };
      const interaction = createMockInteraction();

      await createSettingsDashboard(interaction as never, {
        config,
        data,
        entityId: 'entity-1',
        entityName: 'Test',
        userId: 'user-123',
      });

      expect(interaction.editReply).toHaveBeenCalled();
    });
  });

  describe('setting types', () => {
    it('should recognize NUMERIC settings', () => {
      const maxMessages = EXTENDED_CONTEXT_SETTINGS.find(s => s.id === 'maxMessages');
      const maxImages = EXTENDED_CONTEXT_SETTINGS.find(s => s.id === 'maxImages');

      expect(maxMessages?.type).toBe(SettingType.NUMERIC);
      expect(maxImages?.type).toBe(SettingType.NUMERIC);
    });

    it('should recognize DURATION settings', () => {
      const setting = EXTENDED_CONTEXT_SETTINGS.find(s => s.id === 'maxAge');
      expect(setting?.type).toBe(SettingType.DURATION);
    });

    it('should have min/max for NUMERIC settings', () => {
      const maxMessages = EXTENDED_CONTEXT_SETTINGS.find(s => s.id === 'maxMessages');
      const maxImages = EXTENDED_CONTEXT_SETTINGS.find(s => s.id === 'maxImages');

      expect(maxMessages?.min).toBe(1);
      expect(maxMessages?.max).toBe(100);
      expect(maxImages?.min).toBe(0);
      expect(maxImages?.max).toBe(20);
    });
  });

  describe('handleSettingsButton — reset action', () => {
    // A paged config with Reset all opted in — the scope (a resettable page,
    // or 'all') rides the customId extra, resolved fresh on every click.
    const resetPagesConfig = (): SettingsDashboardConfig => ({
      level: 'global',
      entityType: 'test-settings',
      titlePrefix: 'Test',
      color: DISCORD_COLORS.BLURPLE,
      settings: [...EXTENDED_CONTEXT_SETTINGS, ...VOICE_SETTINGS],
      pages: [
        { id: 'context', label: 'Context', settingIds: EXTENDED_CONTEXT_SETTINGS.map(s => s.id) },
        { id: 'voice', label: 'Voice', settingIds: VOICE_SETTINGS.map(s => s.id) },
      ],
      resetAll: true,
      scopeNote: () => 'test scope',
    });

    const createButtonInteraction = (customId: string, userId = 'user-123') => ({
      customId,
      user: { id: userId },
      reply: vi.fn(),
      update: vi.fn(),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue({ id: 'message-123' }),
      followUp: vi.fn().mockResolvedValue(undefined),
    });

    // Mixes local and inherited settings on the Context page: maxMessages and
    // maxAge are locally set; maxImages (and both Voice-page settings) inherit.
    const mixedResetData = (): SettingsData => {
      const data = createTestData();
      data.maxMessages = { ...data.maxMessages, localValue: 25, hasLocalOverride: true };
      data.maxAge = { ...data.maxAge, localValue: 3600, hasLocalOverride: true };
      return data;
    };

    const validSession = () => ({
      data: {
        userId: 'user-123',
        entityId: 'entity-1',
        entityName: '#test',
        data: mixedResetData(),
        view: 'overview',
        page: 0,
        level: 'channel',
        messageId: 'message-123',
        channelId: 'chan-1',
        lastActivityAt: new Date(),
      },
    });

    it('first click renders the Tier-A confirm surface WITHOUT clearing anything', async () => {
      mockSessionManager.get.mockReturnValue(validSession());
      const resetHandler = vi.fn();
      const interaction = createButtonInteraction('test-settings::reset::entity-1::page:context');

      await handleSettingsButton(interaction as never, resetPagesConfig(), vi.fn(), resetHandler);

      // Nothing cleared on the first click — the confirm gate is the point.
      expect(resetHandler).not.toHaveBeenCalled();
      const call = interaction.editReply.mock.calls[0][0] as {
        embeds: Array<{ toJSON: () => { title?: string } }>;
        components: Array<{
          toJSON: () => { components: Array<{ custom_id: string; style: number }> };
        }>;
      };
      expect(call.embeds[0].toJSON().title).toBe('♻️ Reset page?');
      const buttons = call.components[0].toJSON().components;
      // Cancel → Confirm(Danger), carrying the same page scope as the click.
      expect(buttons.map(b => b.custom_id)).toEqual([
        'test-settings::reset-cancel::entity-1::page:context',
        'test-settings::reset-confirm::entity-1::page:context',
      ]);
      expect(buttons[1].style).toBe(4); // ButtonStyle.Danger
    });

    it('reset-confirm carrying a retired page id (page:context-display) writes nothing', async () => {
      // A message opened before the topic-page ids changed still carries the
      // old id; no page matches it, so the confirm must not clear anything.
      mockSessionManager.get.mockReturnValue(validSession());
      const resetHandler = vi.fn().mockResolvedValue({ success: true, newData: createTestData() });
      const interaction = createButtonInteraction(
        'test-settings::reset-confirm::entity-1::page:context-display'
      );

      await handleSettingsButton(interaction as never, resetPagesConfig(), vi.fn(), resetHandler);

      expect(resetHandler).not.toHaveBeenCalled();
      expect(mockSessionManager.set).not.toHaveBeenCalled();
    });

    it('reset-confirm calls the handler with exactly the page-scope locally-set ids and re-renders', async () => {
      mockSessionManager.get.mockReturnValue(validSession());
      const resetHandler = vi.fn().mockResolvedValue({ success: true, newData: createTestData() });
      const interaction = createButtonInteraction(
        'test-settings::reset-confirm::entity-1::page:context'
      );

      await handleSettingsButton(interaction as never, resetPagesConfig(), vi.fn(), resetHandler);

      expect(resetHandler).toHaveBeenCalledTimes(1);
      expect(resetHandler).toHaveBeenCalledWith(expect.anything(), expect.anything(), [
        'maxMessages',
        'maxAge',
      ]);
      // Fresh overview re-rendered after the reset.
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ embeds: expect.any(Array), components: expect.any(Array) })
      );
      expect(interaction.followUp).not.toHaveBeenCalled();
    });

    it('reset-cancel returns to the page overview without touching the handler', async () => {
      mockSessionManager.get.mockReturnValue(validSession());
      const resetHandler = vi.fn();
      const interaction = createButtonInteraction(
        'test-settings::reset-cancel::entity-1::page:context'
      );

      await handleSettingsButton(interaction as never, resetPagesConfig(), vi.fn(), resetHandler);

      expect(resetHandler).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ embeds: expect.any(Array), components: expect.any(Array) })
      );
    });

    it('notifies ephemerally on reset-confirm failure without re-rendering', async () => {
      mockSessionManager.get.mockReturnValue(validSession());
      const resetHandler = vi.fn().mockResolvedValue({ success: false, error: 'API down' });
      const interaction = createButtonInteraction(
        'test-settings::reset-confirm::entity-1::page:context'
      );

      await handleSettingsButton(interaction as never, resetPagesConfig(), vi.fn(), resetHandler);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('API down') })
      );
      expect(interaction.editReply).not.toHaveBeenCalled();
    });

    it('shows the out-of-date notice for reset-family customIds with a valid scope but no handler wired', async () => {
      // A stale message from a dashboard that dropped the affordance must not
      // dead-end silently — the router already deferred, so silence would
      // leave the interaction hanging.
      for (const action of ['reset', 'reset-confirm']) {
        mockSessionManager.get.mockReturnValue(validSession());
        const interaction = createButtonInteraction(
          `test-settings::${action}::entity-1::page:context`
        );

        await handleSettingsButton(interaction as never, resetPagesConfig(), vi.fn());

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining('out of date') })
        );
      }
    });

    it('escapes markdown in the entity name on the reset confirm surface', async () => {
      const entityName = '**bold** _it_ [x](https://e.example)';
      const session = validSession();
      session.data.entityName = entityName;
      mockSessionManager.get.mockReturnValue(session);
      const interaction = createButtonInteraction('test-settings::reset::entity-1::page:context');

      await handleSettingsButton(interaction as never, resetPagesConfig(), vi.fn(), vi.fn());

      const call = interaction.editReply.mock.calls[0][0] as {
        embeds: Array<{ toJSON: () => { description?: string } }>;
      };
      const description = call.embeds[0].toJSON().description ?? '';
      expect(description).toContain(escapeMarkdown(entityName, { maskedLink: true }));
      expect(description).not.toContain('**bold**');
    });
  });

  describe('handleSettingsSelectMenu', () => {
    const createSelectInteraction = (
      customId: string,
      selectedValue: string,
      userId = 'user-123'
    ) => ({
      customId,
      user: { id: userId },
      values: [selectedValue],
      reply: vi.fn(),
      update: vi.fn(),
      deferUpdate: vi.fn(),
      editReply: vi.fn().mockResolvedValue({ id: 'message-123' }),
      followUp: vi.fn(),
    });

    it('should return early for invalid customId', async () => {
      const interaction = createSelectInteraction('invalid', 'maxMessages');
      const config = createTestConfig();

      await handleSettingsSelectMenu(interaction as never, config);

      expect(interaction.reply).not.toHaveBeenCalled();
      expect(interaction.update).not.toHaveBeenCalled();
    });

    it('should reply with expired message when session not found', async () => {
      mockSessionManager.get.mockReturnValue(null);

      const interaction = createSelectInteraction('test-settings::select::entity-1', 'maxMessages');
      const config = createTestConfig();

      await handleSettingsSelectMenu(interaction as never, config);

      // Ack-first: deferUpdate precedes the Redis getSession; expiry surfaces via followUp.
      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('expired'),
        })
      );
    });

    it('should reject when session belongs to another user', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'other-user',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'overview',
        },
      });

      const interaction = createSelectInteraction(
        'test-settings::select::entity-1',
        'maxMessages',
        'user-123'
      );
      const config = createTestConfig();

      await handleSettingsSelectMenu(interaction as never, config);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('another user'),
        })
      );
    });

    it('should reply with unknown setting for invalid setting ID', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-123',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'overview',
        },
      });

      const interaction = createSelectInteraction(
        'test-settings::select::entity-1',
        'nonexistent-setting'
      );
      const config = createTestConfig();

      await handleSettingsSelectMenu(interaction as never, config);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Unknown setting'),
        })
      );
    });

    it('should update to setting view when valid setting selected', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-123',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'overview',
        },
      });

      const interaction = createSelectInteraction('test-settings::select::entity-1', 'maxMessages');
      const config = createTestConfig();

      await handleSettingsSelectMenu(interaction as never, config);

      // Ack-first invariant: defer precedes the re-render even on the happy path.
      expect(interaction.deferUpdate).toHaveBeenCalled();
      // Post-defer: the setting view lands via editReply, not update.
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });
  });

  describe('handleSettingsButton', () => {
    const updateHandler = vi.fn();

    const createButtonInteraction = (customId: string, userId = 'user-123') => ({
      customId,
      user: { id: userId },
      reply: vi.fn(),
      update: vi.fn(),
      showModal: vi.fn(),
      deferUpdate: vi.fn(),
      editReply: vi.fn().mockResolvedValue({ id: 'message-123' }),
      followUp: vi.fn(),
    });

    it('should return early for invalid customId', async () => {
      const interaction = createButtonInteraction('invalid');
      const config = createTestConfig();

      await handleSettingsButton(interaction as never, config, updateHandler);

      expect(interaction.reply).not.toHaveBeenCalled();
      expect(interaction.update).not.toHaveBeenCalled();
    });

    it('should followUp with out-of-date notice for an unrecognized action', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-123',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'overview',
        },
      });

      // A parseable customId with an action that isn't back/close/set/edit hits
      // the switch default. The router already deferred, so it must followUp
      // rather than silently return (stale-customId-after-deploy scenario).
      const interaction = createButtonInteraction('test-settings::frobnicate::entity-1');
      const config = createTestConfig();

      await handleSettingsButton(interaction as never, config, updateHandler);

      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('out of date'),
        })
      );
    });

    it('should reply with expired message when session not found', async () => {
      mockSessionManager.get.mockReturnValue(null);

      const interaction = createButtonInteraction('test-settings::back::entity-1');
      const config = createTestConfig();

      await handleSettingsButton(interaction as never, config, updateHandler);

      // Ack-first: the router deferUpdate's non-modal actions; expiry → followUp.
      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('expired'),
        })
      );
    });

    it('should reject when session belongs to another user', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'other-user',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'setting',
        },
      });

      const interaction = createButtonInteraction('test-settings::back::entity-1', 'user-123');
      const config = createTestConfig();

      await handleSettingsButton(interaction as never, config, updateHandler);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('another user'),
        })
      );
    });

    it('should reply (not followUp) on expiry for the un-deferred edit action', async () => {
      mockSessionManager.get.mockReturnValue(null);

      // The edit action skips deferUpdate (showModal is its ack), so the router's
      // notify() must resolve to reply, not followUp, on the session-expired guard.
      const interaction = createButtonInteraction('test-settings::edit::entity-1::maxMessages');
      const config = createTestConfig();

      await handleSettingsButton(interaction as never, config, updateHandler);

      expect(interaction.deferUpdate).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('expired'),
        })
      );
      expect(interaction.followUp).not.toHaveBeenCalled();
    });

    describe('navigation dispatch (back, close, page::next)', () => {
      // Detailed per-handler behavior (session mutation, the exact render) is
      // pinned directly against handleBackButton / handleCloseButton /
      // handleIndexButton in settingsNavigationHandlers.test.ts — this test only
      // pins that the router acks first and reaches each handler's render.
      it('routes each action through the router: deferUpdate before its render', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            // entityName is required on SettingsDashboardSession — the
            // overview re-render escapes it (masked-link markdown), which
            // throws on undefined rather than silently stringifying it.
            entityName: '#test',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });
        const backInteraction = createButtonInteraction('test-settings::back::entity-1');
        await handleSettingsButton(backInteraction as never, createTestConfig(), updateHandler);
        expect(backInteraction.deferUpdate).toHaveBeenCalled();
        expect(backInteraction.editReply.mock.calls[0][0].embeds[0].toJSON().title).toBe(
          'Test Settings'
        );

        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'overview',
          },
        });
        const closeInteraction = createButtonInteraction('test-settings::close::entity-1');
        await handleSettingsButton(closeInteraction as never, createTestConfig(), updateHandler);
        expect(closeInteraction.deferUpdate).toHaveBeenCalled();
        expect(mockSessionManager.delete).toHaveBeenCalled();
        expect(closeInteraction.editReply).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('closed'),
            embeds: [],
            components: [],
          })
        );

        const pagedConfig: SettingsDashboardConfig = {
          ...createTestConfig(),
          pages: [
            { id: 'p0', label: 'Alpha', settingIds: ['maxMessages'] },
            { id: 'p1', label: 'Bravo', settingIds: ['maxImages'] },
          ],
        };
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            entityName: '#test',
            data: createTestData(),
            view: 'overview',
            page: 0,
          },
        });
        // The retired `page` action (a Prev/Next press on a message opened
        // before the home page existed) shows the home page, not a topic page.
        const pageInteraction = createButtonInteraction('test-settings::page::entity-1::next');
        await handleSettingsButton(pageInteraction as never, pagedConfig, updateHandler);
        expect(pageInteraction.deferUpdate).toHaveBeenCalled();
        const homeEmbed = pageInteraction.editReply.mock.calls[0][0].embeds[0].toJSON();
        expect(homeEmbed.title).toBe('Test Settings');
        expect(homeEmbed.description).toContain('**Bravo** · 1 setting');
      });
    });

    describe('set button', () => {
      it('should followUp with invalid-data notice when extra is missing', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
          },
        });

        const interaction = createButtonInteraction('test-settings::set::entity-1');
        const config = createTestConfig();

        await handleSettingsButton(interaction as never, config, updateHandler);

        // Router deferred this set action; a bare return would leave it
        // unresolved, so the missing-extra guard followUps instead.
        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('Invalid button data'),
          })
        );
        expect(interaction.reply).not.toHaveBeenCalled();
        expect(interaction.update).not.toHaveBeenCalled();
      });

      it('should reply with unknown setting for invalid setting ID', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
          },
        });

        const interaction = createButtonInteraction(
          'test-settings::set::entity-1::nonexistent:true'
        );
        const config = createTestConfig();

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('Unknown setting'),
          })
        );
      });

      it('should parse "auto" value as null', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createButtonInteraction(
          'test-settings::set::entity-1::maxMessages:auto'
        );
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxMessages',
          null
        );
      });

      it('should reply with error when update fails', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createButtonInteraction(
          'test-settings::set::entity-1::maxMessages:auto'
        );
        const config = createTestConfig();
        const updateHandler = vi.fn().mockResolvedValue({ success: false, error: 'API error' });

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('API error'),
          })
        );
      });

      it('should update view after successful change', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createButtonInteraction(
          'test-settings::set::entity-1::maxMessages:auto'
        );
        const config = createTestConfig();
        const newData = createTestData();
        newData.maxMessages.localValue = null;
        const updateHandler = vi.fn().mockResolvedValue({ success: true, newData });

        await handleSettingsButton(interaction as never, config, updateHandler);

        // Ack-first invariant: defer precedes the update + refreshed view.
        expect(interaction.deferUpdate).toHaveBeenCalled();
        // Post-defer: the refreshed setting view lands via editReply.
        expect(interaction.editReply).toHaveBeenCalled();
      });

      it('should pass ENUM string value through to updateHandler', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'voiceResponseMode',
          },
        });

        const interaction = createButtonInteraction(
          'test-settings::set::entity-1::voiceResponseMode:always'
        );
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'voiceResponseMode',
          'always'
        );
      });

      it('should pass null for ENUM Auto button (clear override)', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'voiceResponseMode',
          },
        });

        const interaction = createButtonInteraction(
          'test-settings::set::entity-1::voiceResponseMode:auto'
        );
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'voiceResponseMode',
          null
        );
      });
    });

    describe('edit button', () => {
      it('should return early when setting ID is missing', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
          },
        });

        const interaction = createButtonInteraction('test-settings::edit::entity-1');
        const config = createTestConfig();

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(interaction.showModal).not.toHaveBeenCalled();
        // Edit never defers, so this guard must reply (not followUp) — otherwise
        // the interaction is left unacked and Discord shows "interaction failed".
        expect(interaction.reply).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('Invalid button data'),
          })
        );
      });

      it('should reply with unknown setting for invalid setting ID', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
          },
        });

        const interaction = createButtonInteraction('test-settings::edit::entity-1::nonexistent');
        const config = createTestConfig();

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(interaction.reply).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('Unknown setting'),
          })
        );
      });

      it('should show modal for valid setting', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
          },
        });

        const interaction = createButtonInteraction('test-settings::edit::entity-1::maxMessages');
        const config = createTestConfig();

        await handleSettingsButton(interaction as never, config, updateHandler);

        expect(interaction.showModal).toHaveBeenCalled();
      });
    });
  });

  describe('handleSettingsModal', () => {
    const updateHandler = vi.fn();

    const createModalInteraction = (customId: string, inputValue: string, userId = 'user-123') => ({
      customId,
      user: { id: userId },
      fields: {
        getTextInputValue: vi.fn().mockReturnValue(inputValue),
      },
      reply: vi.fn(),
      deferUpdate: vi.fn(),
      editReply: vi.fn(),
      followUp: vi.fn(),
    });

    it('should return early for invalid customId', async () => {
      const interaction = createModalInteraction('invalid', '50');
      const config = createTestConfig();

      await handleSettingsModal(interaction as never, config, updateHandler);

      expect(interaction.reply).not.toHaveBeenCalled();
    });

    it('should reply with invalid submission when setting ID is missing', async () => {
      const interaction = createModalInteraction('test-settings::modal::entity-1', '50');
      const config = createTestConfig();

      await handleSettingsModal(interaction as never, config, updateHandler);

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Invalid modal'),
        })
      );
    });

    it('should reply with expired message when session not found', async () => {
      mockSessionManager.get.mockReturnValue(null);

      const interaction = createModalInteraction(
        'test-settings::modal::entity-1::maxMessages',
        '50'
      );
      const config = createTestConfig();

      await handleSettingsModal(interaction as never, config, updateHandler);

      // Ack-first: deferUpdate precedes getSession, so expiry surfaces via followUp.
      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('expired'),
        })
      );
    });

    it('should reply with unknown setting for invalid setting ID', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-123',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'setting',
        },
      });

      const interaction = createModalInteraction(
        'test-settings::modal::entity-1::nonexistent',
        '50'
      );
      const config = createTestConfig();

      await handleSettingsModal(interaction as never, config, updateHandler);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Unknown setting'),
        })
      );
    });

    describe('numeric input parsing', () => {
      it('should parse valid number', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createModalInteraction(
          'test-settings::modal::entity-1::maxMessages',
          '75'
        );
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxMessages',
          75
        );
      });

      it('should parse "auto" as null', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createModalInteraction(
          'test-settings::modal::entity-1::maxMessages',
          'auto'
        );
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxMessages',
          null
        );
      });

      it('should parse empty string as null', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createModalInteraction(
          'test-settings::modal::entity-1::maxMessages',
          '  '
        );
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxMessages',
          null
        );
      });

      it('should reject invalid number', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createModalInteraction(
          'test-settings::modal::entity-1::maxMessages',
          'abc'
        );
        const config = createTestConfig();

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('Invalid number'),
          })
        );
        expect(updateHandler).not.toHaveBeenCalled();
      });

      it('should reject number below minimum', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createModalInteraction(
          'test-settings::modal::entity-1::maxMessages',
          '0'
        );
        const config = createTestConfig();

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('between'),
          })
        );
        expect(updateHandler).not.toHaveBeenCalled();
      });

      it('should reject number above maximum', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxMessages',
          },
        });

        const interaction = createModalInteraction(
          'test-settings::modal::entity-1::maxMessages',
          '999'
        );
        const config = createTestConfig();

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('between'),
          })
        );
        expect(updateHandler).not.toHaveBeenCalled();
      });
    });

    describe('duration input parsing', () => {
      it('should parse hours format', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const interaction = createModalInteraction('test-settings::modal::entity-1::maxAge', '2h');
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          7200 // 2 hours in seconds
        );
      });

      it('should parse minutes format', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const interaction = createModalInteraction('test-settings::modal::entity-1::maxAge', '30m');
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          1800 // 30 minutes in seconds
        );
      });

      it('should parse days format', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const interaction = createModalInteraction('test-settings::modal::entity-1::maxAge', '1d');
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          86400 // 1 day in seconds
        );
      });

      it('should parse "off" as -1 sentinel', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const interaction = createModalInteraction('test-settings::modal::entity-1::maxAge', 'off');
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          -1
        );
      });

      it('should parse "disabled" as -1 sentinel', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const interaction = createModalInteraction(
          'test-settings::modal::entity-1::maxAge',
          'disabled'
        );
        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(updateHandler).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          -1
        );
      });

      it('should reject invalid duration format', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const interaction = createModalInteraction('test-settings::modal::entity-1::maxAge', 'abc');
        const config = createTestConfig();

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('Invalid duration'),
          })
        );
        expect(updateHandler).not.toHaveBeenCalled();
      });

      it('should reject duration less than 1 minute', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const interaction = createModalInteraction('test-settings::modal::entity-1::maxAge', '30s');
        const config = createTestConfig();

        await handleSettingsModal(interaction as never, config, updateHandler);

        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('at least 1 minute'),
          })
        );
        expect(updateHandler).not.toHaveBeenCalled();
      });

      it('should parse long form units (hours, minutes, days)', async () => {
        mockSessionManager.get.mockReturnValue({
          data: {
            userId: 'user-123',
            entityId: 'entity-1',
            data: createTestData(),
            view: 'setting',
            activeSetting: 'maxAge',
          },
        });

        const config = createTestConfig();
        const updateHandler = vi
          .fn()
          .mockResolvedValue({ success: true, newData: createTestData() });

        // Test "hours"
        const interaction1 = createModalInteraction(
          'test-settings::modal::entity-1::maxAge',
          '2 hours'
        );
        await handleSettingsModal(interaction1 as never, config, updateHandler);
        expect(updateHandler).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          7200
        );

        // Test "minutes"
        const interaction2 = createModalInteraction(
          'test-settings::modal::entity-1::maxAge',
          '90 minutes'
        );
        await handleSettingsModal(interaction2 as never, config, updateHandler);
        expect(updateHandler).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          5400
        );

        // Test "day"
        const interaction3 = createModalInteraction(
          'test-settings::modal::entity-1::maxAge',
          '1 day'
        );
        await handleSettingsModal(interaction3 as never, config, updateHandler);
        expect(updateHandler).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          'maxAge',
          86400
        );
      });
    });

    it('should defer update and call handler', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-123',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'setting',
          activeSetting: 'maxMessages',
        },
      });

      const interaction = createModalInteraction(
        'test-settings::modal::entity-1::maxMessages',
        '50'
      );
      const config = createTestConfig();
      const updateHandler = vi.fn().mockResolvedValue({ success: true, newData: createTestData() });

      await handleSettingsModal(interaction as never, config, updateHandler);

      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(updateHandler).toHaveBeenCalled();
    });

    it('should update view after successful change', async () => {
      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-123',
          entityId: 'entity-1',
          data: createTestData(),
          view: 'setting',
          activeSetting: 'maxMessages',
        },
      });

      const interaction = createModalInteraction(
        'test-settings::modal::entity-1::maxMessages',
        '50'
      );
      const config = createTestConfig();
      const newData = createTestData();
      newData.maxMessages.localValue = 50;
      const updateHandler = vi.fn().mockResolvedValue({ success: true, newData });

      await handleSettingsModal(interaction as never, config, updateHandler);

      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });
  });
});

describe('PR-2 mechanism: page action, BOOLEAN/TEXT, retry', () => {
  const BOOLEAN_SETTING: SettingDefinition = {
    id: 'sysFlag',
    label: 'Sys Flag',
    emoji: '🎛️',
    description: 'A system flag.',
    type: SettingType.BOOLEAN,
    plainDisplay: true,
  };
  const TEXT_SETTING: SettingDefinition = {
    id: 'sysModel',
    label: 'Sys Model',
    emoji: '🤖',
    description: 'A system model field.',
    type: SettingType.TEXT,
    plainDisplay: true,
  };

  const mechConfig = (): SettingsDashboardConfig => ({
    level: 'global',
    entityType: 'test-settings',
    titlePrefix: 'Test',
    color: DISCORD_COLORS.BLURPLE,
    settings: [...EXTENDED_CONTEXT_SETTINGS, BOOLEAN_SETTING, TEXT_SETTING],
    pages: [
      { id: 'context', label: 'Context', settingIds: EXTENDED_CONTEXT_SETTINGS.map(s => s.id) },
      { id: 'system', label: 'System', settingIds: ['sysFlag', 'sysModel'] },
    ],
    scopeNote: () => 'test scope',
  });

  const mechData = (): SettingsData => ({
    ...createTestData(),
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
  });

  const mechSession = (overrides: Record<string, unknown> = {}) => ({
    data: {
      userId: 'user-123',
      entityId: 'entity-1',
      entityName: 'Entity',
      data: mechData(),
      view: 'overview',
      page: 0,
      ...overrides,
    },
  });

  const button = (customId: string) => ({
    customId,
    user: { id: 'user-123' },
    reply: vi.fn(),
    update: vi.fn(),
    showModal: vi.fn(),
    deferUpdate: vi.fn(),
    editReply: vi.fn().mockResolvedValue({ id: 'message-123' }),
    followUp: vi.fn(),
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('BOOLEAN set path', () => {
    it('passes true/false through to the update handler', async () => {
      mockSessionManager.get.mockReturnValue(
        mechSession({ view: 'setting', activeSetting: 'sysFlag' })
      );
      const interaction = button('test-settings::set::entity-1::sysFlag:false');
      const updateHandler = vi.fn().mockResolvedValue({ success: true, newData: mechData() });

      await handleSettingsButton(interaction as never, mechConfig(), updateHandler);

      expect(updateHandler).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'sysFlag',
        false
      );
    });

    it('rejects a forged :auto (null) on a plain setting without calling the handler', async () => {
      mockSessionManager.get.mockReturnValue(mechSession());
      const interaction = button('test-settings::set::entity-1::sysFlag:auto');
      const updateHandler = vi.fn();

      await handleSettingsButton(interaction as never, mechConfig(), updateHandler);

      expect(updateHandler).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('no default to go back to') })
      );
    });
  });

  describe('retry action', () => {
    it('re-opens the modal without deferring (showModal is the ack), prefilled from the session', async () => {
      mockSessionManager.get.mockReturnValue(
        mechSession({
          view: 'setting',
          activeSetting: 'sysModel',
          lastRejectedInput: { settingId: 'sysModel', value: 'my-typo/model' },
        })
      );
      const interaction = button('test-settings::retry::entity-1::sysModel');

      await handleSettingsButton(interaction as never, mechConfig(), vi.fn());

      expect(interaction.deferUpdate).not.toHaveBeenCalled();
      expect(interaction.showModal).toHaveBeenCalledTimes(1);
      const shownModal = interaction.showModal.mock.calls[0][0].toJSON();
      const input = shownModal.components[0].components[0];
      expect(input.value).toBe('my-typo/model');
    });
  });
});

describe('index navigation through the router (landing, Index button, jump select)', () => {
  const pagesConfig = (labels: string[]): SettingsDashboardConfig => ({
    level: 'global',
    entityType: 'test-settings',
    titlePrefix: 'Test',
    color: DISCORD_COLORS.BLURPLE,
    settings: [...EXTENDED_CONTEXT_SETTINGS, ...VOICE_SETTINGS],
    pages: labels.map((label, i) => ({
      id: `p${i}`,
      label,
      // Two pages hold settings the tests drill into; the rest reuse one.
      settingIds:
        i === 1 ? ['maxImages'] : i === 0 ? ['maxMessages', 'maxAge'] : ['voiceResponseMode'],
    })),
    scopeNote: () => 'test scope',
  });
  const FOUR_PAGES = pagesConfig(['Alpha', 'Bravo', 'Charlie', 'Delta']);
  const THREE_PAGES = pagesConfig(['Alpha', 'Bravo', 'Charlie']);

  const storedSessionData = () => mockSessionManager.set.mock.calls.at(-1)?.[0].data;
  const title = (editReply: ReturnType<typeof vi.fn>) =>
    editReply.mock.calls.at(-1)?.[0].embeds[0].toJSON().title;

  const component = (customId: string, values: string[] = []) => ({
    customId,
    user: { id: 'user-123' },
    values,
    reply: vi.fn(),
    update: vi.fn(),
    showModal: vi.fn(),
    deferUpdate: vi.fn(),
    editReply: vi.fn().mockResolvedValue({ id: 'message-123' }),
    followUp: vi.fn(),
  });

  const liveSession = (overrides: Record<string, unknown> = {}) => ({
    data: {
      userId: 'user-123',
      entityId: 'entity-1',
      entityName: 'Entity',
      data: createTestData(),
      view: 'overview',
      page: 0,
      ...overrides,
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('landing', () => {
    const open = async (config: SettingsDashboardConfig) => {
      const interaction = createMockInteraction();
      await createSettingsDashboard(interaction as never, {
        config,
        data: createTestData(),
        entityId: 'entity-1',
        entityName: 'Entity',
        userId: 'user-123',
      });
      return interaction;
    };

    it('a 4-page dashboard opens on the index: one row, the jump select', async () => {
      const interaction = await open(FOUR_PAGES);

      expect(storedSessionData().view).toBe('index');
      expect(title(interaction.editReply)).toBe('TestBot settings');
      const components = interaction.editReply.mock.calls[0][0].components;
      expect(components).toHaveLength(1);
      expect(components[0].toJSON().components[0].custom_id).toBe('test-settings::jump::entity-1');
    });

    it('a 3-page dashboard opens on the index, and jumping to page 1 renders the Back row to the home page', async () => {
      const interaction = await open(THREE_PAGES);

      expect(storedSessionData().view).toBe('index');
      expect(title(interaction.editReply)).toBe('TestBot settings');
      const components = interaction.editReply.mock.calls[0][0].components;
      expect(components).toHaveLength(1);
      expect(components[0].toJSON().components[0].custom_id).toBe('test-settings::jump::entity-1');

      mockSessionManager.get.mockReturnValue({ data: storedSessionData() });
      const jump = component('test-settings::jump::entity-1', ['p0']);
      await handleSettingsSelectMenu(jump as never, THREE_PAGES);

      expect(storedSessionData().view).toBe('overview');
      expect(storedSessionData().page).toBe(0);
      expect(title(jump.editReply)).toBe('Alpha · TestBot settings');
      const rows = jump.editReply.mock.calls[0][0].components;
      const labels = rows[1].toJSON().components.map((c: { label?: string }) => c.label);
      expect(labels).toEqual(['Back']);
    });
  });

  describe('Index button', () => {
    it('acks first, then opens the index and persists the view', async () => {
      mockSessionManager.get.mockReturnValue(liveSession({ page: 2 }));
      const interaction = component('test-settings::index::entity-1');

      await handleSettingsButton(interaction as never, FOUR_PAGES, vi.fn());

      expect(interaction.deferUpdate.mock.invocationCallOrder[0]).toBeLessThan(
        mockSessionManager.get.mock.invocationCallOrder[0]
      );
      expect(storedSessionData().view).toBe('index');
      expect(title(interaction.editReply)).toBe('Test Settings');
    });
  });

  describe('jump select', () => {
    it('acks first, then jumps to the selected page (not a setting lookup)', async () => {
      mockSessionManager.get.mockReturnValue(liveSession({ view: 'index' }));
      const interaction = component('test-settings::jump::entity-1', ['p3']);

      await handleSettingsSelectMenu(interaction as never, FOUR_PAGES);

      expect(interaction.deferUpdate.mock.invocationCallOrder[0]).toBeLessThan(
        mockSessionManager.get.mock.invocationCallOrder[0]
      );
      expect(storedSessionData().page).toBe(3);
      expect(storedSessionData().view).toBe('overview');
      expect(title(interaction.editReply)).toBe('Delta · Test Settings');
      expect(interaction.followUp).not.toHaveBeenCalled(); // no "Unknown setting"
    });
  });

  describe('stale or expired session: the new interactions reuse the page action path', () => {
    const expiredNotice = async (
      run: (i: ReturnType<typeof component>) => Promise<void>,
      customId: string,
      values: string[] = []
    ) => {
      vi.clearAllMocks();
      mockSessionManager.get.mockReturnValue(null);
      const interaction = component(customId, values);
      await run(interaction);
      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(interaction.editReply).not.toHaveBeenCalled();
      expect(mockSessionManager.set).not.toHaveBeenCalled();
      return interaction.followUp.mock.calls;
    };

    it('Index button and jump select on an expired session send exactly the page action notice', async () => {
      const page = await expiredNotice(
        i => handleSettingsButton(i as never, FOUR_PAGES, vi.fn()),
        'test-settings::page::entity-1::next'
      );
      const index = await expiredNotice(
        i => handleSettingsButton(i as never, FOUR_PAGES, vi.fn()),
        'test-settings::index::entity-1'
      );
      const jump = await expiredNotice(
        i => handleSettingsSelectMenu(i as never, FOUR_PAGES),
        'test-settings::jump::entity-1',
        ['1']
      );

      expect(page).toHaveLength(1);
      expect(page[0][0].content).toContain('expired');
      expect(index).toEqual(page);
      expect(jump).toEqual(page);
    });
  });

  describe('Back from a setting returns to the page it was opened from', () => {
    it('drill in from page 2, press Back → page 2', async () => {
      // Drill in from page 2 (Bravo holds maxImages).
      mockSessionManager.get.mockReturnValue(liveSession({ page: 1 }));
      const select = component('test-settings::select::entity-1', ['maxImages']);
      await handleSettingsSelectMenu(select as never, FOUR_PAGES);
      const drilled = storedSessionData();
      expect(drilled.view).toBe('setting');

      // Back, from the session the drill-down stored.
      vi.clearAllMocks();
      mockSessionManager.get.mockReturnValue({ data: drilled });
      const back = component('test-settings::back::entity-1');
      await handleSettingsButton(back as never, FOUR_PAGES, vi.fn());

      expect(storedSessionData().page).toBe(1);
      expect(storedSessionData().view).toBe('overview');
      expect(title(back.editReply)).toBe('Bravo · Test Settings');
    });

    it('a session stored before pages existed (no page key) comes Back to page 1', async () => {
      const prePage: Record<string, unknown> = {
        ...liveSession({ view: 'setting', activeSetting: 'maxMessages' }).data,
      };
      delete prePage.page;
      mockSessionManager.get.mockReturnValue({ data: prePage });
      const back = component('test-settings::back::entity-1');

      await handleSettingsButton(back as never, FOUR_PAGES, vi.fn());

      expect(title(back.editReply)).toBe('Alpha · Test Settings');
    });
  });
});
