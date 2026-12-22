/**
 * Tests for Character Settings Dashboard
 *
 * Tests the interactive settings dashboard for character settings.
 * Uses cascade config overrides via /user/config-overrides/ endpoints.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import {
  CHARACTER_SETTINGS_CONFIG,
  handleSettings,
  handleCharacterSettingsButton,
  handleCharacterSettingsModal,
  handleCharacterSettingsSelectMenu,
  isCharacterSettingsInteraction,
} from './settings.js';
import { CHARACTER_OVERRIDES_CONFIG } from './overrides.js';
import { ADMIN_SETTINGS_CONFIG } from '../admin/settings.js';
import type { EnvConfig } from '@tzurot/common-types/config/config';
import type { ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import {
  EXTENDED_CONTEXT_SETTINGS,
  MEMORY_SETTINGS,
  DISPLAY_SETTINGS,
  VOICE_CASCADE_SETTINGS,
} from '../../utils/dashboard/settings/settingsConfig.js';
import { buildCascadePages } from '../../utils/dashboard/settings/settingsTopicPages.js';
import { buildSettingsCustomId } from '../../utils/dashboard/settings/types.js';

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

interface StubUserClient {
  getPersonality: ReturnType<typeof vi.fn>;
  resolvePersonalityCascade: ReturnType<typeof vi.fn>;
  updatePersonalityConfigDefaults: ReturnType<typeof vi.fn>;
}

const stub: StubUserClient = {
  getPersonality: vi.fn(),
  resolvePersonalityCascade: vi.fn(),
  updatePersonalityConfigDefaults: vi.fn(),
};

// `handleSettings` (entry) calls `getPersonality` + `resolvePersonalityCascade`
// via `clientsFor`. Button/modal handlers funnel through `settingsUpdateFactory`,
// which now also uses `clientsFor` to call `updatePersonalityConfigDefaults` +
// `resolvePersonalityCascade`. Single transport mocked.
vi.mock('../../utils/gatewayClients.js', () => ({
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

vi.mock('../../utils/dashboard/SessionManager.js', () => ({
  getSessionManager: vi.fn(() => mockSessionManager),
  DashboardSessionManager: {
    getInstance: vi.fn(() => mockSessionManager),
  },
}));

describe('Character Settings Dashboard', () => {
  const mockPersonality = {
    personality: {
      id: 'personality-123',
      name: 'Aurora',
      slug: 'aurora',
      ownerId: 'user-456',
    },
  };

  const mockResolvedOverrides: ResolvedConfigOverrides = {
    maxMessages: 50,
    maxAge: 7200,
    maxImages: 5,
    memoryScoreThreshold: 0.5,
    memoryLimit: 20,
    crossChannelHistoryEnabled: false,
    crossChannelRenderMode: 'both',
    crossChannelMaxMessages: null,
    sameChannelRenderMode: 'both',
    sameChannelVerbatimExchanges: 10,
    shareLtmAcrossPersonalities: false,
    footerStyle: 'compact',
    voiceResponseMode: 'always' as const,
    voiceTranscriptionEnabled: true,
    shareHistoryAcrossPersonalities: 'always' as const,
    sources: {
      maxMessages: 'personality',
      maxAge: 'personality',
      maxImages: 'personality',
      memoryScoreThreshold: 'personality',
      memoryLimit: 'personality',
      crossChannelHistoryEnabled: 'personality',
      crossChannelRenderMode: 'personality',
      crossChannelMaxMessages: 'personality',
      sameChannelRenderMode: 'personality',
      sameChannelVerbatimExchanges: 'personality',
      shareLtmAcrossPersonalities: 'personality',
      footerStyle: 'hardcoded',
      voiceResponseMode: 'hardcoded' as const,
      voiceTranscriptionEnabled: 'hardcoded' as const,
      shareHistoryAcrossPersonalities: 'hardcoded' as const,
    },
    parentValues: {
      maxMessages: 50,
      maxAge: null,
      maxImages: 10,
      memoryScoreThreshold: 0.5,
      memoryLimit: 20,
      crossChannelHistoryEnabled: false,
      crossChannelRenderMode: 'both',
      crossChannelMaxMessages: null,
      sameChannelRenderMode: 'both',
      sameChannelVerbatimExchanges: 10,
      shareLtmAcrossPersonalities: false,
      footerStyle: 'compact',
      voiceResponseMode: 'always',
      voiceTranscriptionEnabled: true,
      shareHistoryAcrossPersonalities: 'always',
    },
  };

  const mockConfig: EnvConfig = {} as EnvConfig;

  const createMockContext = (): Parameters<typeof handleSettings>[0] & {
    editReply: ReturnType<typeof vi.fn>;
    interaction: {
      deferred: boolean;
      replied: boolean;
      channelId: string;
      editReply: ReturnType<typeof vi.fn>;
      options: {
        getString: ReturnType<typeof vi.fn>;
      };
    };
  } => {
    const mockEditReply = vi.fn().mockResolvedValue({ id: 'message-123' });
    return {
      interaction: {
        options: {
          getString: vi.fn().mockReturnValue('aurora'),
        },
        channelId: 'channel-789',
        deferred: true,
        replied: false,
        editReply: mockEditReply,
        client: { user: { username: 'TestBot' } },
      },
      user: { id: 'user-456', username: 'testuser' },
      editReply: mockEditReply,
    } as unknown as Parameters<typeof handleSettings>[0] & {
      editReply: ReturnType<typeof vi.fn>;
      interaction: {
        deferred: boolean;
        replied: boolean;
        channelId: string;
        editReply: ReturnType<typeof vi.fn>;
        options: {
          getString: ReturnType<typeof vi.fn>;
        };
      };
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    stub.getPersonality.mockReset();
    stub.resolvePersonalityCascade.mockReset();
    stub.updatePersonalityConfigDefaults.mockReset();
  });

  describe('handleSettings', () => {
    async function jumpTo(pageId: string) {
      const stored = mockSessionManager.set.mock.calls.at(-1)?.[0];
      mockSessionManager.get.mockReturnValue({ data: stored.data });
      const jump = {
        customId: 'character-settings::jump::personality-123',
        user: { id: stored.data.userId },
        values: [pageId],
        deferUpdate: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      };
      await handleCharacterSettingsSelectMenu(jump as never);
      return jump.editReply.mock.calls[0][0];
    }

    it('should display settings dashboard embed', async () => {
      const context = createMockContext();
      stub.getPersonality.mockResolvedValue({ ok: true, data: mockPersonality });
      stub.resolvePersonalityCascade.mockResolvedValue({ ok: true, data: mockResolvedOverrides });

      await handleSettings(context, mockConfig);

      expect(stub.getPersonality).toHaveBeenCalledWith('aurora');
      expect(stub.resolvePersonalityCascade).toHaveBeenCalledWith('personality-123');
      expect(context.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: expect.any(Array),
          components: expect.any(Array),
        })
      );
    });

    it('should include Character Settings title in embed', async () => {
      const context = createMockContext();
      stub.getPersonality.mockResolvedValue({ ok: true, data: mockPersonality });
      stub.resolvePersonalityCascade.mockResolvedValue({ ok: true, data: mockResolvedOverrides });

      await handleSettings(context, mockConfig);

      const editReplyCall = context.editReply.mock.calls[0][0];
      expect(editReplyCall.embeds).toHaveLength(1);

      const embedJson = editReplyCall.embeds[0].toJSON();
      // 4 topic pages meets the index-landing threshold (2+): opens on the index.
      expect(embedJson.title).toBe('Character Settings');
    });

    it('should include character name in embed description', async () => {
      const context = createMockContext();
      stub.getPersonality.mockResolvedValue({ ok: true, data: mockPersonality });
      stub.resolvePersonalityCascade.mockResolvedValue({ ok: true, data: mockResolvedOverrides });

      await handleSettings(context, mockConfig);

      const editReplyCall = context.editReply.mock.calls[0][0];
      const embedJson = editReplyCall.embeds[0].toJSON();

      expect(embedJson.description).toContain('Aurora');
    });

    it('opens on the index (jump select + Reset all), and jumping to page 1 (Chat history, 8 settings) renders a Back row to the home page', async () => {
      const context = createMockContext();
      stub.getPersonality.mockResolvedValue({ ok: true, data: mockPersonality });
      stub.resolvePersonalityCascade.mockResolvedValue({ ok: true, data: mockResolvedOverrides });

      await handleSettings(context, mockConfig);

      const landingCall = context.editReply.mock.calls[0][0];
      expect(landingCall.embeds[0].toJSON().title).toBe('Character Settings');
      expect(landingCall.embeds[0].toJSON().fields ?? []).toHaveLength(0);
      expect(landingCall.components).toHaveLength(2);
      expect(landingCall.components[0].toJSON().components[0].custom_id).toBe(
        'character-settings::jump::personality-123'
      );
      expect(landingCall.components[1].toJSON().components[0].label).toBe('Reset all');

      const page1Call = await jumpTo('history');
      const embedJson = page1Call.embeds[0].toJSON();
      expect(embedJson.title).toBe('💬 Chat history · Character Settings');
      expect(embedJson.fields).toHaveLength(8);
      const labels = page1Call.components[1]
        .toJSON()
        .components.map((c: { label?: string }) => c.label);
      expect(labels).toEqual(['Back']);
    });

    it('should extract personality-tier overrides as local values', async () => {
      const context = createMockContext();
      const resolvedWithPersonalityOverride: ResolvedConfigOverrides = {
        ...mockResolvedOverrides,
        maxMessages: 75,
        sources: {
          ...mockResolvedOverrides.sources,
          maxMessages: 'personality',
        },
      };
      stub.getPersonality.mockResolvedValue({ ok: true, data: mockPersonality });
      stub.resolvePersonalityCascade.mockResolvedValue({
        ok: true,
        data: resolvedWithPersonalityOverride,
      });

      await handleSettings(context, mockConfig);

      // Recent messages to read lives on the Chat history page: jump to it through
      // the real router, then match the field by its exact name — a substring
      // match would also hit Messages from other channels.
      const page2Call = await jumpTo('history');
      const embedJson = page2Call.embeds[0].toJSON();
      expect(embedJson.title).toBe('💬 Chat history · Character Settings');
      const maxMessagesField = embedJson.fields?.find(
        (f: { name: string }) => f.name === '💬 Recent messages to read'
      );

      // personality source should show as the character's own choice (localValue extracted)
      expect(maxMessagesField?.value).toContain('Set for this character.');
    });

    it('should handle character not found', async () => {
      const context = createMockContext();
      stub.getPersonality.mockResolvedValue({ ok: false, status: 404, error: 'Not found' });

      await handleSettings(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining('not found'),
      });
    });

    it('should handle API errors gracefully', async () => {
      const context = createMockContext();
      stub.getPersonality.mockResolvedValue({ ok: false, status: 500, error: 'Server error' });

      await handleSettings(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Failed to load the character'),
      });
    });

    it('should handle cascade resolve failure', async () => {
      const context = createMockContext();
      stub.getPersonality.mockResolvedValue({ ok: true, data: mockPersonality });
      stub.resolvePersonalityCascade.mockResolvedValue({ ok: false, error: 'Cascade error' });

      await handleSettings(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith({
        content: '❌ Failed to load the config settings. Please try again.',
      });
    });

    it('should handle unexpected errors gracefully', async () => {
      const context = createMockContext();
      stub.getPersonality.mockRejectedValue(new Error('Network error'));

      await handleSettings(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith({
        content: '❌ Failed to open the settings dashboard. Please try again.',
      });
    });

    it('should show error message on network failure', async () => {
      const context = createMockContext();
      stub.getPersonality.mockRejectedValue(new Error('Network error'));

      await handleSettings(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith({
        content: '❌ Failed to open the settings dashboard. Please try again.',
      });
    });
  });

  describe('topic-page split (flat → Chat history · Long-term memory · Voice · Display and images)', () => {
    // The pre-split flat list. The split regroups these; it adds and drops none.
    const PRE_SPLIT_IDS = [
      ...EXTENDED_CONTEXT_SETTINGS,
      ...MEMORY_SETTINGS,
      ...DISPLAY_SETTINGS,
      ...VOICE_CASCADE_SETTINGS,
    ].map(s => s.id);
    const CASCADE_TIER = buildCascadePages(VOICE_CASCADE_SETTINGS);

    it('keeps the settings set identical to the pre-split flat list', () => {
      const ids = CHARACTER_SETTINGS_CONFIG.settings.map(s => s.id);
      expect([...ids].sort()).toEqual([...PRE_SPLIT_IDS].sort());
      expect(ids).toEqual(CASCADE_TIER.settings.map(s => s.id));
    });

    it("uses the cascade tiers' topic pages, every setting on exactly one page", () => {
      expect(CHARACTER_SETTINGS_CONFIG.pages).toEqual(CASCADE_TIER.pages);
      expect(CHARACTER_SETTINGS_CONFIG.pages?.map(p => p.label)).toEqual([
        'Chat history',
        'Long-term memory',
        'Voice',
        'Display and images',
      ]);
      const paged = (CHARACTER_SETTINGS_CONFIG.pages ?? []).flatMap(p => p.settingIds);
      expect([...paged].sort()).toEqual([...PRE_SPLIT_IDS].sort());
    });

    it('marks opt-in sharing settings disableOnly on character settings without mutating base or user/admin configs', () => {
      const charCrossChannel = CHARACTER_SETTINGS_CONFIG.settings.find(
        s => s.id === 'crossChannelHistoryEnabled'
      );
      const charShareLtm = CHARACTER_SETTINGS_CONFIG.settings.find(
        s => s.id === 'shareLtmAcrossPersonalities'
      );
      const charShareHistory = CHARACTER_SETTINGS_CONFIG.settings.find(
        s => s.id === 'shareHistoryAcrossPersonalities'
      );

      expect(charCrossChannel?.disableOnly).toBe(true);
      expect(charCrossChannel?.helpText).toContain(
        'Only each person can turn this on for themselves. Here you can turn it off or use the default.'
      );
      expect(charShareLtm?.disableOnly).toBe(true);
      expect(charShareLtm?.helpText).toContain(
        'Only each person can turn this on for themselves. Here you can turn it off or use the default.'
      );
      expect(charShareHistory?.disableOnly).toBeUndefined();

      // Base MEMORY_SETTINGS array is never mutated
      expect(
        MEMORY_SETTINGS.find(s => s.id === 'crossChannelHistoryEnabled')?.disableOnly
      ).toBeUndefined();
      expect(
        MEMORY_SETTINGS.find(s => s.id === 'shareLtmAcrossPersonalities')?.disableOnly
      ).toBeUndefined();

      // User-personality and admin configs still allow Enable
      for (const id of ['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities']) {
        expect(
          CHARACTER_OVERRIDES_CONFIG.settings.find(s => s.id === id)?.disableOnly,
          `CHARACTER_OVERRIDES_CONFIG.${id}`
        ).toBeUndefined();
        expect(
          ADMIN_SETTINGS_CONFIG.settings.find(s => s.id === id)?.disableOnly,
          `ADMIN_SETTINGS_CONFIG.${id}`
        ).toBeUndefined();
      }
    });
  });

  describe('Reset page / Reset all', () => {
    const PERSONALITY_UUID = '765a9b5a-857f-5822-bc60-37cc8aada4ac';

    const memoryPageSession = (extraData: Record<string, unknown> = {}) => ({
      data: {
        userId: 'user-456',
        entityId: PERSONALITY_UUID,
        entityName: 'Aurora',
        data: {
          crossChannelHistoryEnabled: {
            localValue: true,
            hasLocalOverride: true,
            effectiveValue: true,
            source: 'personality',
            parentValue: false,
          },
          shareLtmAcrossPersonalities: {
            localValue: true,
            hasLocalOverride: true,
            effectiveValue: true,
            source: 'personality',
            parentValue: false,
          },
          ...extraData,
        },
        view: 'overview',
        page: 0,
      },
    });

    const buttonInteraction = (customId: string) =>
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
      stub.resolvePersonalityCascade.mockResolvedValue({ ok: true, data: mockResolvedOverrides });
    });

    it("Reset page clears exactly the page's locally-set settings in one PATCH", async () => {
      mockSessionManager.get.mockReturnValue(memoryPageSession());
      const customId = buildSettingsCustomId(
        'character-settings',
        'reset-confirm',
        PERSONALITY_UUID,
        'page:ltm'
      );
      const interaction = buttonInteraction(customId);
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });

      await handleCharacterSettingsButton(interaction);

      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledTimes(1);
      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith(PERSONALITY_UUID, {
        shareLtmAcrossPersonalities: null,
      });
      const rendered = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(rendered.title).toContain('Long-term memory');
    });

    it('Reset all clears every locally-set setting across pages in one PATCH', async () => {
      mockSessionManager.get.mockReturnValue(
        memoryPageSession({
          maxMessages: {
            localValue: 25,
            hasLocalOverride: true,
            effectiveValue: 25,
            source: 'personality',
            parentValue: 50,
          },
        })
      );
      const customId = buildSettingsCustomId(
        'character-settings',
        'reset-confirm',
        PERSONALITY_UUID,
        'all'
      );
      const interaction = buttonInteraction(customId);
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });

      await handleCharacterSettingsButton(interaction);

      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledTimes(1);
      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith(PERSONALITY_UUID, {
        crossChannelHistoryEnabled: null,
        shareLtmAcrossPersonalities: null,
        maxMessages: null,
      });
      const rendered = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
      expect(rendered.title).toBe('Character Settings');
    });
  });

  describe('isCharacterSettingsInteraction', () => {
    it('should return true for character settings custom IDs', () => {
      expect(isCharacterSettingsInteraction('character-settings::select::aurora')).toBe(true);
      expect(
        isCharacterSettingsInteraction('character-settings::set::aurora::maxMessages:auto')
      ).toBe(true);
      expect(isCharacterSettingsInteraction('character-settings::back::aurora')).toBe(true);
      expect(isCharacterSettingsInteraction('character-settings::close::aurora')).toBe(true);
    });

    it('should return false for non-character settings custom IDs', () => {
      expect(isCharacterSettingsInteraction('channel-settings::select::chan-123')).toBe(false);
      expect(isCharacterSettingsInteraction('admin-settings::set::global')).toBe(false);
      // character::edit is the character editor, not settings
      expect(isCharacterSettingsInteraction('character::edit::my-char')).toBe(false);
    });

    it('should return false for empty custom ID', () => {
      expect(isCharacterSettingsInteraction('')).toBe(false);
    });
  });

  describe('handleCharacterSettingsButton', () => {
    it.each(['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities'])(
      'rejects enabling %s via :true button ephemerally without calling gateway',
      async settingId => {
        const interaction = {
          customId: `character-settings::set::personality-123::${settingId}:true`,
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
            entityId: 'personality-123',
            data: {
              maxMessages: { localValue: null, effectiveValue: 50, source: 'personality' },
              maxAge: { localValue: null, effectiveValue: 7200, source: 'personality' },
              maxImages: { localValue: null, effectiveValue: 5, source: 'personality' },
              crossChannelHistoryEnabled: {
                localValue: null,
                effectiveValue: false,
                source: 'hardcoded',
              },
              shareLtmAcrossPersonalities: {
                localValue: null,
                effectiveValue: false,
                source: 'hardcoded',
              },
            },
            view: 'setting',
            activeSetting: settingId,
          },
        });

        await handleCharacterSettingsButton(interaction as unknown as ButtonInteraction);

        expect(stub.updatePersonalityConfigDefaults).not.toHaveBeenCalled();
        expect(interaction.followUp).toHaveBeenCalledWith({
          content:
            'Only each person can turn this on for themselves. Here you can turn it off or use the default.',
          flags: MessageFlags.Ephemeral,
        });
      }
    );

    it.each(['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities'])(
      'accepts disabling %s via :false button at character tier',
      async settingId => {
        const interaction = {
          customId: `character-settings::set::personality-123::${settingId}:false`,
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
            entityId: 'personality-123',
            data: {
              maxMessages: { localValue: null, effectiveValue: 50, source: 'personality' },
              maxAge: { localValue: null, effectiveValue: 7200, source: 'personality' },
              maxImages: { localValue: null, effectiveValue: 5, source: 'personality' },
              crossChannelHistoryEnabled: {
                localValue: null,
                effectiveValue: false,
                source: 'hardcoded',
              },
              shareLtmAcrossPersonalities: {
                localValue: null,
                effectiveValue: false,
                source: 'hardcoded',
              },
            },
            view: 'setting',
            activeSetting: settingId,
          },
        });

        stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });
        stub.resolvePersonalityCascade.mockResolvedValueOnce({
          ok: true,
          data: mockResolvedOverrides,
        });

        await handleCharacterSettingsButton(interaction as unknown as ButtonInteraction);

        expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith('personality-123', {
          [settingId]: false,
        });
        expect(interaction.followUp).not.toHaveBeenCalled();
      }
    );

    it('should handle permission denied (401) response', async () => {
      // Entity ID now uses slug::personalityId format
      const interaction = {
        customId: 'character-settings::set::personality-123::maxMessages:auto',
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
          entityId: 'personality-123',
          data: {
            maxMessages: { localValue: null, effectiveValue: 50, source: 'personality' },
            maxAge: { localValue: null, effectiveValue: 7200, source: 'personality' },
            maxImages: { localValue: null, effectiveValue: 5, source: 'personality' },
          },
          view: 'setting',
          activeSetting: 'maxMessages',
        },
      });

      stub.updatePersonalityConfigDefaults.mockResolvedValue({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });

      await handleCharacterSettingsButton(interaction as unknown as ButtonInteraction);

      // The settings framework shows "Failed to update: {error}" via followUp (post-defer).
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Failed to update'),
        })
      );
    });

    it('should handle character not found (404) response', async () => {
      const interaction = {
        customId: 'character-settings::set::personality-123::maxMessages:auto',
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
          entityId: 'personality-123',
          data: {
            maxMessages: { localValue: null, effectiveValue: 50, source: 'personality' },
            maxAge: { localValue: null, effectiveValue: 7200, source: 'personality' },
            maxImages: { localValue: null, effectiveValue: 5, source: 'personality' },
          },
          view: 'setting',
          activeSetting: 'maxMessages',
        },
      });

      stub.updatePersonalityConfigDefaults.mockResolvedValue({
        ok: false,
        status: 404,
        error: 'Not found',
      });

      await handleCharacterSettingsButton(interaction as unknown as ButtonInteraction);

      // The settings framework shows "Failed to update: {error}" via followUp (post-defer).
      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Failed to update'),
        })
      );
    });
  });

  describe('handleCharacterSettingsModal', () => {
    const createMockModalInteraction = (customId: string, inputValue: string) => ({
      customId,
      user: { id: 'user-456', username: 'testuser' },
      fields: {
        getTextInputValue: vi.fn().mockReturnValue(inputValue),
      },
      reply: vi.fn(),
      update: vi.fn(),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn(),
      followUp: vi.fn().mockResolvedValue(undefined),
    });

    // Entity ID is now slug::personalityId
    const createSessionWithSetting = (settingId: string) => ({
      data: {
        userId: 'user-456',
        entityId: 'personality-123',
        data: {
          maxMessages: { localValue: null, effectiveValue: 50, source: 'personality' },
          maxAge: { localValue: null, effectiveValue: 7200, source: 'personality' },
          maxImages: { localValue: null, effectiveValue: 5, source: 'personality' },
        },
        view: 'setting',
        activeSetting: settingId,
      },
    });

    it('should update maxMessages setting via cascade endpoint', async () => {
      const interaction = createMockModalInteraction(
        'character-settings::modal::personality-123::maxMessages',
        '75'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });
      stub.resolvePersonalityCascade.mockResolvedValueOnce({
        ok: true,
        data: mockResolvedOverrides,
      });

      await handleCharacterSettingsModal(interaction as never);

      // Should call the typed-client method with the correct field
      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith('personality-123', {
        maxMessages: 75,
      });
    });

    it('should update maxAge setting with duration string (2h)', async () => {
      const interaction = createMockModalInteraction(
        'character-settings::modal::personality-123::maxAge',
        '2h'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });
      stub.resolvePersonalityCascade.mockResolvedValueOnce({
        ok: true,
        data: mockResolvedOverrides,
      });

      await handleCharacterSettingsModal(interaction as never);

      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith('personality-123', {
        maxAge: 7200,
      });
    });

    it('should update maxAge setting to "off" (disabled)', async () => {
      const interaction = createMockModalInteraction(
        'character-settings::modal::personality-123::maxAge',
        'off'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });
      stub.resolvePersonalityCascade.mockResolvedValueOnce({
        ok: true,
        data: mockResolvedOverrides,
      });

      await handleCharacterSettingsModal(interaction as never);

      // "off" maps to null in cascade config overrides
      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith('personality-123', {
        maxAge: -1,
      });
    });

    it('should set maxAge to auto (null) when auto selected', async () => {
      const interaction = createMockModalInteraction(
        'character-settings::modal::personality-123::maxAge',
        'auto'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxAge'));
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });
      stub.resolvePersonalityCascade.mockResolvedValueOnce({
        ok: true,
        data: mockResolvedOverrides,
      });

      await handleCharacterSettingsModal(interaction as never);

      // "auto" means inherit (null) — inherit from lower cascade tier
      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith('personality-123', {
        maxAge: null,
      });
    });

    it('should update maxImages setting via cascade endpoint', async () => {
      const interaction = createMockModalInteraction(
        'character-settings::modal::personality-123::maxImages',
        '10'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxImages'));
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });
      stub.resolvePersonalityCascade.mockResolvedValueOnce({
        ok: true,
        data: mockResolvedOverrides,
      });

      await handleCharacterSettingsModal(interaction as never);

      expect(stub.updatePersonalityConfigDefaults).toHaveBeenCalledWith('personality-123', {
        maxImages: 10,
      });
    });

    it('should handle refresh failure after update', async () => {
      const interaction = createMockModalInteraction(
        'character-settings::modal::personality-123::maxMessages',
        '50'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updatePersonalityConfigDefaults.mockResolvedValueOnce({ ok: true });
      stub.resolvePersonalityCascade.mockResolvedValueOnce({ ok: false, error: 'Fetch failed' });

      await handleCharacterSettingsModal(interaction as never);

      // When refresh fails, handler should not call editReply (preserves state)
      expect(interaction.editReply).not.toHaveBeenCalled();
    });

    it('should handle thrown error in update handler gracefully', async () => {
      const interaction = createMockModalInteraction(
        'character-settings::modal::personality-123::maxMessages',
        '50'
      );

      mockSessionManager.get.mockReturnValue(createSessionWithSetting('maxMessages'));
      stub.updatePersonalityConfigDefaults.mockRejectedValueOnce(new Error('Network error'));

      await handleCharacterSettingsModal(interaction as never);

      // Error is caught — handler should not propagate
      expect(interaction.editReply).not.toHaveBeenCalled();
    });
  });
});
