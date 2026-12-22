/**
 * Tests for Channel Settings Dashboard
 *
 * Tests the interactive settings dashboard for the /channel settings subcommand
 * (which manages channel-tier cascade settings: context window, memory, display, voice).
 *
 * This command uses deferralMode: 'ephemeral' which means:
 * - Framework calls deferReply before execute()
 * - Execute receives a DeferredCommandContext (not raw interaction)
 * - Tests must mock the context, not the interaction directly
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import {
  CHANNEL_SETTINGS_CONFIG,
  handleChannelSettings,
  handleChannelSettingsButton,
  handleChannelSettingsModal,
  handleChannelSettingsSelectMenu,
  isChannelSettingsInteraction,
} from './settings.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';
import {
  EXTENDED_CONTEXT_SETTINGS,
  MEMORY_SETTINGS,
  DISPLAY_SETTINGS,
  VOICE_CASCADE_SETTINGS,
  buildCascadePages,
} from '../../utils/dashboard/settings/settingsConfig.js';

/**
 * Jump from the index to a page on the most recently stored session,
 * through the real router; returns that page's editReply payload.
 */
async function jumpTo(pageId: string) {
  const stored = mockSessionManager.set.mock.calls.at(-1)?.[0];
  mockSessionManager.get.mockReturnValue({ data: stored.data });
  const jump = {
    customId: 'channel-settings::jump::channel-123',
    user: { id: stored.data.userId },
    values: [pageId],
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
  await handleChannelSettingsSelectMenu(jump as never);
  return jump.editReply.mock.calls[0][0];
}

/**
 * Press Next on the dashboard the most recently stored session describes,
 * through the real router; returns the next page's editReply payload.
 */
async function pressNext(sessionManager: {
  set: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
}) {
  const stored = sessionManager.set.mock.calls.at(-1)?.[0];
  sessionManager.get.mockReturnValue({ data: stored.data });
  const next = {
    customId: 'channel-settings::page::channel-123::next',
    user: { id: stored.data.userId },
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
  await handleChannelSettingsButton(next as unknown as ButtonInteraction);
  return next.editReply.mock.calls[0][0];
}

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

const clientsForMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

// Mock gateway service calls - use vi.hoisted() for proper mock hoisting
const { mockGetChannelSettings, mockInvalidateChannelSettingsCache } = vi.hoisted(() => ({
  mockGetChannelSettings: vi.fn(),
  mockInvalidateChannelSettingsCache: vi.fn(),
}));

vi.mock('../../utils/gatewayServiceCalls.js', () => ({
  getChannelSettingsCached: mockGetChannelSettings,
  invalidateChannelSettingsCache: mockInvalidateChannelSettingsCache,
}));

// Mock the session manager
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

interface UserClientStub {
  getChannelConfigOverrides: ReturnType<typeof vi.fn>;
  updateChannelConfigOverrides: ReturnType<typeof vi.fn>;
  clearChannelConfigOverrides: ReturnType<typeof vi.fn>;
  resolveChannelCascade: ReturnType<typeof vi.fn>;
}

function createStub(): UserClientStub {
  return {
    getChannelConfigOverrides: vi.fn(),
    updateChannelConfigOverrides: vi.fn(),
    clearChannelConfigOverrides: vi.fn(),
    resolveChannelCascade: vi.fn(),
  };
}

/**
 * Default hardcoded-source resolved data shape used by most tests that
 * don't otherwise care about cascade values.
 */
function defaultResolvedData() {
  return {
    maxMessages: 50,
    maxAge: null,
    maxImages: 10,
    memoryScoreThreshold: 0.5,
    memoryLimit: 20,
    crossChannelHistoryEnabled: false,
    shareLtmAcrossPersonalities: false,
    footerStyle: 'compact',
    voiceResponseMode: 'always',
    voiceTranscriptionEnabled: true,
    sources: {
      maxMessages: 'hardcoded',
      maxAge: 'hardcoded',
      maxImages: 'hardcoded',
      memoryScoreThreshold: 'hardcoded',
      memoryLimit: 'hardcoded',
      crossChannelHistoryEnabled: 'hardcoded',
      shareLtmAcrossPersonalities: 'hardcoded',
      footerStyle: 'hardcoded',
      voiceResponseMode: 'hardcoded',
      voiceTranscriptionEnabled: 'hardcoded',
    },
    parentValues: {
      maxMessages: 50,
      maxAge: null,
      maxImages: 10,
      memoryScoreThreshold: 0.5,
      memoryLimit: 20,
      crossChannelHistoryEnabled: false,
      shareLtmAcrossPersonalities: false,
      footerStyle: 'compact',
      voiceResponseMode: 'always',
      voiceTranscriptionEnabled: true,
    },
  };
}

describe('Channel Settings Dashboard', () => {
  let stub: UserClientStub;

  const mockChannelSettings = {
    settings: {
      activatedPersonalityId: 'personality-123',
    },
    activatedPersonalityId: 'personality-123',
  };

  /**
   * Create a mock DeferredCommandContext for testing.
   * The context wraps the interaction and provides type-safe methods.
   *
   * Note: createSettingsDashboard uses interaction.editReply directly,
   * so we need to mock that on the interaction object.
   */
  const createMockContext = (hasPermission = true): DeferredCommandContext => {
    // Mock editReply that can be shared
    const mockEditReply = vi.fn().mockResolvedValue({ id: 'message-123' });

    // Mock the underlying interaction - createSettingsDashboard uses this
    // memberPermissions (channel-scoped, overwrite-aware) is the authority for
    // BOTH the open-time check and the per-click recheck — see settings.ts.
    const mockInteraction = {
      deferred: true,
      replied: false,
      editReply: mockEditReply,
      user: { id: '123456789' },
      client: { user: { username: 'TestBot' } },
      memberPermissions: { has: vi.fn().mockReturnValue(hasPermission) },
    };

    // Create mock context that mirrors DeferredCommandContext
    return {
      interaction: mockInteraction,
      user: { id: '123456789' },
      guild: null,
      // Present because a real guild context has it, but deliberately
      // permissive: if the open-time check ever regresses to this guild-wide
      // source, the permission test below fails instead of passing silently.
      member: {
        permissions: {
          has: vi.fn().mockReturnValue(true),
        },
      },
      channel: null,
      channelId: 'channel-123',
      guildId: 'guild-123',
      commandName: 'channel',
      isEphemeral: true,
      getOption: vi.fn(),
      getRequiredOption: vi.fn(),
      getSubcommand: () => 'settings',
      getSubcommandGroup: () => null,
      // Context's editReply also uses the shared mock for consistency
      editReply: mockEditReply,
      followUp: vi.fn(),
      deleteReply: vi.fn(),
    } as unknown as DeferredCommandContext;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });

    // Default: resolve endpoint returns hardcoded defaults
    stub.resolveChannelCascade.mockResolvedValue(makeOk(defaultResolvedData()));
    stub.getChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: null }));
    stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));
  });

  describe('handleChannelSettings', () => {
    it('should require Manage Messages permission', async () => {
      const context = createMockContext(false);

      await handleChannelSettings(context);

      expect(context.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Manage Messages'),
      });
    });

    it('should display settings dashboard embed with permission', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettings(context);

      expect(mockGetChannelSettings).toHaveBeenCalledWith('channel-123');
      // The channel-scoping contract is the load-bearing argument: the cascade
      // must resolve for THIS channel with the ACTIVATED personality.
      expect(stub.resolveChannelCascade).toHaveBeenCalledWith('channel-123', {
        personalityId: 'personality-123',
      });
      expect(context.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });

    it('renders IDENTICAL Current/Parent values for two moderators with different personal overrides', async () => {
      // Two different Discord users viewing the SAME channel. The stub
      // returns the same channel-scoped resolution regardless of who calls —
      // exactly the invariant the channel-scoped resolve endpoint enforces:
      // the dashboard never draws on the VIEWING moderator's own tiers.
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      const buildContextFor = (discordUserId: string): DeferredCommandContext => {
        const mockEditReply = vi.fn().mockResolvedValue({ id: `message-${discordUserId}` });
        const mockInteraction = {
          deferred: true,
          replied: false,
          editReply: mockEditReply,
          user: { id: discordUserId },
          memberPermissions: { has: vi.fn().mockReturnValue(true) },
          client: { user: { username: 'TestBot' } },
        };
        return {
          interaction: mockInteraction,
          user: { id: discordUserId },
          guild: null,
          member: { permissions: { has: vi.fn().mockReturnValue(true) } },
          channel: null,
          channelId: 'channel-123',
          guildId: 'guild-123',
          commandName: 'channel',
          isEphemeral: true,
          getOption: vi.fn(),
          getRequiredOption: vi.fn(),
          getSubcommand: () => 'settings',
          getSubcommandGroup: () => null,
          editReply: mockEditReply,
          followUp: vi.fn(),
          deleteReply: vi.fn(),
        } as unknown as DeferredCommandContext;
      };

      const moderatorA = buildContextFor('mod-a-111');
      const moderatorB = buildContextFor('mod-b-222');

      await handleChannelSettings(moderatorA);
      await handleChannelSettings(moderatorB);

      const fieldsFor = (context: DeferredCommandContext) => {
        const call = (context.editReply as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
          embeds: Array<{ toJSON: () => { fields: unknown } }>;
        };
        return call.embeds[0].toJSON().fields;
      };

      expect(fieldsFor(moderatorA)).toEqual(fieldsFor(moderatorB));
      // Both calls resolved through the same channel-scoped endpoint with the
      // same arguments — never a per-viewer resolution.
      expect(stub.resolveChannelCascade).toHaveBeenNthCalledWith(1, 'channel-123', {
        personalityId: 'personality-123',
      });
      expect(stub.resolveChannelCascade).toHaveBeenNthCalledWith(2, 'channel-123', {
        personalityId: 'personality-123',
      });
    });

    it('should include Channel Settings title in embed', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettings(context);

      const editReplyCall = (context.editReply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(editReplyCall.embeds).toHaveLength(1);

      const embedJson = editReplyCall.embeds[0].toJSON();
      // 3 concern pages meets the index-landing threshold (2+): opens on the index.
      expect(embedJson.title).toBe('Channel Settings · Index');
      expect(editReplyCall.components).toHaveLength(2);
      expect(editReplyCall.components[0].toJSON().components[0].custom_id).toBe(
        'channel-settings::jump::channel-123'
      );
      expect(editReplyCall.components[1].toJSON().components[0].label).toBe('Reset all');
    });

    it('opens on the index (jump select + Reset all), and every page renders select, Prev / N/3 / Next / Index, and its own Reset page row', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettings(context);

      const landingCall = (context.editReply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(landingCall.components).toHaveLength(2);
      expect(landingCall.components[0].toJSON().components[0].custom_id).toBe(
        'channel-settings::jump::channel-123'
      );
      expect(landingCall.components[1].toJSON().components[0].label).toBe('Reset all');

      const page1 = await jumpTo('memory');
      const pages = [
        page1,
        await pressNext(mockSessionManager),
        await pressNext(mockSessionManager),
      ];
      const pageIds = ['memory', 'context-display', 'voice'];
      pages.forEach((page, i) => {
        expect(page.components).toHaveLength(3);
        const navLabels = page.components[1]
          .toJSON()
          .components.map((c: { label?: string }) => c.label);
        expect(navLabels).toEqual(['Prev', `${i + 1}/3`, 'Next', 'Index']);
        const resetRow = page.components[2].toJSON().components;
        expect(resetRow).toHaveLength(1);
        expect(resetRow[0].custom_id).toBe(
          `channel-settings::reset::channel-123::page:${pageIds[i]}`
        );
        // The fixture (mockChannelSettings via defaultResolvedData) sets
        // nothing locally at the channel tier — Reset page starts disabled.
        expect(resetRow[0].disabled).toBe(true);
      });
    });

    it('should include channel mention in embed description', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettings(context);

      const editReplyCall = (context.editReply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const embedJson = editReplyCall.embeds[0].toJSON();

      expect(embedJson.description).toContain('<#channel-123>');
    });

    it('should include all 14 settings fields across its 3 pages (context & display + memory + voice)', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettings(context);

      const page1 = await jumpTo('memory');
      const page2 = await pressNext(mockSessionManager);
      const page3 = await pressNext(mockSessionManager);
      const pageEmbeds = [page1, page2, page3].map(p => p.embeds[0].toJSON());
      expect(pageEmbeds.map(e => e.title)).toEqual([
        'Channel Settings · Memory',
        'Channel Settings · Context & Display',
        'Channel Settings · Voice',
      ]);

      // Both context-limit and memory settings are shown at channel tier
      const fieldNames = pageEmbeds.flatMap(e => e.fields.map((f: { name: string }) => f.name));
      expect(fieldNames).toHaveLength(14);
      expect(fieldNames).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Recent messages to read'),
          expect.stringContaining('Oldest message to read'),
          expect.stringContaining('Images to look at'),
          expect.stringContaining('Read other channels'),
          expect.stringContaining('Replies from other channels'),
          expect.stringContaining('Messages from other channels'),
          expect.stringContaining('Older replies in this channel'),
          expect.stringContaining('Keep word for word'),
          expect.stringContaining('Share memories between characters'),
          expect.stringContaining("See each other's chat"),
          expect.stringContaining('How closely a memory must match'),
          expect.stringContaining('Memories per reply'),
          expect.stringContaining('Line under each reply'),
          expect.stringContaining('Spoken replies'),
        ])
      );
    });

    it('should handle no activated personality gracefully', async () => {
      const context = createMockContext(true);
      // Channel has no activated personality
      mockGetChannelSettings.mockResolvedValue({ settings: {} });

      await handleChannelSettings(context);

      // Still resolves through the channel-scoped endpoint — personalityId is
      // just undefined, never a fallback to a different client method.
      expect(stub.resolveChannelCascade).toHaveBeenCalledWith('channel-123', {
        personalityId: undefined,
      });

      // Should still display the dashboard
      expect(context.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });

    it('renders the channel own override correctly (Current AND Parent) when no personality activated', async () => {
      const context = createMockContext(true);
      // No character activated
      mockGetChannelSettings.mockResolvedValue({ settings: {} });
      // resolveChannelCascade already folds the channel tier into the
      // resolution — maxMessages resolves to the CHANNEL's own override (25),
      // sourced 'channel', with the tier it overrode (admin's 75) as parent.
      stub.resolveChannelCascade.mockResolvedValue(
        makeOk({
          maxMessages: 25,
          maxAge: null,
          maxImages: 10,
          memoryScoreThreshold: 0.5,
          memoryLimit: 20,
          crossChannelHistoryEnabled: false,
          shareLtmAcrossPersonalities: false,
          footerStyle: 'compact',
          voiceResponseMode: 'always',
          voiceTranscriptionEnabled: true,
          sources: {
            maxMessages: 'channel',
            maxAge: 'hardcoded',
            maxImages: 'hardcoded',
            memoryScoreThreshold: 'hardcoded',
            memoryLimit: 'hardcoded',
            crossChannelHistoryEnabled: 'hardcoded',
            shareLtmAcrossPersonalities: 'hardcoded',
            footerStyle: 'hardcoded',
            voiceResponseMode: 'hardcoded',
            voiceTranscriptionEnabled: 'hardcoded',
          },
          parentValues: {
            maxMessages: 75,
            maxAge: null,
            maxImages: 10,
            memoryScoreThreshold: 0.5,
            memoryLimit: 20,
            crossChannelHistoryEnabled: false,
            shareLtmAcrossPersonalities: false,
            footerStyle: 'compact',
            voiceResponseMode: 'always',
            voiceTranscriptionEnabled: true,
          },
        })
      );
      // Channel has its own local override of maxMessages — same value the
      // resolver already folded in above.
      stub.getChannelConfigOverrides.mockResolvedValue(
        makeOk({ configOverrides: { maxMessages: 25 } })
      );

      await handleChannelSettings(context);

      // Current value: the channel's own override (25), NOT the admin value
      // it outranks — this is the exact bug this dashboard fix closes.
      const storedSession = mockSessionManager.set.mock.calls[0][0] as {
        data: {
          data: { maxMessages: { effectiveValue: number; source: string; parentValue: number } };
        };
      };
      const maxMessages = storedSession.data.data.maxMessages;
      expect(maxMessages.effectiveValue).toBe(25);
      expect(maxMessages.source).toBe('channel');
      // Parent value: what maxMessages would resolve to with the channel's
      // own override removed — the admin tier it overrode.
      expect(maxMessages.parentValue).toBe(75);

      // Recent messages to read lives on page 2 (Context & Display); jump to it and match
      // its exact name — a substring match would also hit Messages from other channels.
      const embedJson = (await jumpTo('context-display')).embeds[0].toJSON();

      const maxMsgField = embedJson.fields.find(
        (f: { name: string }) => f.name === '💬 Recent messages to read'
      );
      expect(maxMsgField).toBeDefined();
      expect(maxMsgField.value).toContain('25');
      expect(maxMsgField.value).toContain('Set for this channel.');

      // Fields with no channel override still say who decided — the
      // channel-scoped resolve changes which tiers feed the value, not how an
      // un-overridden field renders.
      const maxImgField = embedJson.fields.find((f: { name: string }) =>
        f.name.includes('Images to look at')
      );
      expect(maxImgField).toBeDefined();
      expect(maxImgField.value).toContain('Built-in default.');

      // Info note about no personality activated — carried by the opening
      // render (the command builds a note-bearing config variant per open).
      const openedJson = (
        context.editReply as ReturnType<typeof vi.fn>
      ).mock.calls[0][0].embeds[0].toJSON();
      expect(openedJson.description).toContain('No character activated');
    });

    it('should use fallback values when resolve endpoint fails', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);
      // Resolve endpoint returns error
      stub.resolveChannelCascade.mockResolvedValue(makeErr(404, 'Not found'));
      stub.getChannelConfigOverrides.mockResolvedValue(makeErr(404, 'Not found'));

      await handleChannelSettings(context);

      // Should still display the dashboard with fallback data
      expect(context.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
        })
      );
    });

    it('should handle unexpected errors gracefully', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockRejectedValue(new Error('Network error'));

      await handleChannelSettings(context);

      expect(context.editReply).toHaveBeenCalledWith({
        content: '❌ Failed to open the context settings dashboard. Please try again.',
      });
    });

    it('should not respond again if already replied', async () => {
      const context = createMockContext(true);
      // The interaction's `replied` property is checked in the error handler
      Object.defineProperty(context.interaction, 'replied', {
        get: () => true,
        configurable: true,
      });
      mockGetChannelSettings.mockRejectedValue(new Error('Network error'));

      await handleChannelSettings(context);

      // editReply should not be called when interaction.replied is true
      expect(context.editReply).not.toHaveBeenCalled();
    });
  });

  describe('TASK-1080: the No character activated note survives navigation', () => {
    /** Drive one router handler from the session the previous step stored — the pressNext pattern, generalized to any handler/customId/extra. */
    async function driveInteraction(
      handler: (interaction: never) => Promise<void>,
      customId: string,
      extra: Record<string, unknown> = {}
    ) {
      const stored = mockSessionManager.set.mock.calls.at(-1)?.[0];
      mockSessionManager.get.mockReturnValue({ data: stored.data });
      const interaction = {
        customId,
        user: { id: stored.data.userId },
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
        ...extra,
      };
      await handler(interaction as never);
      return interaction.editReply.mock.calls[0][0];
    }

    it('keeps the No character activated note on every overview and hub render (open on hub, jump to page 1, Next to page 2, drill in and Back, Index)', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue({ settings: {} });

      await handleChannelSettings(context);

      // Opening render is the hub (index view).
      const hub = (context.editReply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(hub.embeds[0].toJSON().description).toContain('No character activated');

      // Jump from the hub to page 1 (Memory overview), then Next to page 2.
      const page1 = await jumpTo('memory');
      expect(page1.embeds[0].toJSON().description).toContain('No character activated');

      const page2 = await pressNext(mockSessionManager);
      expect(page2.embeds[0].toJSON().description).toContain('No character activated');

      // Drill into a setting on page 2 (Context & Display holds maxMessages).
      // The drill-down (setting view) is NOT a note-bearing view — assert only
      // that the drill worked, not on its description.
      const drilled = await driveInteraction(
        handleChannelSettingsSelectMenu,
        'channel-settings::select::channel-123',
        { values: ['maxMessages'] }
      );
      expect(drilled.embeds[0].toJSON().title).toContain('Recent messages to read');

      const backRender = await driveInteraction(
        handleChannelSettingsButton,
        'channel-settings::back::channel-123'
      );
      expect(backRender.embeds[0].toJSON().description).toContain('No character activated');

      const indexRender = await driveInteraction(
        handleChannelSettingsButton,
        'channel-settings::index::channel-123'
      );
      expect(indexRender.embeds[0].toJSON().description).toContain('No character activated');
    });

    it('never shows the note when a character is activated (open on hub, jump to page 1, and Next to page 2)', async () => {
      const context = createMockContext(true);
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettings(context);

      const hub = (context.editReply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(hub.embeds[0].toJSON().description).not.toContain('No character activated');

      const page1 = await jumpTo('memory');
      expect(page1.embeds[0].toJSON().description).not.toContain('No character activated');

      const page2 = await pressNext(mockSessionManager);
      expect(page2.embeds[0].toJSON().description).not.toContain('No character activated');
    });
  });

  describe('concern-page split (flat → Memory · Context & Display · Voice)', () => {
    // The pre-split flat list. The split regroups these; it adds and drops none.
    const PRE_SPLIT_IDS = [
      ...EXTENDED_CONTEXT_SETTINGS,
      ...MEMORY_SETTINGS,
      ...DISPLAY_SETTINGS,
      ...VOICE_CASCADE_SETTINGS,
    ].map(s => s.id);
    const CASCADE_TIER = buildCascadePages(VOICE_CASCADE_SETTINGS);

    it('keeps the settings set identical to the pre-split flat list', () => {
      const ids = CHANNEL_SETTINGS_CONFIG.settings.map(s => s.id);
      expect([...ids].sort()).toEqual([...PRE_SPLIT_IDS].sort());
      expect(ids).toEqual(CASCADE_TIER.settings.map(s => s.id));
    });

    it("uses the cascade tiers' concern pages, every setting on exactly one page", () => {
      expect(CHANNEL_SETTINGS_CONFIG.pages).toEqual(CASCADE_TIER.pages);
      expect(CHANNEL_SETTINGS_CONFIG.pages?.map(p => p.label)).toEqual([
        'Memory',
        'Context & Display',
        'Voice',
      ]);
      const paged = (CHANNEL_SETTINGS_CONFIG.pages ?? []).flatMap(p => p.settingIds);
      expect([...paged].sort()).toEqual([...PRE_SPLIT_IDS].sort());
    });

    it('opts into Reset all via the legacy scope-less-reset alias, with no resetButton key', () => {
      expect(CHANNEL_SETTINGS_CONFIG.resetAll).toBe(true);
      expect(CHANNEL_SETTINGS_CONFIG.legacyBareResetMeansAll).toBe(true);
      expect(CHANNEL_SETTINGS_CONFIG).not.toHaveProperty('resetButton');
    });

    it('marks opt-in sharing settings disableOnly on channel settings (and leaves shareHistoryAcrossPersonalities unaffected)', () => {
      const channelCrossChannel = CHANNEL_SETTINGS_CONFIG.settings.find(
        s => s.id === 'crossChannelHistoryEnabled'
      );
      const channelShareLtm = CHANNEL_SETTINGS_CONFIG.settings.find(
        s => s.id === 'shareLtmAcrossPersonalities'
      );
      const channelShareHistory = CHANNEL_SETTINGS_CONFIG.settings.find(
        s => s.id === 'shareHistoryAcrossPersonalities'
      );

      expect(channelCrossChannel?.disableOnly).toBe(true);
      expect(channelCrossChannel?.helpText).toContain(
        'Only each person can turn this on for themselves. Here you can turn it off or use the default.'
      );
      expect(channelShareLtm?.disableOnly).toBe(true);
      expect(channelShareLtm?.helpText).toContain(
        'Only each person can turn this on for themselves. Here you can turn it off or use the default.'
      );
      expect(channelShareHistory?.disableOnly).toBeUndefined();
    });
  });

  describe('isChannelSettingsInteraction', () => {
    it('should return true for channel settings custom IDs', () => {
      expect(isChannelSettingsInteraction('channel-settings::select::chan-123')).toBe(true);
      expect(
        isChannelSettingsInteraction('channel-settings::set::chan-123::maxMessages:auto')
      ).toBe(true);
      expect(isChannelSettingsInteraction('channel-settings::back::chan-123')).toBe(true);
      expect(isChannelSettingsInteraction('channel-settings::close::chan-123')).toBe(true);
    });

    it('should return false for non-channel-settings custom IDs', () => {
      expect(isChannelSettingsInteraction('character-settings::select::aurora')).toBe(false);
      expect(isChannelSettingsInteraction('admin-settings::set::global')).toBe(false);
      // channel::list is channel list pagination, not settings
      expect(isChannelSettingsInteraction('channel::list::1::date')).toBe(false);
    });

    it('should return false for empty custom ID', () => {
      expect(isChannelSettingsInteraction('')).toBe(false);
    });
  });

  describe('handleChannelSettingsButton', () => {
    // `permitted` mirrors a real guild interaction's memberPermissions: the
    // mutation handlers re-check Manage Messages on every click, so a fixture
    // omitting it would read as a demoted moderator and deny everything.
    const createButtonInteraction = (customId: string, permitted = true) => ({
      customId,
      user: { id: '123456789' },
      memberPermissions: { has: vi.fn().mockReturnValue(permitted) },
      reply: vi.fn(),
      update: vi.fn(),
      showModal: vi.fn(),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    });

    const settingViewSession = () => ({
      data: {
        userId: '123456789',
        entityId: 'channel-123',
        entityName: '<#channel-123>',
        data: {
          maxMessages: { localValue: null, effectiveValue: 50, source: 'admin' },
          maxAge: { localValue: null, effectiveValue: 7200, source: 'admin' },
          maxImages: { localValue: null, effectiveValue: 5, source: 'admin' },
        },
        view: 'setting',
        activeSetting: 'maxMessages',
      },
    });

    it('binds the channelId end-to-end: a set click updates THAT channel and re-renders', async () => {
      // The happy path through the real factory chain — the channelId from the
      // customId must be the one crossing the seam into the gateway client.
      const interaction = createButtonInteraction(
        'channel-settings::set::channel-123::maxMessages:auto'
      );
      mockSessionManager.get.mockReturnValue(settingViewSession());
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith(
        'channel-123',
        expect.any(Object)
      );
      expect(mockInvalidateChannelSettingsCache).toHaveBeenCalledWith('channel-123');
      // Fresh data refetched and the dashboard re-rendered.
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ embeds: expect.any(Array), components: expect.any(Array) })
      );
      expect(interaction.followUp).not.toHaveBeenCalled();
    });

    it('surfaces the generic message when the update THROWS (catch branch)', async () => {
      const interaction = createButtonInteraction(
        'channel-settings::set::channel-123::maxMessages:auto'
      );
      mockSessionManager.get.mockReturnValue(settingViewSession());
      stub.updateChannelConfigOverrides.mockRejectedValue(new Error('network down'));

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('unexpected error, please try again'),
        })
      );
    });

    // Reset page / Reset all: minimal fixture sessions carrying only the
    // hasLocalOverride:true entries a test cares about — a setting id absent
    // from session.data reads as not-locally-set (formatSettingValue renders
    // a placeholder for it, never a crash).
    const resetSession = (
      data: Record<string, unknown> = {},
      overrides: Record<string, unknown> = {}
    ) => ({
      data: {
        userId: '123456789',
        entityId: 'channel-123',
        entityName: '<#channel-123>',
        data,
        view: 'overview',
        page: 0,
        ...overrides,
      },
    });

    const localOverride = (localValue: unknown, effectiveValue: unknown = localValue) => ({
      localValue,
      hasLocalOverride: true,
      effectiveValue,
      source: 'channel',
      parentValue: null,
    });

    it('a pre-scope reset with no extra opens the Reset all confirm', async () => {
      const interaction = createButtonInteraction('channel-settings::reset::channel-123');
      mockSessionManager.get.mockReturnValue(
        resetSession({ crossChannelHistoryEnabled: localOverride(true) })
      );

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(stub.updateChannelConfigOverrides).not.toHaveBeenCalled();
      const call = interaction.editReply.mock.calls[0][0] as {
        components: Array<{ toJSON: () => { components: Array<{ custom_id: string }> } }>;
      };
      expect(call.components[0].toJSON().components.map(b => b.custom_id)).toEqual([
        'channel-settings::reset-cancel::channel-123::all',
        'channel-settings::reset-confirm::channel-123::all',
      ]);
    });

    it('a revoked Manage Messages blocks Reset page and Reset all', async () => {
      for (const extra of ['page:memory', 'all']) {
        const interaction = createButtonInteraction(
          `channel-settings::reset-confirm::channel-123::${extra}`,
          false
        );
        mockSessionManager.get.mockReturnValue(
          resetSession({ crossChannelHistoryEnabled: localOverride(true) })
        );

        await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

        expect(stub.updateChannelConfigOverrides).not.toHaveBeenCalled();
        expect(interaction.followUp).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining('Manage Messages') })
        );
      }
    });

    it('a set click is REFUSED when Manage Messages was revoked mid-session', async () => {
      const interaction = createButtonInteraction(
        'channel-settings::set::channel-123::maxMessages:auto',
        false
      );
      mockSessionManager.get.mockReturnValue(settingViewSession());

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(stub.updateChannelConfigOverrides).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Manage Messages') })
      );
    });

    it("Reset page clears exactly the page's locally-set settings in one PATCH", async () => {
      const interaction = createButtonInteraction(
        'channel-settings::reset-confirm::channel-123::page:memory'
      );
      mockSessionManager.get.mockReturnValue(
        resetSession({
          crossChannelHistoryEnabled: localOverride(true),
          shareLtmAcrossPersonalities: localOverride(true),
        })
      );
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledTimes(1);
      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith('channel-123', {
        crossChannelHistoryEnabled: null,
        shareLtmAcrossPersonalities: null,
      });
      expect(mockInvalidateChannelSettingsCache).toHaveBeenCalledTimes(1);
      expect(stub.clearChannelConfigOverrides).not.toHaveBeenCalled();
    });

    it('Reset all clears every locally-set setting across pages in one PATCH', async () => {
      const interaction = createButtonInteraction(
        'channel-settings::reset-confirm::channel-123::all'
      );
      mockSessionManager.get.mockReturnValue(
        resetSession({
          crossChannelHistoryEnabled: localOverride(true),
          maxMessages: localOverride(25),
          // Not on the channel dashboard's setting list — must NOT reach the body.
          voiceTranscriptionEnabled: localOverride(false),
        })
      );
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledTimes(1);
      const body = stub.updateChannelConfigOverrides.mock.calls[0][1] as Record<string, unknown>;
      expect(body).toEqual({ crossChannelHistoryEnabled: null, maxMessages: null });
      expect(body).not.toHaveProperty('voiceTranscriptionEnabled');
      expect(mockInvalidateChannelSettingsCache).toHaveBeenCalledTimes(1);
      expect(stub.clearChannelConfigOverrides).not.toHaveBeenCalled();
    });

    it('a pre-scope reset-confirm with no extra clears every locally-set setting and lands on the hub', async () => {
      const interaction = createButtonInteraction('channel-settings::reset-confirm::channel-123');
      mockSessionManager.get.mockReturnValue(
        resetSession({
          crossChannelHistoryEnabled: localOverride(true),
          maxMessages: localOverride(25),
        })
      );
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith('channel-123', {
        crossChannelHistoryEnabled: null,
        maxMessages: null,
      });
      const rendered = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(rendered.title).toBe('Channel Settings · Index');
    });

    it('reset-confirm failure notifies ephemerally without touching the dashboard', async () => {
      const interaction = createButtonInteraction(
        'channel-settings::reset-confirm::channel-123::page:memory'
      );
      mockSessionManager.get.mockReturnValue(
        resetSession({ crossChannelHistoryEnabled: localOverride(true) })
      );
      stub.updateChannelConfigOverrides.mockResolvedValue(makeErr(500, 'Server error'));

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Server error') })
      );
      expect(interaction.editReply).not.toHaveBeenCalled();
    });

    it('should handle API failure gracefully', async () => {
      const interaction = {
        customId: 'channel-settings::set::channel-123::maxMessages:auto',
        user: { id: '123456789' },
        memberPermissions: { has: vi.fn().mockReturnValue(true) },
        reply: vi.fn(),
        update: vi.fn(),
        showModal: vi.fn(),
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      };

      mockSessionManager.get.mockReturnValue({
        data: {
          // Ownership keys on session.userId (SettingsSession), which must match
          // interaction.user.id for the handler to proceed past the owner guard.
          userId: '123456789',
          entityId: 'channel-123',
          data: {
            maxMessages: { localValue: null, effectiveValue: 50, source: 'admin' },
            maxAge: { localValue: null, effectiveValue: 7200, source: 'admin' },
            maxImages: { localValue: null, effectiveValue: 5, source: 'admin' },
          },
          view: 'setting',
          activeSetting: 'maxMessages',
        },
      });

      stub.updateChannelConfigOverrides.mockResolvedValue(makeErr(500, 'Server error'));

      await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

      // Post-defer: a failed update surfaces via followUp (the router already acked).
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Server error'),
        })
      );
      expect(interaction.update).not.toHaveBeenCalled();
    });

    it.each(['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities'])(
      'rejects enabling %s via :true button ephemerally without calling gateway',
      async settingId => {
        const interaction = createButtonInteraction(
          `channel-settings::set::channel-123::${settingId}:true`
        );
        mockSessionManager.get.mockReturnValue(settingViewSession());

        await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

        expect(stub.updateChannelConfigOverrides).not.toHaveBeenCalled();
        expect(interaction.followUp).toHaveBeenCalledWith({
          content:
            'Only each person can turn this on for themselves. Here you can turn it off or use the default.',
          flags: MessageFlags.Ephemeral,
        });
      }
    );

    it.each(['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities'])(
      'accepts disabling %s via :false button at channel tier',
      async settingId => {
        const interaction = createButtonInteraction(
          `channel-settings::set::channel-123::${settingId}:false`
        );
        mockSessionManager.get.mockReturnValue(settingViewSession());
        mockGetChannelSettings.mockResolvedValue(mockChannelSettings);
        stub.updateChannelConfigOverrides.mockResolvedValue(
          makeOk({ configOverrides: { [settingId]: false } })
        );

        await handleChannelSettingsButton(interaction as unknown as ButtonInteraction);

        expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith('channel-123', {
          [settingId]: false,
        });
        expect(interaction.followUp).not.toHaveBeenCalled();
      }
    );
  });

  describe('handleChannelSettingsModal', () => {
    const createMockModalInteraction = (
      customId: string,
      inputValue: string,
      permitted = true
    ) => ({
      customId,
      user: { id: '123456789' },
      // Modal submits route through the same update handler, so they get the
      // same Manage Messages recheck.
      memberPermissions: { has: vi.fn().mockReturnValue(permitted) },
      fields: {
        getTextInputValue: vi.fn().mockReturnValue(inputValue),
      },
      reply: vi.fn(),
      update: vi.fn(),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn(),
      followUp: vi.fn().mockResolvedValue(undefined),
    });

    const createSessionWithSetting = (settingId: string) => ({
      data: {
        user: {
          discordId: '123456789',
          username: 'testuser',
          displayName: 'testuser',
        },
        entityId: 'channel-123',
        data: {
          maxMessages: { localValue: null, effectiveValue: 50, source: 'admin' },
          maxAge: { localValue: null, effectiveValue: 7200, source: 'admin' },
          maxImages: { localValue: null, effectiveValue: 5, source: 'admin' },
        },
        view: 'setting',
        activeSetting: settingId,
      },
    });

    it('should update maxMessages setting via config-overrides endpoint', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxMessages',
        '75'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettingsModal(interaction as never);

      // Should use the typed userClient method with channelId + flat body
      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith('channel-123', {
        maxMessages: 75,
      });
    });

    it('should update maxAge setting with duration string (2h)', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxAge',
        '2h'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettingsModal(interaction as never);

      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith('channel-123', {
        maxAge: 7200,
      });
    });

    it('a modal submit is REFUSED when Manage Messages was revoked mid-session', async () => {
      // The modal path shares createUpdateHandler's closure with the buttons,
      // so it inherits the recheck — pinned here so a future modal-specific
      // wiring change cannot quietly bypass it.
      // '2h', not raw seconds: maxAge parses as a duration string, and an
      // invalid value is rejected by client-side validation BEFORE the update
      // handler runs — which would make this test pass/fail for the wrong reason.
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxAge',
        '2h',
        false
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));

      await handleChannelSettingsModal(interaction as never);

      expect(stub.updateChannelConfigOverrides).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Manage Messages') })
      );
    });

    it('should update maxAge setting to "off" (disabled)', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxAge',
        'off'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettingsModal(interaction as never);

      // "off" maps to -1 in the modal and travels as the wire OFF sentinel — the
      // gateway persists it as stored null (explicit terminal OFF, not a clear).
      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith('channel-123', {
        maxAge: -1,
      });
    });

    it('should update maxImages setting', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxImages',
        '10'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxImages'));
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettingsModal(interaction as never);

      expect(stub.updateChannelConfigOverrides).toHaveBeenCalledWith('channel-123', {
        maxImages: 10,
      });
    });

    it('should invalidate cache after successful update', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxMessages',
        '50'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateChannelConfigOverrides.mockResolvedValue(makeOk({ configOverrides: {} }));
      mockGetChannelSettings.mockResolvedValue(mockChannelSettings);

      await handleChannelSettingsModal(interaction as never);

      expect(mockInvalidateChannelSettingsCache).toHaveBeenCalledWith('channel-123');
    });

    it('should handle network error gracefully', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxMessages',
        '50'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updateChannelConfigOverrides.mockRejectedValue(new Error('Network error'));

      await handleChannelSettingsModal(interaction as never);

      // When update fails, handler returns early - verify interaction.editReply wasn't called
      expect(interaction.editReply).not.toHaveBeenCalled();
    });

    it('should handle API error response gracefully', async () => {
      const interaction = createMockModalInteraction(
        'channel-settings::modal::channel-123::maxMessages',
        '50'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      // PATCH returns error
      stub.updateChannelConfigOverrides.mockResolvedValue(makeErr(400, 'Validation failed'));

      await handleChannelSettingsModal(interaction as never);

      // Cache should NOT be invalidated on failure
      expect(mockInvalidateChannelSettingsCache).not.toHaveBeenCalled();
    });
  });
});
