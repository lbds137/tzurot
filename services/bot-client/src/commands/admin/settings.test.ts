/**
 * Tests for Admin Settings Dashboard
 *
 * Tests the interactive settings dashboard for admin settings.
 * Note: handleSettings receives DeferredCommandContext (no deferReply method!)
 * because the parent command uses deferralMode: 'ephemeral'.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeErr } from '../../test/gatewayClientStubs.js';
import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';
import type { GatewayResult, OwnerClient } from '@tzurot/clients';
import {
  handleSettings,
  handleAdminSettingsButton,
  handleAdminSettingsSelectMenu,
  handleAdminSettingsModal,
  isAdminSettingsInteraction,
  ADMIN_SETTINGS_CONFIG,
} from './settings.js';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import {
  DashboardView,
  type SettingsDashboardSession,
} from '../../utils/dashboard/settings/types.js';
import { buildOverviewMessage } from '../../utils/dashboard/settings/SettingsDashboardBuilder.js';
import { buildIndexMessage } from '../../utils/dashboard/settings/settingsIndexView.js';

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

const clientsForMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

const invalidateAdminSettingsCacheMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/gatewayServiceCalls.js', () => ({
  invalidateAdminSettingsCache: invalidateAdminSettingsCacheMock,
}));

const mockSessionManager = {
  set: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
};

vi.mock('../../utils/dashboard/SessionManager.js', () => ({
  getSessionManager: vi.fn(() => mockSessionManager),
  DashboardSessionManager: {
    getInstance: vi.fn(() => mockSessionManager),
  },
}));

interface StubClient {
  getAdminSettings: ReturnType<typeof vi.fn>;
  getSystemSettings: ReturnType<typeof vi.fn>;
  updateSystemSettings: ReturnType<typeof vi.fn>;
  updateAdminSettings: ReturnType<typeof vi.fn>;
}

function createStubClient(): StubClient {
  return {
    getAdminSettings: vi.fn(),
    updateAdminSettings: vi.fn(),
    getSystemSettings: vi.fn(),
    updateSystemSettings: vi.fn(),
  };
}

function asOwnerClient(stub: StubClient): OwnerClient {
  return stub as unknown as OwnerClient;
}

function ok<T>(data: T): GatewayResult<T> {
  return { ok: true, data };
}

describe('Admin Settings Dashboard', () => {
  let stub: StubClient;

  const mockSettings = {
    id: '550e8400-e29b-41d4-a716-446655440001',
    updatedBy: 'user-123',
    configDefaults: null,
    createdAt: '2025-01-15T00:00:00.000Z',
    updatedAt: '2025-01-15T00:00:00.000Z',
  };

  function createMockContext(): DeferredCommandContext & {
    editReply: ReturnType<typeof vi.fn>;
    interaction: {
      editReply: ReturnType<typeof vi.fn>;
      deferred: boolean;
      replied: boolean;
      user: { id: string };
    };
  } {
    const mockEditReply = vi.fn().mockResolvedValue({ id: 'message-123' });

    const mockInteraction = {
      editReply: mockEditReply,
      deferred: true,
      replied: false,
      user: { id: 'user-456' },
      client: { user: { username: 'TestBot' } },
    };

    return {
      interaction: mockInteraction,
      user: { id: 'user-456' },
      guild: null,
      member: null,
      channel: null,
      channelId: 'channel-123',
      guildId: null,
      commandName: 'admin',
      isEphemeral: true,
      getOption: vi.fn(),
      getRequiredOption: vi.fn(),
      getSubcommand: () => 'settings',
      getSubcommandGroup: () => null,
      editReply: mockEditReply,
      followUp: vi.fn(),
      deleteReply: vi.fn(),
    } as unknown as DeferredCommandContext & {
      editReply: ReturnType<typeof vi.fn>;
      interaction: {
        editReply: ReturnType<typeof vi.fn>;
        deferred: boolean;
        replied: boolean;
        user: { id: string };
      };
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
      user: { id: 'user-456' },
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
      user: { id: 'user-456' },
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
    stub = createStubClient();
    // The mixed dashboard fetches BOTH bags on open; give the system bag a
    // default so cascade-focused tests don't each have to stub it.
    stub.getSystemSettings.mockResolvedValue(
      ok({
        systemSettings: { extractionEnabled: true, fallbackTextModel: 'openrouter/auto' },
        updatedAt: '2026-07-12T00:00:00.000Z',
      })
    );
    clientsForMock.mockReturnValue({ ownerClient: asOwnerClient(stub) });
  });

  describe('handleSettings', () => {
    it('should display settings dashboard embed', async () => {
      const context = createMockContext();
      stub.getAdminSettings.mockResolvedValue(ok(mockSettings));

      await handleSettings(context);

      expect(stub.getAdminSettings).toHaveBeenCalled();
      expect(context.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });

    /**
     * Open the dashboard, then pick `pageIndex` from the index's jump select
     * through the real admin router; returns the page's editReply payload.
     */
    async function openAndJump(pageIndex: number) {
      const context = createMockContext();
      stub.getAdminSettings.mockResolvedValue(ok(mockSettings));
      await handleSettings(context);

      const stored = mockSessionManager.set.mock.calls.at(-1)?.[0];
      mockSessionManager.get.mockReturnValue({ data: stored.data });
      const pageId = ADMIN_SETTINGS_CONFIG.pages?.[pageIndex]?.id;
      const jump = createMockSelectMenuInteraction('admin-settings::jump::global', pageId ?? '');
      await handleAdminSettingsSelectMenu(jump);
      return jump.editReply.mock.calls[0][0];
    }

    it('lands on the index (11 pages is past the landing threshold)', async () => {
      const context = createMockContext();
      stub.getAdminSettings.mockResolvedValue(ok(mockSettings));

      await handleSettings(context);

      const editReplyCall = context.editReply.mock.calls[0][0];
      expect(editReplyCall.embeds).toHaveLength(1);

      const embedJson = editReplyCall.embeds[0].toJSON();
      expect(embedJson.title).toBe('TestBot settings · Index');
      // Navigation only: page labels, no setting values.
      expect(embedJson.fields ?? []).toHaveLength(0);
      expect(embedJson.description).toContain('**1.** Memory');
      expect(embedJson.description).toContain('**11.** ');
      expect(mockSessionManager.set.mock.calls.at(-1)?.[0].data.view).toBe('index');
    });

    it('jumping from the index to page 1 opens Memory with its 9 settings', async () => {
      const page = await openAndJump(0);
      const embedJson = page.embeds[0].toJSON();

      // D14 page 1 = Memory (9 settings); every remaining cascade and system
      // setting lives on a later page. The total page count is derived from
      // the cascade pages plus SYSTEM_GROUP_ORDER, so adding a system group
      // shifts it — assert the count, not a hand-maintained settings tally.
      expect(embedJson.title).toBe('TestBot settings · Memory');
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
      expect(embedJson.footer.text).toContain('Page 1/11 · Memory');
    });

    it('the index is one row: the jump select (no Close on paged dashboards)', async () => {
      const context = createMockContext();
      stub.getAdminSettings.mockResolvedValue(ok(mockSettings));

      await handleSettings(context);

      const editReplyCall = context.editReply.mock.calls[0][0];
      expect(editReplyCall.components).toHaveLength(1);
      const onlyRow = editReplyCall.components[0].toJSON();
      expect(onlyRow.components.map((c: { custom_id?: string }) => c.custom_id)).toEqual([
        'admin-settings::jump::global',
      ]);
    });

    it('every one of the 11 pages carries select + Prev / N/11 / Next / Index — the 3 cascade pages also carry Reset page, the 8 System pages do not', async () => {
      for (let pageIndex = 0; pageIndex < 11; pageIndex++) {
        vi.clearAllMocks();
        const page = await openAndJump(pageIndex);

        const isCascadePage = pageIndex < 3;
        expect(page.components).toHaveLength(isCascadePage ? 3 : 2);
        const labels = page.components[1]
          .toJSON()
          .components.map((c: { label?: string }) => c.label);
        expect(labels).toEqual(['Prev', `${pageIndex + 1}/11`, 'Next', 'Index']);
        if (isCascadePage) {
          const resetRow = page.components[2].toJSON().components;
          expect(resetRow).toHaveLength(1);
          expect(resetRow[0].label).toBe('Reset page');
        }
      }
    });

    it('should handle fetch failure gracefully', async () => {
      const context = createMockContext();
      stub.getAdminSettings.mockResolvedValue(makeErr(500, 'Settings service unavailable'));

      await handleSettings(context);

      // A 5xx now throws (nullOn404 contract) and the classifier surfaces the
      // gateway's own message instead of a hand-written generic.
      expect(context.editReply).toHaveBeenCalledWith({
        content: '❌ Settings service unavailable',
      });
    });

    it('should handle unexpected errors gracefully', async () => {
      const context = createMockContext();
      stub.getAdminSettings.mockRejectedValue(new Error('Network error'));

      await handleSettings(context);

      expect(context.editReply).toHaveBeenCalledWith({
        content: '❌ Failed to open the settings dashboard. Please try again.',
      });
    });

    it('should not respond again if already replied', async () => {
      const context = createMockContext();
      Object.defineProperty(context.interaction, 'replied', {
        get: () => true,
        configurable: true,
      });
      stub.getAdminSettings.mockRejectedValue(new Error('Network error'));

      await handleSettings(context);

      expect(context.editReply).not.toHaveBeenCalled();
    });
  });

  describe('isAdminSettingsInteraction', () => {
    it('should return true for admin settings custom IDs', () => {
      expect(isAdminSettingsInteraction('admin-settings::select::global')).toBe(true);
      expect(isAdminSettingsInteraction('admin-settings::set::global::maxMessages:auto')).toBe(
        true
      );
      expect(isAdminSettingsInteraction('admin-settings::back::global')).toBe(true);
      expect(isAdminSettingsInteraction('admin-settings::close::global')).toBe(true);
    });

    it('should return false for non-admin settings custom IDs', () => {
      expect(isAdminSettingsInteraction('channel-settings::select::chan-123')).toBe(false);
      expect(isAdminSettingsInteraction('character-settings::set::aurora')).toBe(false);
      expect(isAdminSettingsInteraction('admin::servers::list')).toBe(false);
    });

    it('should return false for empty custom ID', () => {
      expect(isAdminSettingsInteraction('')).toBe(false);
    });
  });

  describe('handleAdminSettingsButton', () => {
    it('should ignore non-admin-settings interactions', async () => {
      const interaction = createMockButtonInteraction(
        'channel-settings::set::chan-123::enabled:true'
      );

      await handleAdminSettingsButton(interaction);

      expect(interaction.deferUpdate).not.toHaveBeenCalled();
    });

    it('should handle API failure gracefully', async () => {
      const interaction = {
        customId: 'admin-settings::set::global::maxMessages:auto',
        user: { id: 'user-456' },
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
          entityId: 'global',
          data: {
            maxMessages: { localValue: 50, effectiveValue: 50, source: 'hardcoded' },
            maxAge: { localValue: 7200, effectiveValue: 7200, source: 'hardcoded' },
            maxImages: { localValue: 5, effectiveValue: 5, source: 'hardcoded' },
          },
          view: 'setting',
          activeSetting: 'maxMessages',
        },
      });

      stub.updateAdminSettings.mockResolvedValue(makeErr(403, 'Permission denied'));

      await handleAdminSettingsButton(interaction as unknown as ButtonInteraction);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Permission denied'),
        })
      );
      // On a failed update the cache must NOT be invalidated — the old values
      // are still authoritative.
      expect(invalidateAdminSettingsCacheMock).not.toHaveBeenCalled();
    });

    it('should handle unknown setting ID', async () => {
      const interaction = {
        customId: 'admin-settings::set::global::unknownSetting:value',
        user: { id: 'user-456' },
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
          entityId: 'global',
          data: {
            maxMessages: { localValue: 50, effectiveValue: 50, source: 'hardcoded' },
            maxAge: { localValue: 7200, effectiveValue: 7200, source: 'hardcoded' },
            maxImages: { localValue: 5, effectiveValue: 5, source: 'hardcoded' },
          },
          view: 'setting',
          activeSetting: 'unknownSetting',
        },
      });

      await handleAdminSettingsButton(interaction as unknown as ButtonInteraction);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Unknown setting'),
        })
      );
    });
  });

  describe('Reset page (admin has no Reset all)', () => {
    const memoryPageSession = () => ({
      data: {
        userId: 'user-456',
        entityId: 'global',
        entityName: 'Global Settings',
        data: {
          crossChannelHistoryEnabled: {
            localValue: true,
            hasLocalOverride: true,
            effectiveValue: true,
            source: 'admin',
            parentValue: false,
          },
          shareLtmAcrossPersonalities: {
            localValue: true,
            hasLocalOverride: true,
            effectiveValue: true,
            source: 'admin',
            parentValue: false,
          },
        },
        view: 'overview',
        page: 0,
      },
    });

    const buttonWithReset = (customId: string) =>
      ({
        customId,
        user: { id: 'user-456' },
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      }) as unknown as ButtonInteraction & {
        deferUpdate: ReturnType<typeof vi.fn>;
        editReply: ReturnType<typeof vi.fn>;
        followUp: ReturnType<typeof vi.fn>;
      };

    it("Reset page clears exactly the page's locally-set settings in one PATCH", async () => {
      mockSessionManager.get.mockReturnValue(memoryPageSession());
      const interaction = buttonWithReset('admin-settings::reset-confirm::global::page:memory');
      stub.updateAdminSettings.mockResolvedValue(ok({ ...mockSettings, configDefaults: null }));

      await handleAdminSettingsButton(interaction);

      expect(stub.updateAdminSettings).toHaveBeenCalledTimes(1);
      expect(stub.updateAdminSettings).toHaveBeenCalledWith({
        crossChannelHistoryEnabled: null,
        shareLtmAcrossPersonalities: null,
      });
      expect(invalidateAdminSettingsCacheMock).toHaveBeenCalledTimes(1);
      const rendered = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(rendered.title).toContain('Memory');
    });

    it('Reset page renders on exactly the three cascade pages, never on a System page', () => {
      const session: SettingsDashboardSession = {
        level: 'global',
        entityId: 'global',
        entityName: 'Global Settings',
        userId: 'user-456',
        messageId: 'msg-1',
        channelId: 'chan-1',
        lastActivityAt: new Date(),
        view: DashboardView.OVERVIEW,
        page: 0,
        data: {},
      };

      const pagesWithReset = (ADMIN_SETTINGS_CONFIG.pages ?? [])
        .map((page, pageIndex) => {
          const message = buildOverviewMessage(ADMIN_SETTINGS_CONFIG, {
            ...session,
            page: pageIndex,
          });
          const hasReset = message.components.some(row =>
            row
              .toJSON()
              .components.some(c => 'custom_id' in c && c.custom_id.includes('::reset::') === true)
          );
          return hasReset ? page.id : null;
        })
        .filter((id): id is string => id !== null);

      expect(pagesWithReset).toEqual(['memory', 'context-display', 'voice']);
    });

    it('the admin hub has no Reset all', async () => {
      const session: SettingsDashboardSession = {
        level: 'global',
        entityId: 'global',
        entityName: 'Global Settings',
        userId: 'user-456',
        messageId: 'msg-1',
        channelId: 'chan-1',
        lastActivityAt: new Date(),
        view: DashboardView.INDEX,
        page: 0,
        data: {},
      };
      const hub = buildIndexMessage(ADMIN_SETTINGS_CONFIG, session);
      expect(hub.components).toHaveLength(1);

      mockSessionManager.get.mockReturnValue({ data: session });
      const interaction = buttonWithReset('admin-settings::reset::global::all');

      await handleAdminSettingsButton(interaction);

      expect(stub.updateAdminSettings).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('out of date') })
      );
    });

    it('a forged Reset page on a System page answers the out-of-date notice', async () => {
      mockSessionManager.get.mockReturnValue(memoryPageSession());
      const interaction = buttonWithReset(
        'admin-settings::reset-confirm::global::page:system-extraction'
      );

      await handleAdminSettingsButton(interaction);

      expect(stub.updateAdminSettings).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('out of date') })
      );
    });
  });

  describe('handleAdminSettingsSelectMenu', () => {
    it('should ignore non-admin-settings interactions', async () => {
      const interaction = createMockSelectMenuInteraction(
        'channel-settings::select::chan-123',
        'enabled'
      );

      await handleAdminSettingsSelectMenu(interaction);

      expect(interaction.deferUpdate).not.toHaveBeenCalled();
    });
  });

  describe('handleAdminSettingsModal', () => {
    const createMockModalInteraction = (customId: string, inputValue: string) => ({
      customId,
      user: { id: 'user-456' },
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
        userId: 'user-456',
        entityId: 'global',
        data: {
          maxMessages: { localValue: 50, effectiveValue: 50, source: 'hardcoded' },
          maxAge: { localValue: 7200, effectiveValue: 7200, source: 'hardcoded' },
          maxImages: { localValue: 5, effectiveValue: 5, source: 'hardcoded' },
        },
        view: 'setting',
        activeSetting: settingId,
      },
    });

    it('should ignore non-admin-settings modal interactions', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::chan-123::enabled',
        '50'
      );

      await handleAdminSettingsModal(interaction as never);

      expect(interaction.reply).not.toHaveBeenCalled();
    });

    it('should update maxMessages setting', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxMessages',
        '75'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateAdminSettings.mockResolvedValue(
        ok({ ...mockSettings, configDefaults: { maxMessages: 75 } })
      );

      await handleAdminSettingsModal(interaction as never);

      expect(stub.updateAdminSettings).toHaveBeenCalledWith({ maxMessages: 75 });
      // Service-read cache is invalidated on a successful update so readers
      // (e.g. VoiceMessageProcessor) pick up the new defaults promptly.
      expect(invalidateAdminSettingsCacheMock).toHaveBeenCalled();
    });

    it('should update maxAge setting with duration string (2h)', async () => {
      const interaction = createMockModalInteraction('admin-settings::modal::global::maxAge', '2h');

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updateAdminSettings.mockResolvedValue(
        ok({ ...mockSettings, configDefaults: { maxAge: 7200 } })
      );

      await handleAdminSettingsModal(interaction as never);

      expect(stub.updateAdminSettings).toHaveBeenCalledWith({ maxAge: 7200 });
    });

    it('should update maxAge setting to "off" (disabled)', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxAge',
        'off'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updateAdminSettings.mockResolvedValue(
        ok({ ...mockSettings, configDefaults: { maxAge: null } })
      );

      await handleAdminSettingsModal(interaction as never);

      // "off" travels as the wire OFF sentinel (-1); the gateway persists it as
      // stored null (explicit terminal OFF) — distinct from auto/clear below.
      expect(stub.updateAdminSettings).toHaveBeenCalledWith({ maxAge: -1 });
    });

    it('should clear maxAge override when set to "auto"', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxAge',
        'auto'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updateAdminSettings.mockResolvedValue(ok({ ...mockSettings, configDefaults: null }));

      await handleAdminSettingsModal(interaction as never);

      // For global settings, auto means clear the override.
      expect(stub.updateAdminSettings).toHaveBeenCalledWith({ maxAge: null });
    });

    it('should update maxImages setting', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxImages',
        '10'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxImages'));
      stub.updateAdminSettings.mockResolvedValue(
        ok({ ...mockSettings, configDefaults: { maxImages: 10 } })
      );

      await handleAdminSettingsModal(interaction as never);

      expect(stub.updateAdminSettings).toHaveBeenCalledWith({ maxImages: 10 });
    });

    it('should clear maxImages override when set to "auto"', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxImages',
        'auto'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxImages'));
      stub.updateAdminSettings.mockResolvedValue(ok({ ...mockSettings, configDefaults: null }));

      await handleAdminSettingsModal(interaction as never);

      expect(stub.updateAdminSettings).toHaveBeenCalledWith({ maxImages: null });
    });

    it('should clear maxMessages override when set to "auto"', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxMessages',
        'auto'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateAdminSettings.mockResolvedValue(ok({ ...mockSettings, configDefaults: null }));

      await handleAdminSettingsModal(interaction as never);

      expect(stub.updateAdminSettings).toHaveBeenCalledWith({ maxMessages: null });
    });

    it('surfaces an update failure with a Try-again retry button (was silent pre-D15)', async () => {
      const interaction = createMockModalInteraction(
        'admin-settings::modal::global::maxMessages',
        '50'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateAdminSettings.mockRejectedValue(new Error('Network error'));

      await handleAdminSettingsModal(interaction as never);

      expect(stub.updateAdminSettings).toHaveBeenCalled();
      // The dashboard itself stays put...
      expect(interaction.editReply).not.toHaveBeenCalled();
      // ...and the failure is surfaced with the input-preserving retry affordance.
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('❌'),
          components: expect.any(Array),
        })
      );
    });
  });
});

describe('system-settings dispatch (mixed dashboard)', () => {
  let stub: ReturnType<typeof createStubClient>;

  const sessionWith = (settingId: string, extraData: Record<string, unknown> = {}) => ({
    data: {
      userId: 'user-456',
      entityId: 'global',
      data: {
        maxMessages: {
          localValue: 50,
          hasLocalOverride: true,
          effectiveValue: 50,
          source: 'admin',
        },
        extractionEnabled: {
          localValue: true,
          hasLocalOverride: true,
          effectiveValue: true,
          source: 'admin',
        },
        ...extraData,
      },
      view: 'setting',
      activeSetting: settingId,
    },
  });

  const buttonWithFollowUp = (customId: string) =>
    ({
      customId,
      user: { id: 'user-456' },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
      message: { id: 'message-123' },
    }) as unknown as ButtonInteraction & {
      deferUpdate: ReturnType<typeof vi.fn>;
      followUp: ReturnType<typeof vi.fn>;
    };

  beforeEach(() => {
    vi.clearAllMocks();
    stub = createStubClient();
    stub.getSystemSettings.mockResolvedValue(
      ok({
        systemSettings: { extractionEnabled: true },
        updatedAt: '2026-07-12T10:00:00.000Z',
      })
    );
    stub.updateSystemSettings.mockResolvedValue(
      ok({
        systemSettings: { extractionEnabled: false },
        updatedAt: '2026-07-12T10:00:01.000Z',
        warnings: [],
      })
    );
    clientsForMock.mockReturnValue({ ownerClient: asOwnerClient(stub) });
  });

  it('routes a system settingId to the system write path with a FRESH-READ concurrency token and single-key patch', async () => {
    mockSessionManager.get.mockReturnValue(sessionWith('extractionEnabled'));
    const interaction = buttonWithFollowUp('admin-settings::set::global::extractionEnabled:false');

    const { handleAdminSettingsButton } = await import('./settings.js');
    await handleAdminSettingsButton(interaction as never);

    // Seam assertion: fresh read for the token, then the envelope shape.
    expect(stub.getSystemSettings).toHaveBeenCalled();
    expect(stub.updateSystemSettings).toHaveBeenCalledWith({
      expectedUpdatedAt: '2026-07-12T10:00:00.000Z',
      patch: { extractionEnabled: false },
    });
    // The cascade route must NOT be touched by a system write.
    expect(stub.updateAdminSettings).not.toHaveBeenCalled();
  });

  it('routes a cascade settingId to the cascade path and preserves system entries in the refreshed map', async () => {
    mockSessionManager.get.mockReturnValue(sessionWith('maxMessages'));
    stub.updateAdminSettings.mockResolvedValue(
      ok({
        id: '550e8400-e29b-41d4-a716-446655440001',
        updatedBy: 'user-123',
        configDefaults: { maxMessages: 25 },
        createdAt: '2025-01-15T00:00:00.000Z',
        updatedAt: '2025-01-15T00:00:00.000Z',
      })
    );
    const interaction = buttonWithFollowUp('admin-settings::set::global::maxMessages:auto');

    const { handleAdminSettingsButton } = await import('./settings.js');
    await handleAdminSettingsButton(interaction as never);

    expect(stub.updateAdminSettings).toHaveBeenCalled();
    expect(stub.updateSystemSettings).not.toHaveBeenCalled();
    // The refreshed session map must keep the system entry (merge, not replace).
    const stored = mockSessionManager.set.mock.calls.at(-1)?.[0];
    expect(stored.data.data.extractionEnabled).toBeDefined();
    expect(stored.data.data.maxMessages).toBeDefined();
  });

  it('surfaces a 409 as the changed-underneath-you error', async () => {
    mockSessionManager.get.mockReturnValue(sessionWith('extractionEnabled'));
    stub.updateSystemSettings.mockResolvedValue(makeErr(409, 'updatedAt mismatch'));
    const interaction = buttonWithFollowUp('admin-settings::set::global::extractionEnabled:false');

    const { handleAdminSettingsButton } = await import('./settings.js');
    await handleAdminSettingsButton(interaction as never);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Settings changed underneath you'),
      })
    );
  });

  it('relays write warnings to the owner as an ephemeral notice', async () => {
    mockSessionManager.get.mockReturnValue(sessionWith('extractionEnabled'));
    stub.updateSystemSettings.mockResolvedValue(
      ok({
        systemSettings: { extractionEnabled: false },
        updatedAt: '2026-07-12T10:00:01.000Z',
        warnings: ['catalog unavailable — accepted unverified'],
      })
    );
    const interaction = buttonWithFollowUp('admin-settings::set::global::extractionEnabled:false');

    const { handleAdminSettingsButton } = await import('./settings.js');
    await handleAdminSettingsButton(interaction as never);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('catalog unavailable'),
      })
    );
  });
});
