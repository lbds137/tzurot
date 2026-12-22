/**
 * Tests for User Default Settings Dashboard
 *
 * Tests the interactive settings dashboard for user-default config overrides.
 * Note: handleDefaultsEdit receives DeferredCommandContext (no deferReply method!)
 * because the parent command uses deferralMode: 'ephemeral'.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';
import {
  handleDefaultsEdit,
  handleUserDefaultsButton,
  handleUserDefaultsSelectMenu,
  handleUserDefaultsModal,
  isUserDefaultsInteraction,
} from './edit.js';
import type { DeferredCommandContext } from '../../../utils/commandContext/types.js';
import { HARDCODED_CONFIG_DEFAULTS } from '@tzurot/common-types/schemas/api/configOverrides';

// Mock dependencies
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

const stub = {
  resolveUserDefaults: vi.fn(),
  updateUserDefaults: vi.fn(),
  getDefaultModelConfig: vi.fn(),
};

vi.mock('../../../utils/gatewayClients.js', () => ({
  clientsFor: vi.fn(() => ({
    userClient: stub as unknown as import('@tzurot/clients').UserClient,
  })),
}));

// Mock the session manager
const mockSessionManager = {
  set: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
};

vi.mock('../../../utils/dashboard/SessionManager.js', () => ({
  getSessionManager: vi.fn(() => mockSessionManager),
  DashboardSessionManager: {
    getInstance: vi.fn(() => mockSessionManager),
  },
}));

describe('User Default Settings Dashboard', () => {
  const mockResolveDefaultsResponse = {
    maxMessages: HARDCODED_CONFIG_DEFAULTS.maxMessages,
    maxAge: HARDCODED_CONFIG_DEFAULTS.maxAge,
    maxImages: HARDCODED_CONFIG_DEFAULTS.maxImages,
    crossChannelHistoryEnabled: HARDCODED_CONFIG_DEFAULTS.crossChannelHistoryEnabled,
    shareLtmAcrossPersonalities: HARDCODED_CONFIG_DEFAULTS.shareLtmAcrossPersonalities,
    memoryScoreThreshold: HARDCODED_CONFIG_DEFAULTS.memoryScoreThreshold,
    memoryLimit: HARDCODED_CONFIG_DEFAULTS.memoryLimit,
    sources: {
      maxMessages: 'hardcoded',
      maxAge: 'hardcoded',
      maxImages: 'hardcoded',
      crossChannelHistoryEnabled: 'hardcoded',
      shareLtmAcrossPersonalities: 'hardcoded',
      memoryScoreThreshold: 'hardcoded',
      memoryLimit: 'hardcoded',
    },
    parentValues: {
      maxMessages: HARDCODED_CONFIG_DEFAULTS.maxMessages,
      maxAge: HARDCODED_CONFIG_DEFAULTS.maxAge,
      maxImages: HARDCODED_CONFIG_DEFAULTS.maxImages,
      crossChannelHistoryEnabled: HARDCODED_CONFIG_DEFAULTS.crossChannelHistoryEnabled,
      crossChannelRenderMode: HARDCODED_CONFIG_DEFAULTS.crossChannelRenderMode,
      crossChannelMaxMessages: HARDCODED_CONFIG_DEFAULTS.crossChannelMaxMessages,
      shareLtmAcrossPersonalities: HARDCODED_CONFIG_DEFAULTS.shareLtmAcrossPersonalities,
      memoryScoreThreshold: HARDCODED_CONFIG_DEFAULTS.memoryScoreThreshold,
      memoryLimit: HARDCODED_CONFIG_DEFAULTS.memoryLimit,
      footerStyle: HARDCODED_CONFIG_DEFAULTS.footerStyle,
      voiceResponseMode: HARDCODED_CONFIG_DEFAULTS.voiceResponseMode,
      voiceTranscriptionEnabled: HARDCODED_CONFIG_DEFAULTS.voiceTranscriptionEnabled,
      shareHistoryAcrossPersonalities: HARDCODED_CONFIG_DEFAULTS.shareHistoryAcrossPersonalities,
    },
    userOverrides: null,
  };

  /**
   * Create a mock DeferredCommandContext for testing handleDefaultsEdit.
   *
   * Note: createSettingsDashboard receives context.interaction directly and calls
   * interaction.editReply(), so the mock interaction must have editReply too.
   */
  function createMockContext(): DeferredCommandContext & {
    editReply: ReturnType<typeof vi.fn>;
    interaction: { editReply: ReturnType<typeof vi.fn>; deferred: boolean; replied: boolean };
  } {
    const mockEditReply = vi.fn().mockResolvedValue({ id: 'message-123' });

    const mockInteraction = {
      editReply: mockEditReply,
      deferred: true,
      replied: false,
      client: { user: { username: 'TestBot' } },
    };

    return {
      interaction: mockInteraction,
      user: { id: 'user-456', username: 'testuser' },
      guild: null,
      member: null,
      channel: null,
      channelId: 'channel-123',
      guildId: null,
      commandName: 'settings',
      isEphemeral: true,
      getOption: vi.fn(),
      getRequiredOption: vi.fn(),
      getSubcommand: () => 'edit',
      getSubcommandGroup: () => 'defaults',
      editReply: mockEditReply,
      followUp: vi.fn(),
      deleteReply: vi.fn(),
    } as unknown as DeferredCommandContext & {
      editReply: ReturnType<typeof vi.fn>;
      interaction: { editReply: ReturnType<typeof vi.fn>; deferred: boolean; replied: boolean };
    };
  }

  const createMockButtonInteraction = (
    customId: string
  ): ButtonInteraction & {
    deferUpdate: ReturnType<typeof vi.fn>;
    editReply: ReturnType<typeof vi.fn>;
    message: { id: string };
  } => {
    return {
      customId,
      user: { id: 'user-456', username: 'testuser' },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      message: { id: 'message-123' },
    } as unknown as ButtonInteraction & {
      deferUpdate: ReturnType<typeof vi.fn>;
      editReply: ReturnType<typeof vi.fn>;
      message: { id: string };
    };
  };

  const createMockSelectMenuInteraction = (
    customId: string,
    value: string
  ): StringSelectMenuInteraction & {
    deferUpdate: ReturnType<typeof vi.fn>;
    editReply: ReturnType<typeof vi.fn>;
    message: { id: string };
    values: string[];
  } => {
    return {
      customId,
      user: { id: 'user-456', username: 'testuser' },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      message: { id: 'message-123' },
      values: [value],
    } as unknown as StringSelectMenuInteraction & {
      deferUpdate: ReturnType<typeof vi.fn>;
      editReply: ReturnType<typeof vi.fn>;
      message: { id: string };
      values: string[];
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // The open path reads the default model preset for the note line.
    stub.getDefaultModelConfig.mockResolvedValue({
      ok: true,
      data: { default: { configId: 'cfg-1', configName: 'mistral-default' } },
    });
  });

  describe('handleDefaultsEdit', () => {
    async function jumpTo(pageId: string) {
      const stored = mockSessionManager.set.mock.calls.at(-1)?.[0];
      mockSessionManager.get.mockReturnValue({ data: stored.data });
      const jump = {
        customId: 'user-defaults-settings::jump::user-456',
        user: { id: stored.data.userId },
        values: [pageId],
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      };
      await handleUserDefaultsSelectMenu(jump as never);
      return jump.editReply.mock.calls[0][0];
    }

    it('should display settings dashboard embed', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });

      await handleDefaultsEdit(context);

      expect(stub.resolveUserDefaults).toHaveBeenCalled();
      expect(stub.getDefaultModelConfig).toHaveBeenCalledWith({ slot: 'text' });
      expect(context.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });

    it('renders the Model preset note line from the default-preset read, alongside the static note', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });
      stub.getDefaultModelConfig.mockResolvedValue({
        ok: true,
        data: { default: { configId: 'cfg-1', configName: 'mistral-default' } },
      });

      await handleDefaultsEdit(context);

      const embedJson = context.editReply.mock.calls[0][0].embeds[0].toJSON();
      const description = embedJson.description ?? '';
      expect(description).toContain('Model preset: **mistral-default**');
      expect(description).toContain('/preset default set');
      // The config's static voice note is combined, not masked.
      expect(description).toContain('voice enabled by its creator');
    });

    it('renders the no-preset note when the default slot is empty', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });
      stub.getDefaultModelConfig.mockResolvedValue({
        ok: true,
        data: { default: { configId: null, configName: null } },
      });

      await handleDefaultsEdit(context);

      const embedJson = context.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(embedJson.description).toContain('Model preset: none set');
    });

    it('omits the preset note (but still opens) when the preset read fails', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });
      stub.getDefaultModelConfig.mockResolvedValue({ ok: false, error: 'boom', status: 500 });

      await handleDefaultsEdit(context);

      const embedJson = context.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(embedJson.description).not.toContain('Model preset');
    });

    it('should include "Your Default Settings" index title in embed', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });

      await handleDefaultsEdit(context);

      const editReplyCall = context.editReply.mock.calls[0][0];
      expect(editReplyCall.embeds).toHaveLength(1);

      const embedJson = editReplyCall.embeds[0].toJSON();
      expect(embedJson.title).toBe('Your Default Settings · Index');
    });

    it('opens on the index, and jumping to page 1 opens the Memory page with its 9 settings', async () => {
      const context = createMockContext();

      await handleDefaultsEdit(context);

      const landingCall = context.editReply.mock.calls[0][0];
      const landingEmbed = landingCall.embeds[0].toJSON();
      expect(landingEmbed.title).toBe('Your Default Settings · Index');
      expect(landingEmbed.fields ?? []).toHaveLength(0);

      const page1Call = await jumpTo('memory');
      const embedJson = page1Call.embeds[0].toJSON();

      // D14 page 1 = Memory (9 settings); Context & Display and Voice follow.
      expect(embedJson.title).toBe('Your Default Settings · Memory');
      expect(embedJson.fields).toHaveLength(9);
      expect(embedJson.fields.map((f: { name: string }) => f.name)).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Read other channels'),
          expect.stringContaining('Replies from other channels'),
          expect.stringContaining('Messages from other channels'),
          expect.stringContaining('Older replies in this channel'),
          expect.stringContaining('Keep word for word'),
          expect.stringContaining('Share memories between characters'),
          expect.stringContaining("See each other's chat"),
          expect.stringContaining('How closely a memory must match'),
          expect.stringContaining('Memories per reply'),
        ])
      );
      expect(embedJson.footer.text).toContain('Page 1/3 · Memory');
    });

    it('opens on the index (jump select + Reset all), and page 1 includes select menu, pagination row, and Reset page', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });

      await handleDefaultsEdit(context);

      const landingCall = context.editReply.mock.calls[0][0];
      expect(landingCall.components).toHaveLength(2);
      expect(landingCall.components[0].toJSON().components[0].custom_id).toBe(
        'user-defaults-settings::jump::user-456'
      );
      expect(landingCall.components[1].toJSON().components[0].label).toBe('Reset all');

      const page1Call = await jumpTo('memory');
      expect(page1Call.components).toHaveLength(3);
      const labels = page1Call.components[1]
        .toJSON()
        .components.map((c: { label?: string }) => c.label);
      expect(labels).toEqual(['Prev', '1/3', 'Next', 'Index']);
      const resetRow = page1Call.components[2].toJSON().components;
      expect(resetRow).toHaveLength(1);
      expect(resetRow[0].label).toBe('Reset page');
    });

    it('should display the scope note about defaults', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });

      await handleDefaultsEdit(context);

      const editReplyCall = context.editReply.mock.calls[0][0];
      const embedJson = editReplyCall.embeds[0].toJSON();
      expect(embedJson.description).toContain(
        '👤 Applies only to your conversations, with every character. Your per-character overrides still win.'
      );
    });

    it('should handle API failure with fallback data', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockResolvedValue({ ok: false, error: 'Server error', status: 500 });

      await handleDefaultsEdit(context);

      // Should still display dashboard with hardcoded defaults as fallback
      expect(context.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });

    it('should handle unexpected errors gracefully', async () => {
      const context = createMockContext();
      stub.resolveUserDefaults.mockRejectedValue(new Error('Network error'));

      await handleDefaultsEdit(context);

      expect(context.editReply).toHaveBeenCalledWith({
        content: '❌ Failed to open the default settings dashboard. Please try again.',
      });
    });

    it('should not respond again if already replied', async () => {
      const context = createMockContext();
      Object.defineProperty(context.interaction, 'replied', {
        get: () => true,
        configurable: true,
      });
      stub.resolveUserDefaults.mockRejectedValue(new Error('Network error'));

      await handleDefaultsEdit(context);

      expect(context.editReply).not.toHaveBeenCalled();
    });

    it('should correctly map user overrides to localValue', async () => {
      const context = createMockContext();
      // Override a MEMORY-page setting — the dashboard opens on the index, so
      // jump to page 1 (Memory) where its fields render.
      stub.resolveUserDefaults.mockResolvedValue({
        ok: true,
        data: {
          ...mockResolveDefaultsResponse,
          memoryLimit: 30,
          sources: { ...mockResolveDefaultsResponse.sources, memoryLimit: 'user-default' },
          userOverrides: { memoryLimit: 30 },
        },
      });

      await handleDefaultsEdit(context);

      // Dashboard should display with override indicator on the Memory page
      const page1Call = await jumpTo('memory');
      const embedJson = page1Call.embeds[0].toJSON();
      const memoryLimitField = embedJson.fields.find((f: { name: string }) =>
        f.name.includes('Memories per reply')
      );
      expect(memoryLimitField).toBeDefined();
      expect(memoryLimitField.value).toContain('30');
    });
  });

  describe('isUserDefaultsInteraction', () => {
    it('should return true for user-defaults-settings custom IDs', () => {
      expect(isUserDefaultsInteraction('user-defaults-settings::select::user-456')).toBe(true);
      expect(
        isUserDefaultsInteraction('user-defaults-settings::set::user-456::maxMessages:auto')
      ).toBe(true);
      expect(isUserDefaultsInteraction('user-defaults-settings::back::user-456')).toBe(true);
      expect(isUserDefaultsInteraction('user-defaults-settings::close::user-456')).toBe(true);
    });

    it('should return false for non-user-defaults custom IDs', () => {
      expect(isUserDefaultsInteraction('admin-settings::select::global')).toBe(false);
      expect(isUserDefaultsInteraction('channel-settings::set::chan-123')).toBe(false);
      expect(isUserDefaultsInteraction('character-settings::set::aurora')).toBe(false);
    });

    it('should return false for empty custom ID', () => {
      expect(isUserDefaultsInteraction('')).toBe(false);
    });
  });

  describe('handleUserDefaultsButton', () => {
    it('should ignore non-user-defaults interactions', async () => {
      const interaction = createMockButtonInteraction('admin-settings::set::global::enabled:true');

      await handleUserDefaultsButton(interaction);

      expect(interaction.deferUpdate).not.toHaveBeenCalled();
    });

    it('should handle API failure gracefully', async () => {
      const interaction = {
        customId: 'user-defaults-settings::set::user-456::maxMessages:auto',
        user: { id: 'user-456', username: 'testuser' },
        reply: vi.fn(),
        update: vi.fn(),
        showModal: vi.fn(),
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      };

      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-456',
          entityId: 'user-456',
          data: {
            maxMessages: { localValue: 50, effectiveValue: 50, source: 'hardcoded' },
            maxAge: { localValue: null, effectiveValue: null, source: 'hardcoded' },
            maxImages: { localValue: 5, effectiveValue: 5, source: 'hardcoded' },
          },
          view: 'setting',
          activeSetting: 'maxMessages',
        },
      });

      stub.updateUserDefaults.mockResolvedValue({ ok: false, error: 'Server error', status: 500 });

      await handleUserDefaultsButton(interaction as unknown as ButtonInteraction);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Server error'),
        })
      );
    });

    it('should handle unknown setting ID', async () => {
      const interaction = {
        customId: 'user-defaults-settings::set::user-456::unknownSetting:value',
        user: { id: 'user-456', username: 'testuser' },
        reply: vi.fn(),
        update: vi.fn(),
        showModal: vi.fn(),
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      };

      mockSessionManager.get.mockReturnValue({
        data: {
          userId: 'user-456',
          entityId: 'user-456',
          data: {
            maxMessages: { localValue: 50, effectiveValue: 50, source: 'hardcoded' },
          },
          view: 'setting',
          activeSetting: 'unknownSetting',
        },
      });

      await handleUserDefaultsButton(interaction as unknown as ButtonInteraction);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Unknown setting'),
        })
      );
    });
  });

  describe('Reset page / Reset all', () => {
    const memoryPageSession = (extraData: Record<string, unknown> = {}) => ({
      data: {
        userId: 'user-456',
        entityId: 'user-456',
        entityName: 'Your Default Settings',
        data: {
          crossChannelHistoryEnabled: {
            localValue: true,
            hasLocalOverride: true,
            effectiveValue: true,
            source: 'user-default',
            parentValue: false,
          },
          shareLtmAcrossPersonalities: {
            localValue: true,
            hasLocalOverride: true,
            effectiveValue: true,
            source: 'user-default',
            parentValue: false,
          },
          ...extraData,
        },
        view: 'overview',
        page: 0,
      },
    });

    const buttonWithReset = (customId: string) =>
      ({
        customId,
        user: { id: 'user-456', username: 'testuser' },
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      }) as unknown as ButtonInteraction & {
        deferUpdate: ReturnType<typeof vi.fn>;
        editReply: ReturnType<typeof vi.fn>;
        followUp: ReturnType<typeof vi.fn>;
      };

    beforeEach(() => {
      stub.resolveUserDefaults.mockResolvedValue({ ok: true, data: mockResolveDefaultsResponse });
    });

    it("Reset page clears exactly the page's locally-set settings in one PATCH", async () => {
      mockSessionManager.get.mockReturnValue(memoryPageSession());
      const interaction = buttonWithReset(
        'user-defaults-settings::reset-confirm::user-456::page:memory'
      );
      stub.updateUserDefaults.mockResolvedValueOnce({ ok: true, data: { configDefaults: null } });

      await handleUserDefaultsButton(interaction);

      expect(stub.updateUserDefaults).toHaveBeenCalledTimes(1);
      expect(stub.updateUserDefaults).toHaveBeenCalledWith({
        crossChannelHistoryEnabled: null,
        shareLtmAcrossPersonalities: null,
      });
      const rendered = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(rendered.title).toContain('Memory');
    });

    it('Reset all clears every locally-set setting across pages in one PATCH', async () => {
      mockSessionManager.get.mockReturnValue(
        memoryPageSession({
          maxMessages: {
            localValue: 25,
            hasLocalOverride: true,
            effectiveValue: 25,
            source: 'user-default',
            parentValue: 50,
          },
        })
      );
      const interaction = buttonWithReset('user-defaults-settings::reset-confirm::user-456::all');
      stub.updateUserDefaults.mockResolvedValueOnce({ ok: true, data: { configDefaults: null } });

      await handleUserDefaultsButton(interaction);

      expect(stub.updateUserDefaults).toHaveBeenCalledTimes(1);
      expect(stub.updateUserDefaults).toHaveBeenCalledWith({
        crossChannelHistoryEnabled: null,
        shareLtmAcrossPersonalities: null,
        maxMessages: null,
      });
      const rendered = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(rendered.title).toBe('Your Default Settings · Index');
    });

    it('a scope-less reset on this dashboard answers the out-of-date notice', async () => {
      mockSessionManager.get.mockReturnValue(memoryPageSession());
      const interaction = buttonWithReset('user-defaults-settings::reset::user-456');

      await handleUserDefaultsButton(interaction);

      expect(stub.updateUserDefaults).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('out of date') })
      );
    });
  });

  describe('handleUserDefaultsSelectMenu', () => {
    it('should ignore non-user-defaults interactions', async () => {
      const interaction = createMockSelectMenuInteraction(
        'admin-settings::select::global',
        'maxMessages'
      );

      await handleUserDefaultsSelectMenu(interaction);

      expect(interaction.deferUpdate).not.toHaveBeenCalled();
    });
  });

  describe('handleUserDefaultsModal', () => {
    const createMockModalInteraction = (customId: string, inputValue: string) => ({
      customId,
      user: { id: 'user-456', username: 'testuser' },
      fields: {
        getTextInputValue: vi.fn().mockReturnValue(inputValue),
      },
      reply: vi.fn(),
      update: vi.fn(),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    });

    const createSessionWithSetting = (settingId: string) => ({
      data: {
        user: {
          discordId: 'user-456',
          username: 'testuser',
          displayName: 'testuser',
        },
        entityId: 'user-456',
        data: {
          maxMessages: { localValue: 50, effectiveValue: 50, source: 'hardcoded' },
          maxAge: { localValue: null, effectiveValue: null, source: 'hardcoded' },
          maxImages: { localValue: 5, effectiveValue: 5, source: 'hardcoded' },
        },
        view: 'setting',
        activeSetting: settingId,
      },
    });

    it('should ignore non-user-defaults modal interactions', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxMessages',
        '50'
      );

      await handleUserDefaultsModal(interaction as never);

      expect(interaction.reply).not.toHaveBeenCalled();
    });

    it('should update maxMessages setting', async () => {
      const interaction = createMockModalInteraction(
        'user-defaults-settings::modal::user-456::maxMessages',
        '30'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateUserDefaults.mockResolvedValueOnce({
        ok: true,
        data: { configDefaults: { maxMessages: 30 } },
      });
      stub.resolveUserDefaults.mockResolvedValueOnce({
        ok: true,
        data: mockResolveDefaultsResponse,
      });

      await handleUserDefaultsModal(interaction as never);

      expect(stub.updateUserDefaults).toHaveBeenCalledWith({ maxMessages: 30 });
    });

    it('should update maxAge setting with duration string', async () => {
      const interaction = createMockModalInteraction(
        'user-defaults-settings::modal::user-456::maxAge',
        '2h'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updateUserDefaults.mockResolvedValueOnce({
        ok: true,
        data: { configDefaults: { maxAge: 7200 } },
      });
      stub.resolveUserDefaults.mockResolvedValueOnce({
        ok: true,
        data: mockResolveDefaultsResponse,
      });

      await handleUserDefaultsModal(interaction as never);

      expect(stub.updateUserDefaults).toHaveBeenCalledWith({ maxAge: 7200 });
    });

    it('should clear override when set to "auto"', async () => {
      const interaction = createMockModalInteraction(
        'user-defaults-settings::modal::user-456::maxMessages',
        'auto'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateUserDefaults.mockResolvedValueOnce({ ok: true, data: { configDefaults: null } });
      stub.resolveUserDefaults.mockResolvedValueOnce({
        ok: true,
        data: mockResolveDefaultsResponse,
      });

      await handleUserDefaultsModal(interaction as never);

      expect(stub.updateUserDefaults).toHaveBeenCalledWith({ maxMessages: null });
    });

    it('should handle network error gracefully', async () => {
      const interaction = createMockModalInteraction(
        'user-defaults-settings::modal::user-456::maxMessages',
        '50'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateUserDefaults.mockRejectedValue(new Error('Network error'));

      // Should not throw
      await handleUserDefaultsModal(interaction as never);

      expect(stub.updateUserDefaults).toHaveBeenCalled();
      expect(interaction.editReply).not.toHaveBeenCalled();
    });
  });
});
