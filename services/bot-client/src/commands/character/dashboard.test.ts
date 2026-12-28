/**
 * Tests for Character Dashboard Handlers
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  handleModalSubmit,
  handleSelectMenu,
  handleButton,
  isCharacterDashboardInteraction,
} from './dashboard.js';
import { handleDashboardClose } from '../../utils/dashboard/closeHandler.js';
import * as api from './api.js';
import { GatewayApiError } from '@tzurot/clients';
import * as createModule from './create.js';
import * as viewModule from './view.js';
import * as viewEditModule from './viewEdit.js';
import * as truncationWarning from './truncationWarning.js';
import * as dashboardUtils from '../../utils/dashboard/index.js';
import * as customIds from '../../utils/customIds.js';
import { PersonalityUpdateSchema } from '@tzurot/common-types/schemas/api/personality';
import { createMockRedis } from '../../test/mockRedis.js';
import type { EnvConfig } from '@tzurot/common-types/config/config';
import type {
  StringSelectMenuInteraction,
  ButtonInteraction,
  ModalSubmitInteraction,
} from 'discord.js';
import { MessageFlags } from 'discord.js';

// Mock dependencies
vi.mock('./api.js', async () => {
  const actual = await vi.importActual<typeof import('./api.js')>('./api.js');
  return {
    fetchCharacter: vi.fn(),
    updateCharacter: vi.fn(),
    toggleVisibility: vi.fn(),
    // Real advisory sender: the reverse-shadow test asserts the actual copy.
    sendShadowedAliasFollowUp: actual.sendShadowedAliasFollowUp,
  };
});

// Mock `clientsFor` so production code's `clientsFor(interaction)` call
// returns a stub userClient. The mocked `./api.js` helpers and the
// dashboardDeleteHandlers stub below ignore the userClient argument,
// but the call still has to succeed (otherwise the real `clientsFor`
// hits env-var validation and throws).
vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: vi.fn(() => ({
    userClient: {
      getPersonalityDeletePreview: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          slug: 'stub',
          name: 'stub',
          otherUsersWithData: 0,
          willRetain: false,
        },
      }),
      deletePersonality: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          deletedCounts: {
            conversationHistory: 0,
            memories: 0,
            pendingMemories: 0,
            channelSettings: 0,
            aliases: 0,
          },
          deletedName: 'stub',
          deletedSlug: 'stub',
          retained: false,
        },
      }),
    },
  })),
}));

vi.mock('./create.js', () => ({
  handleSeedModalSubmit: vi.fn(),
}));

// Note: Browse pagination is handled in index.ts, not dashboard.ts

vi.mock('./view.js', () => ({
  handleViewPagination: vi.fn(),
  handleExpandField: vi.fn(),
}));

vi.mock('./viewEdit.js', () => ({
  handleViewEdit: vi.fn(),
}));

vi.mock('./truncationWarning.js', () => ({
  handleEditTruncatedButton: vi.fn(),
  handleOpenEditorButton: vi.fn(),
  handleViewFullButton: vi.fn(),
  handleCancelEditButton: vi.fn(),
  // These are only referenced via handleSelectMenu's overlap-detect +
  // warning-display path; stubbing them keeps the button-routing tests
  // isolated from that branch.
  detectOverLengthFields: vi.fn().mockReturnValue([]),
  showTruncationWarning: vi.fn(),
}));

// renderTerminalScreen imports getSessionManager directly from the source
// module, so mocking the barrel below isn't enough — add a source-level stub
// so handleRefreshButton's NOT_FOUND path doesn't blow up on an uninitialized
// session manager. `get` returns `null` (not undefined) to match the real
// contract: `fetchOrCreateSession` checks `session !== null` to decide
// cache hit vs miss; vi.fn()'s default undefined would cause a runtime
// crash on the cache-miss path.
vi.mock('../../utils/dashboard/SessionManager.js', () => ({
  getSessionManager: vi.fn().mockReturnValue({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  }),
  initSessionManager: vi.fn(),
  shutdownSessionManager: vi.fn(),
}));

vi.mock('../../utils/dashboard/index.js', async () => {
  const actual = await vi.importActual('../../utils/dashboard/index.js');
  return {
    ...actual,
    buildDashboardEmbed: vi.fn().mockReturnValue({ data: {} }),
    buildDashboardComponents: vi.fn().mockReturnValue([]),
    buildDashboardCustomId: vi.fn((type, action) => `${type}::${action}`),
    buildSectionModal: vi.fn().mockReturnValue({ toJSON: () => ({}) }),
    extractModalValues: vi.fn(),
    getSessionManager: vi.fn().mockReturnValue({
      get: vi.fn(),
      set: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    }),
    parseDashboardCustomId: vi.fn(),
    isDashboardInteraction: vi.fn(),
  };
});

vi.mock('../../utils/dashboard/closeHandler.js', () => ({
  handleDashboardClose: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../utils/confirmation/confirmAction.js', () => ({
  buildDeleteConfirmation: vi.fn().mockReturnValue({
    embed: { data: {} },
    components: [],
  }),
}));

vi.mock('../../utils/customIds.js', () => ({
  CUSTOM_ID_DELIMITER: '::',
  CharacterCustomIds: {
    parse: vi.fn(),
  },
}));

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: vi.fn().mockReturnValue({ GATEWAY_URL: 'http://localhost:3000' }),
  };
});

const mockIsBotOwner = vi.fn().mockReturnValue(false);
vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: (...args: unknown[]) => mockIsBotOwner(...args),
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

describe('Character Dashboard', () => {
  const mockConfig = { GATEWAY_URL: 'http://localhost:3000' } as EnvConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsBotOwner.mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('handleModalSubmit', () => {
    const createMockModalInteraction = (customId: string) =>
      ({
        customId,
        user: { id: 'user-123' },
        reply: vi.fn(),
        deferUpdate: vi.fn(),
        editReply: vi.fn(),
      }) as unknown as ModalSubmitInteraction;

    it('should route seed modal to handleSeedModalSubmit', async () => {
      vi.mocked(dashboardUtils.buildDashboardCustomId).mockReturnValue('character::seed');
      const mockInteraction = createMockModalInteraction('character::seed');

      await handleModalSubmit(mockInteraction, mockConfig);

      expect(createModule.handleSeedModalSubmit).toHaveBeenCalledWith(mockInteraction, mockConfig);
    });

    it('should handle section edit modals', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockModalInteraction('character::modal::test-char::identity');
      mockInteraction.deferUpdate = vi.fn();
      mockInteraction.editReply = vi.fn();

      vi.mocked(api.updateCharacter).mockResolvedValue({
        character: {
          canEdit: true,
          id: 'uuid',
          name: 'Test',
          slug: 'test-char',
          displayName: null,
          isPublic: false,
          definitionPublic: false,
          definitionRedacted: false,
          tags: [],
          ownerId: 'user-123',
          characterInfo: '',
          personalityTraits: '',
          personalityTone: null,
          personalityAge: null,
          personalityAppearance: null,
          personalityLikes: null,
          personalityDislikes: null,
          conversationalGoals: null,
          conversationalExamples: null,
          errorMessage: null,
          birthMonth: null,
          birthDay: null,
          birthYear: null,
          voiceEnabled: false,
          hasVoiceReference: false,
          imageEnabled: false,
          avatarData: null,
          createdAt: '',
          updatedAt: '',
        },
        shadowedAliases: [],
      });

      await handleModalSubmit(mockInteraction, mockConfig);

      expect(mockInteraction.deferUpdate).toHaveBeenCalled();

      // Regression: the post-edit re-render must keep permission-gated
      // buttons — the update response's canEdit drives showDelete, and
      // dropping it hid Delete until a manual refresh re-fetched the flag.
      expect(dashboardUtils.buildDashboardComponents).toHaveBeenCalledWith(
        expect.anything(),
        'test-char',
        expect.anything(),
        expect.objectContaining({ showDelete: true })
      );
    });

    it('sends an ephemeral ⚠️ followUp when a rename shadows global aliases', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockModalInteraction('character::modal::test-char::identity');
      mockInteraction.deferUpdate = vi.fn();
      mockInteraction.editReply = vi.fn();
      mockInteraction.followUp = vi.fn();

      vi.mocked(api.updateCharacter).mockResolvedValue({
        character: {
          canEdit: true,
          id: 'uuid',
          name: 'Lila',
          slug: 'test-char',
          displayName: null,
          isPublic: false,
          definitionPublic: false,
          definitionRedacted: false,
          tags: [],
          ownerId: 'user-123',
          characterInfo: '',
          personalityTraits: '',
          personalityTone: null,
          personalityAge: null,
          personalityAppearance: null,
          personalityLikes: null,
          personalityDislikes: null,
          conversationalGoals: null,
          conversationalExamples: null,
          errorMessage: null,
          birthMonth: null,
          birthDay: null,
          birthYear: null,
          voiceEnabled: false,
          hasVoiceReference: false,
          imageEnabled: false,
          avatarData: null,
          createdAt: '',
          updatedAt: '',
        },
        shadowedAliases: ['lila'],
      });

      await handleModalSubmit(mockInteraction, mockConfig);

      // The rename succeeded (dashboard refreshed) and the advisory rides
      // as an ephemeral followUp naming the shadowed alias.
      expect(mockInteraction.followUp).toHaveBeenCalledTimes(1);
      const followUpArg = vi.mocked(mockInteraction.followUp).mock.calls[0][0] as {
        content: string;
        flags: number;
      };
      expect(followUpArg.content).toContain('⚠️');
      expect(followUpArg.content).toContain('`lila`');
    });

    it('surfaces the real gateway error message when the section update fails', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockModalInteraction('character::modal::test-char::identity');
      mockInteraction.deferUpdate = vi.fn();
      mockInteraction.followUp = vi.fn();

      // A 400 validation error is surfaced as the real gateway message, not
      // masked behind a generic retry prompt.
      vi.mocked(api.updateCharacter).mockRejectedValue(
        new GatewayApiError(
          'Failed to update character: 400 - avatarData: Invalid input: expected string, received null',
          400,
          'http'
        )
      );

      await handleModalSubmit(mockInteraction, mockConfig);

      expect(mockInteraction.followUp).toHaveBeenCalledWith({
        content: '❌ avatarData: Invalid input: expected string, received null',
        flags: MessageFlags.Ephemeral,
      });
    });

    it('should reply with error for unknown modal', async () => {
      vi.mocked(dashboardUtils.buildDashboardCustomId).mockReturnValue('character::seed');
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue(null);

      const mockInteraction = createMockModalInteraction('unknown::modal');

      await handleModalSubmit(mockInteraction, mockConfig);

      expect(mockInteraction.reply).toHaveBeenCalledWith({
        content: expect.stringContaining('Unknown form submission'),
        flags: MessageFlags.Ephemeral,
      });
    });

    it('should preserve browseContext in session when editing character from browse', async () => {
      const browseContext = { source: 'browse' as const, page: 2, filter: 'all', sort: 'date' };
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockModalInteraction('character::modal::test-char::identity');
      mockInteraction.deferUpdate = vi.fn();
      mockInteraction.editReply = vi.fn();

      // Session has browseContext (cast mock to allow partial data)
      const mockSession = { data: { name: 'Test', browseContext } };
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValue(mockSession as never);

      vi.mocked(api.updateCharacter).mockResolvedValue({
        character: {
          canEdit: true,
          id: 'uuid',
          name: 'Test',
          slug: 'test-char',
          displayName: null,
          isPublic: false,
          definitionPublic: false,
          definitionRedacted: false,
          tags: [],
          ownerId: 'user-123',
          characterInfo: '',
          personalityTraits: '',
          personalityTone: null,
          personalityAge: null,
          personalityAppearance: null,
          personalityLikes: null,
          personalityDislikes: null,
          conversationalGoals: null,
          conversationalExamples: null,
          errorMessage: null,
          birthMonth: null,
          birthDay: null,
          birthYear: null,
          voiceEnabled: false,
          hasVoiceReference: false,
          imageEnabled: false,
          avatarData: null,
          createdAt: '',
          updatedAt: '',
        },
        shadowedAliases: [],
      });

      await handleModalSubmit(mockInteraction, mockConfig);

      // Verify session was updated with browseContext preserved
      expect(dashboardUtils.getSessionManager().update).toHaveBeenCalledWith(
        'user-123', // userId
        'character',
        'test-char',
        expect.objectContaining({
          browseContext, // browseContext should be preserved
        })
      );
    });

    const makeCharacter = (
      overrides: Partial<api.FetchedCharacter> = {}
    ): api.FetchedCharacter => ({
      canEdit: true,
      id: 'uuid',
      name: 'Luna',
      slug: 'test-char',
      displayName: null,
      isPublic: false,
      definitionPublic: false,
      definitionRedacted: false,
      tags: [],
      ownerId: 'user-123',
      characterInfo: 'Old bio',
      personalityTraits: 'Curious',
      personalityTone: 'Old tone',
      personalityAge: null,
      personalityAppearance: null,
      personalityLikes: null,
      personalityDislikes: null,
      conversationalGoals: null,
      conversationalExamples: null,
      errorMessage: null,
      birthMonth: null,
      birthDay: null,
      birthYear: null,
      voiceEnabled: false,
      hasVoiceReference: false,
      imageEnabled: false,
      avatarData: null,
      createdAt: '',
      updatedAt: '',
      ...overrides,
    });

    const createModalInteractionWithFields = (customId: string, values: Record<string, string>) =>
      ({
        customId,
        user: { id: 'user-123' },
        fields: {
          getTextInputValue: (id: string) => {
            if (!(id in values)) {
              throw new Error(`Field "${id}" not found in modal`);
            }
            return values[id];
          },
        },
        reply: vi.fn(),
        deferUpdate: vi.fn(),
        editReply: vi.fn(),
        followUp: vi.fn(),
      }) as unknown as ModalSubmitInteraction;

    it('does not revert an out-of-band voice change when saving another section', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const sessionSnapshot = makeCharacter({
        voiceEnabled: false,
        hasVoiceReference: false,
        definitionPublic: false,
        tags: ['old-tag'],
        characterInfo: 'Old bio',
        personalityTone: 'Old tone',
      });
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValueOnce({
        entityType: 'character',
        entityId: 'test-char',
        userId: 'user-123',
        data: sessionSnapshot,
        messageId: 'msg-1',
        channelId: 'ch-1',
        createdAt: new Date(),
        lastActivityAt: new Date(),
      } as never);

      // Simulate an out-of-band /character voice set after the session was taken.
      const storedCharacter = makeCharacter({
        ...sessionSnapshot,
        voiceEnabled: true,
        hasVoiceReference: true,
      });

      vi.mocked(api.updateCharacter).mockImplementationOnce(async (_slug, patch) => {
        const parsed = PersonalityUpdateSchema.parse(patch);
        for (const [key, value] of Object.entries(parsed)) {
          if (value !== undefined) {
            (storedCharacter as Record<string, unknown>)[key] = value;
          }
        }
        return { character: { ...storedCharacter }, shadowedAliases: [] };
      });

      const submittedValues = {
        name: 'Luna',
        displayName: 'Moon',
        personalityTraits: 'Curious',
        personalityTone: 'Warm',
        personalityAge: '20',
      };
      const mockInteraction = createModalInteractionWithFields(
        'character::modal::test-char::identity',
        submittedValues
      );

      await handleModalSubmit(mockInteraction, mockConfig);

      expect(api.updateCharacter).toHaveBeenCalledWith(
        'test-char',
        {
          displayName: 'Moon',
          personalityTone: 'Warm',
          personalityAge: '20',
        },
        expect.any(Object),
        mockConfig
      );
      expect(storedCharacter.voiceEnabled).toBe(true);
      expect(storedCharacter.hasVoiceReference).toBe(true);
      expect(storedCharacter.personalityTone).toBe('Warm');
      expect(storedCharacter.displayName).toBe('Moon');
      expect(dashboardUtils.getSessionManager().update).toHaveBeenCalledWith(
        'user-123',
        'character',
        'test-char',
        expect.objectContaining({
          voiceEnabled: true,
          hasVoiceReference: true,
          personalityTone: 'Warm',
        })
      );
      expect(dashboardUtils.buildDashboardComponents).toHaveBeenCalledWith(
        expect.anything(),
        'test-char',
        expect.objectContaining({ voiceEnabled: true, hasVoiceReference: true }),
        expect.anything()
      );
    });

    it('saves deliberately emptied identity fields without replaying unchanged or unrelated fields', async () => {
      const sessionData = makeCharacter({
        displayName: 'Old Display',
        personalityTone: 'Sarcastic',
        personalityAge: '40',
        personalityLikes: 'Tea',
        tags: ['fantasy'],
        voiceEnabled: true,
      });
      const mockSession = {
        entityType: 'character',
        entityId: 'test-char',
        userId: 'user-123',
        data: sessionData,
        messageId: 'msg-1',
        channelId: 'ch-1',
        createdAt: new Date(),
        lastActivityAt: new Date(),
      };

      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValueOnce(mockSession as never);
      vi.mocked(api.updateCharacter).mockResolvedValueOnce({
        character: makeCharacter({
          name: 'Luna',
          displayName: null,
          personalityTraits: 'Kind',
          personalityTone: null,
          personalityAge: null,
          voiceEnabled: true,
        }),
        shadowedAliases: [],
      });

      const identityValues = {
        name: 'Luna',
        displayName: '',
        personalityTraits: 'Kind',
        personalityTone: '',
        personalityAge: '',
      };
      await handleModalSubmit(
        createModalInteractionWithFields('character::modal::test-char::identity', identityValues),
        mockConfig
      );

      expect(api.updateCharacter).toHaveBeenLastCalledWith(
        'test-char',
        {
          displayName: '',
          personalityTraits: 'Kind',
          personalityTone: '',
          personalityAge: '',
        },
        expect.any(Object),
        mockConfig
      );
      const parsedIdentity = PersonalityUpdateSchema.parse(
        vi.mocked(api.updateCharacter).mock.lastCall?.[1]
      );
      expect(parsedIdentity.name).toBeUndefined();
      expect(parsedIdentity.displayName).toBeNull();
      expect(parsedIdentity.personalityTone).toBeNull();
      expect(parsedIdentity.personalityAge).toBeNull();
      expect(parsedIdentity.voiceEnabled).toBeUndefined();
    });

    it('saves deliberately emptied preferences fields and tags without replaying unrelated fields', async () => {
      const sessionData = makeCharacter({
        displayName: 'Old Display',
        personalityTone: 'Sarcastic',
        personalityAge: '40',
        personalityLikes: 'Tea',
        tags: ['fantasy'],
        voiceEnabled: true,
      });
      const mockSession = {
        entityType: 'character',
        entityId: 'test-char',
        userId: 'user-123',
        data: sessionData,
        messageId: 'msg-1',
        channelId: 'ch-1',
        createdAt: new Date(),
        lastActivityAt: new Date(),
      };

      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'preferences',
      });
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValueOnce(mockSession as never);
      vi.mocked(api.updateCharacter).mockResolvedValueOnce({
        character: makeCharacter({
          personalityLikes: null,
          personalityDislikes: 'Noise',
          tags: [],
          voiceEnabled: true,
        }),
        shadowedAliases: [],
      });

      const preferencesValues = {
        personalityLikes: '',
        personalityDislikes: 'Noise',
        tags: '',
      };
      await handleModalSubmit(
        createModalInteractionWithFields(
          'character::modal::test-char::preferences',
          preferencesValues
        ),
        mockConfig
      );

      expect(api.updateCharacter).toHaveBeenLastCalledWith(
        'test-char',
        preferencesValues,
        expect.any(Object),
        mockConfig
      );
      const parsedPreferences = PersonalityUpdateSchema.parse(
        vi.mocked(api.updateCharacter).mock.lastCall?.[1]
      );
      expect(parsedPreferences.personalityLikes).toBeNull();
      expect(parsedPreferences.personalityDislikes).toBe('Noise');
      expect(parsedPreferences.tags).toEqual([]);
      expect(parsedPreferences.voiceEnabled).toBeUndefined();
    });

    it('migrates the session with browseContext to the new slug and removes the old slug first on rename', async () => {
      mockIsBotOwner.mockReturnValue(true);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'old-slug',
        sectionId: 'admin',
      });

      const { DashboardSessionManager: RealSessionManager } = await vi.importActual<
        typeof import('../../utils/dashboard/SessionManager.js')
      >('../../utils/dashboard/SessionManager.js');
      const { redis } = createMockRedis();
      const realSessionManager = new RealSessionManager(redis, 15 * 60);

      const browseContext = {
        source: 'browse' as const,
        page: 2,
        filter: 'mine',
        sort: 'name',
      };
      await realSessionManager.set({
        userId: 'user-123',
        entityType: 'character',
        entityId: 'old-slug',
        data: {
          ...makeCharacter({ slug: 'old-slug', voiceEnabled: false }),
          browseContext,
        },
        messageId: 'msg-42',
        channelId: 'ch-99',
      });

      const originalSessionManager = dashboardUtils.getSessionManager();
      vi.mocked(dashboardUtils.getSessionManager).mockReturnValue(realSessionManager);

      try {
        vi.mocked(api.updateCharacter).mockResolvedValueOnce({
          character: makeCharacter({ slug: 'new-slug', voiceEnabled: true, canEdit: true }),
          shadowedAliases: [],
        });

        await handleModalSubmit(
          createModalInteractionWithFields('character::modal::old-slug::admin', {
            slug: 'new-slug',
          }),
          mockConfig
        );

        expect(api.updateCharacter).toHaveBeenCalledWith(
          'old-slug',
          { slug: 'new-slug' },
          expect.any(Object),
          mockConfig
        );
        expect(await realSessionManager.get('user-123', 'character', 'old-slug')).toBeNull();

        const migrated = await realSessionManager.get<Record<string, unknown>>(
          'user-123',
          'character',
          'new-slug'
        );
        expect(migrated).not.toBeNull();
        expect(migrated?.data.slug).toBe('new-slug');
        expect(migrated?.data.voiceEnabled).toBe(true);
        expect(migrated?.data.browseContext).toEqual(browseContext);
        expect(migrated?.messageId).toBe('msg-42');
        expect(migrated?.channelId).toBe('ch-99');

        // Proves delete(oldSlug) ran before set(newSlug) so the shared messageId index stayed intact.
        const byMessage = await realSessionManager.findByMessageId('msg-42');
        expect(byMessage).not.toBeNull();
        expect(byMessage?.entityId).toBe('new-slug');

        expect(dashboardUtils.buildDashboardComponents).toHaveBeenCalledWith(
          expect.anything(),
          'new-slug',
          expect.anything(),
          expect.objectContaining({ showBack: true, showDelete: true })
        );
      } finally {
        vi.mocked(dashboardUtils.getSessionManager).mockReturnValue(originalSessionManager);
      }
    });

    it('saves all submitted section fields when the session is expired or missing', async () => {
      const sessionManager = dashboardUtils.getSessionManager();

      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });
      vi.mocked(sessionManager.get).mockResolvedValueOnce(null);
      vi.mocked(api.updateCharacter).mockResolvedValueOnce({
        character: makeCharacter({ slug: 'test-char' }),
        shadowedAliases: [],
      });

      const identityValues = {
        name: 'Luna',
        displayName: 'Moon',
        personalityTraits: 'Curious',
        personalityTone: 'Warm',
        personalityAge: '20',
      };
      const regularInteraction = createModalInteractionWithFields(
        'character::modal::test-char::identity',
        identityValues
      );

      await handleModalSubmit(regularInteraction, mockConfig);

      expect(api.updateCharacter).toHaveBeenCalledWith(
        'test-char',
        identityValues,
        expect.any(Object),
        mockConfig
      );
      expect(sessionManager.update).not.toHaveBeenCalled();
      expect(sessionManager.set).not.toHaveBeenCalled();
      expect(regularInteraction.editReply).toHaveBeenCalled();
    });

    it('deletes any stale old-slug session key on slug rename even when the session is expired or missing', async () => {
      const sessionManager = dashboardUtils.getSessionManager();
      mockIsBotOwner.mockReturnValue(true);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'old-slug',
        sectionId: 'admin',
      });
      vi.mocked(sessionManager.get).mockResolvedValueOnce(null);
      vi.mocked(api.updateCharacter).mockResolvedValueOnce({
        character: makeCharacter({ slug: 'new-slug', canEdit: true }),
        shadowedAliases: [],
      });

      const renameInteraction = createModalInteractionWithFields(
        'character::modal::old-slug::admin',
        { slug: 'new-slug' }
      );

      await handleModalSubmit(renameInteraction, mockConfig);

      expect(api.updateCharacter).toHaveBeenLastCalledWith(
        'old-slug',
        { slug: 'new-slug' },
        expect.any(Object),
        mockConfig
      );
      expect(sessionManager.delete).toHaveBeenCalledWith('user-123', 'character', 'old-slug');
      expect(sessionManager.set).not.toHaveBeenCalled();
      expect(sessionManager.update).not.toHaveBeenCalled();
      expect(dashboardUtils.buildDashboardComponents).toHaveBeenLastCalledWith(
        expect.anything(),
        'new-slug',
        expect.anything(),
        expect.anything()
      );
      expect(renameInteraction.editReply).toHaveBeenCalled();
    });

    it('omits unedited fields in the same section so out-of-band edits to sibling fields survive', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const sessionSnapshot = makeCharacter({
        name: 'Luna',
        displayName: null,
        personalityTraits: 'Curious',
        personalityTone: 'Warm',
        personalityAge: null,
      });
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValueOnce({
        entityType: 'character',
        entityId: 'test-char',
        userId: 'user-123',
        data: sessionSnapshot,
        messageId: 'msg-1',
        channelId: 'ch-1',
        createdAt: new Date(),
        lastActivityAt: new Date(),
      } as never);

      // Out-of-band /character import changed tone without touching the dashboard session.
      const storedCharacter = makeCharacter({
        ...sessionSnapshot,
        personalityTone: 'Wry',
      });
      vi.mocked(api.updateCharacter).mockImplementationOnce(async (_slug, patch) => {
        const parsed = PersonalityUpdateSchema.parse(patch);
        for (const [key, value] of Object.entries(parsed)) {
          if (value !== undefined) {
            (storedCharacter as Record<string, unknown>)[key] = value;
          }
        }
        return { character: { ...storedCharacter }, shadowedAliases: [] };
      });

      await handleModalSubmit(
        createModalInteractionWithFields('character::modal::test-char::identity', {
          name: 'Luna',
          displayName: '',
          personalityTraits: 'Curious',
          personalityTone: 'Warm',
          personalityAge: '25',
        }),
        mockConfig
      );

      expect(api.updateCharacter).toHaveBeenCalledWith(
        'test-char',
        { personalityAge: '25' },
        expect.any(Object),
        mockConfig
      );
      expect(storedCharacter.personalityTone).toBe('Wry');
      expect(storedCharacter.personalityAge).toBe('25');
      expect(dashboardUtils.getSessionManager().update).toHaveBeenCalledWith(
        'user-123',
        'character',
        'test-char',
        expect.objectContaining({ personalityTone: 'Wry', personalityAge: '25' })
      );
      expect(dashboardUtils.buildDashboardComponents).toHaveBeenCalledWith(
        expect.anything(),
        'test-char',
        expect.objectContaining({ personalityTone: 'Wry', personalityAge: '25' }),
        expect.anything()
      );
    });

    it('omits unedited comma-joined tags in preferences when only another preferences field changes', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'preferences',
      });

      const sessionSnapshot = makeCharacter({
        personalityLikes: 'Tea',
        personalityDislikes: null,
        tags: ['fantasy', 'sci-fi'],
      });
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValueOnce({
        entityType: 'character',
        entityId: 'test-char',
        userId: 'user-123',
        data: sessionSnapshot,
        messageId: 'msg-1',
        channelId: 'ch-1',
        createdAt: new Date(),
        lastActivityAt: new Date(),
      } as never);

      const storedCharacter = makeCharacter({
        ...sessionSnapshot,
        tags: ['mystery'],
      });
      vi.mocked(api.updateCharacter).mockImplementationOnce(async (_slug, patch) => {
        const parsed = PersonalityUpdateSchema.parse(patch);
        for (const [key, value] of Object.entries(parsed)) {
          if (value !== undefined) {
            (storedCharacter as Record<string, unknown>)[key] = value;
          }
        }
        return { character: { ...storedCharacter }, shadowedAliases: [] };
      });

      await handleModalSubmit(
        createModalInteractionWithFields('character::modal::test-char::preferences', {
          personalityLikes: 'Tea',
          personalityDislikes: 'Noise',
          tags: 'fantasy, sci-fi',
        }),
        mockConfig
      );

      expect(api.updateCharacter).toHaveBeenCalledWith(
        'test-char',
        { personalityDislikes: 'Noise' },
        expect.any(Object),
        mockConfig
      );
      expect(storedCharacter.tags).toEqual(['mystery']);
      expect(storedCharacter.personalityDislikes).toBe('Noise');
    });

    it('preserves an unchanged custom displayName when only name changes in the identity modal', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const sessionSnapshot = makeCharacter({
        name: 'Luna',
        displayName: 'Moon',
        personalityTraits: 'Curious',
        personalityTone: 'Warm',
        personalityAge: '20',
      });
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValueOnce({
        entityType: 'character',
        entityId: 'test-char',
        userId: 'user-123',
        data: sessionSnapshot,
        messageId: 'msg-1',
        channelId: 'ch-1',
        createdAt: new Date(),
        lastActivityAt: new Date(),
      } as never);

      vi.mocked(api.updateCharacter).mockResolvedValueOnce({
        character: makeCharacter({ ...sessionSnapshot, name: 'Luna II' }),
        shadowedAliases: [],
      });

      await handleModalSubmit(
        createModalInteractionWithFields('character::modal::test-char::identity', {
          name: 'Luna II',
          displayName: 'Moon',
          personalityTraits: 'Curious',
          personalityTone: 'Warm',
          personalityAge: '20',
        }),
        mockConfig
      );

      expect(api.updateCharacter).toHaveBeenCalledWith(
        'test-char',
        { name: 'Luna II', displayName: 'Moon' },
        expect.any(Object),
        mockConfig
      );
    });

    it('sends an empty patch and refreshes the dashboard when a modal is submitted with no edits', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'modal',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const sessionSnapshot = makeCharacter({
        name: 'Luna',
        displayName: 'Moon',
        personalityTraits: 'Curious',
        personalityTone: 'Warm',
        personalityAge: '20',
      });
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValueOnce({
        entityType: 'character',
        entityId: 'test-char',
        userId: 'user-123',
        data: sessionSnapshot,
        messageId: 'msg-1',
        channelId: 'ch-1',
        createdAt: new Date(),
        lastActivityAt: new Date(),
      } as never);

      vi.mocked(api.updateCharacter).mockResolvedValueOnce({
        character: makeCharacter({ ...sessionSnapshot }),
        shadowedAliases: [],
      });

      const interaction = createModalInteractionWithFields(
        'character::modal::test-char::identity',
        {
          name: 'Luna',
          displayName: 'Moon',
          personalityTraits: 'Curious',
          personalityTone: 'Warm',
          personalityAge: '20',
        }
      );

      await handleModalSubmit(interaction, mockConfig);

      expect(api.updateCharacter).toHaveBeenCalledWith(
        'test-char',
        {},
        expect.any(Object),
        mockConfig
      );
      expect(interaction.editReply).toHaveBeenCalled();
    });
  });

  describe('handleSelectMenu', () => {
    const createMockSelectInteraction = (customId: string, value: string) =>
      ({
        customId,
        values: [value],
        user: { id: 'user-123' },
        message: { id: 'msg-123' },
        channelId: 'channel-123',
        reply: vi.fn(),
        showModal: vi.fn(),
      }) as unknown as StringSelectMenuInteraction;

    it('should return early if not a character interaction', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'persona',
        action: 'menu',
        entityId: 'test',
      });

      const mockInteraction = createMockSelectInteraction('persona::menu::test', 'edit-identity');

      await handleSelectMenu(mockInteraction);

      expect(mockInteraction.showModal).not.toHaveBeenCalled();
      expect(mockInteraction.reply).not.toHaveBeenCalled();
    });

    it('drops an empty-values interaction instead of throwing on startsWith', async () => {
      // Discord's contract says values is non-empty, but nothing structurally
      // prevents an empty array — and this handler previously dereferenced
      // values[0] without a guard, so the violation was a TypeError.
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'menu',
        entityId: 'test-char',
      });
      const mockInteraction = createMockSelectInteraction('character::menu::test-char', 'unused');
      (mockInteraction as unknown as { values: string[] }).values = [];

      await handleSelectMenu(mockInteraction);

      expect(mockInteraction.showModal).not.toHaveBeenCalled();
      expect(mockInteraction.reply).not.toHaveBeenCalled();
    });

    it('catches 10062 on showModal and surfaces a retry followUp', async () => {
      // Mirrors handleOpenEditorButton's 10062 catch — same residual risk
      // (Redis/gateway slow + can't deferReply before showModal). Without
      // this catch, the user sees a silent "Interaction Failed" with no
      // diagnostic signal in logs.
      const { DiscordAPIError } = await import('discord.js');
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'menu',
        entityId: 'test-char',
      });
      vi.mocked(api.fetchCharacter).mockResolvedValue({
        id: 'uuid',
        name: 'Test',
        slug: 'test-char',
        displayName: null,
        characterInfo: '',
        personalityTraits: '',
        personalityTone: null,
        personalityAge: null,
        personalityAppearance: null,
        personalityLikes: null,
        personalityDislikes: null,
        conversationalGoals: null,
        conversationalExamples: null,
        errorMessage: null,
        birthMonth: null,
        birthDay: null,
        birthYear: null,
        ownerId: 'owner-1',
        isPublic: false,
        definitionPublic: false,
        definitionRedacted: false,
        tags: [],
        voiceEnabled: false,
        hasVoiceReference: false,
        imageEnabled: false,
        avatarData: null,
        canEdit: true,
        createdAt: '',
        updatedAt: '',
      });
      const timeoutError = new DiscordAPIError(
        { code: 10062, message: 'Unknown interaction' },
        10062,
        404,
        'POST',
        '/interactions/x/y/callback',
        {}
      );
      const failingShowModal = vi.fn().mockRejectedValue(timeoutError);
      const followUpSpy = vi.fn().mockResolvedValue(undefined);
      const mockInteraction = createMockSelectInteraction(
        'character::menu::test-char',
        'edit-identity'
      );
      mockInteraction.showModal = failingShowModal;
      mockInteraction.followUp = followUpSpy;

      await handleSelectMenu(mockInteraction);

      expect(failingShowModal).toHaveBeenCalled();
      expect(followUpSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Took too long'),
          flags: MessageFlags.Ephemeral,
        })
      );
    });

    it('should handle action-visibility selection', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'menu',
        entityId: 'test-char',
      });

      vi.mocked(api.fetchCharacter).mockResolvedValue({
        id: 'uuid',
        name: 'Test',
        slug: 'test-char',
        displayName: null,
        isPublic: false,
        definitionPublic: false,
        definitionRedacted: false,
        tags: [],
        ownerId: 'user-123',
        characterInfo: '',
        personalityTraits: '',
        personalityTone: null,
        personalityAge: null,
        personalityAppearance: null,
        personalityLikes: null,
        personalityDislikes: null,
        conversationalGoals: null,
        conversationalExamples: null,
        errorMessage: null,
        birthMonth: null,
        birthDay: null,
        birthYear: null,
        voiceEnabled: false,
        hasVoiceReference: false,
        imageEnabled: false,
        avatarData: null,
        createdAt: '',
        updatedAt: '',
        canEdit: true,
      });

      vi.mocked(api.toggleVisibility).mockResolvedValue({
        id: 'uuid',
        slug: 'test-char',
        isPublic: true,
      });

      const mockInteraction = createMockSelectInteraction(
        'character::menu::test-char',
        'action-visibility'
      );
      mockInteraction.deferUpdate = vi.fn();
      mockInteraction.editReply = vi.fn();

      await handleSelectMenu(mockInteraction);

      expect(api.toggleVisibility).toHaveBeenCalledWith(
        'test-char',
        true,
        expect.any(Object),
        mockConfig
      );
    });

    it('should handle action-voice selection with prompt', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'menu',
        entityId: 'test-char',
      });

      const mockInteraction = createMockSelectInteraction(
        'character::menu::test-char',
        'action-voice'
      );

      await handleSelectMenu(mockInteraction);

      expect(mockInteraction.reply).toHaveBeenCalledWith({
        content: expect.stringContaining('/character voice'),
        flags: MessageFlags.Ephemeral,
      });
    });

    it('should handle action-voice-toggle selection', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'menu',
        entityId: 'test-char',
      });

      vi.mocked(api.fetchCharacter).mockResolvedValue({
        id: 'uuid',
        name: 'Test',
        slug: 'test-char',
        displayName: null,
        isPublic: false,
        definitionPublic: false,
        definitionRedacted: false,
        tags: [],
        ownerId: 'user-123',
        characterInfo: '',
        personalityTraits: '',
        personalityTone: null,
        personalityAge: null,
        personalityAppearance: null,
        personalityLikes: null,
        personalityDislikes: null,
        conversationalGoals: null,
        conversationalExamples: null,
        errorMessage: null,
        birthMonth: null,
        birthDay: null,
        birthYear: null,
        voiceEnabled: true,
        hasVoiceReference: true,
        imageEnabled: false,
        avatarData: null,
        createdAt: '',
        updatedAt: '',
        canEdit: true,
      });

      vi.mocked(api.updateCharacter).mockResolvedValue({
        character: {
          canEdit: true,
          id: 'uuid',
          name: 'Test',
          slug: 'test-char',
          displayName: null,
          isPublic: false,
          definitionPublic: false,
          definitionRedacted: false,
          tags: [],
          ownerId: 'user-123',
          characterInfo: '',
          personalityTraits: '',
          personalityTone: null,
          personalityAge: null,
          personalityAppearance: null,
          personalityLikes: null,
          personalityDislikes: null,
          conversationalGoals: null,
          conversationalExamples: null,
          errorMessage: null,
          birthMonth: null,
          birthDay: null,
          birthYear: null,
          voiceEnabled: false,
          hasVoiceReference: true,
          imageEnabled: false,
          avatarData: null,
          createdAt: '',
          updatedAt: '',
        },
        shadowedAliases: [],
      });

      const mockInteraction = createMockSelectInteraction(
        'character::menu::test-char',
        'action-voice-toggle'
      );
      mockInteraction.deferUpdate = vi.fn();
      mockInteraction.editReply = vi.fn();

      await handleSelectMenu(mockInteraction);

      expect(api.updateCharacter).toHaveBeenCalledWith(
        'test-char',
        { voiceEnabled: false },
        expect.any(Object),
        expect.any(Object)
      );
      // Dashboard should be rebuilt with updated state
      expect(mockInteraction.editReply).toHaveBeenCalled();
    });

    it('should handle action-avatar selection with prompt', async () => {
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'menu',
        entityId: 'test-char',
      });

      const mockInteraction = createMockSelectInteraction(
        'character::menu::test-char',
        'action-avatar'
      );

      await handleSelectMenu(mockInteraction);

      expect(mockInteraction.reply).toHaveBeenCalledWith({
        content: expect.stringContaining('/character avatar'),
        flags: MessageFlags.Ephemeral,
      });
    });
  });

  describe('handleButton', () => {
    const createMockButtonInteraction = (customId: string) =>
      ({
        customId,
        user: { id: 'user-123' },
        message: { id: 'msg-123' },
        channelId: 'channel-123',
        update: vi.fn(),
        deferUpdate: vi.fn(),
        editReply: vi.fn(),
      }) as unknown as ButtonInteraction;

    // Note: List/sort pagination tests removed - browse pagination is now handled in index.ts

    it('should handle view pagination button', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue({
        command: 'character',
        action: 'view',
        characterId: 'test-char',
        viewPage: 2,
      });

      const mockInteraction = createMockButtonInteraction('character:view:test-char:2');

      await handleButton(mockInteraction);

      expect(viewModule.handleViewPagination).toHaveBeenCalledWith(
        mockInteraction,
        'test-char',
        2,
        expect.any(Object)
      );
    });

    it('should dispatch the view Edit button to handleViewEdit', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue({
        command: 'character',
        action: 'view-edit',
        characterId: 'test-char',
      });

      const mockInteraction = createMockButtonInteraction('character::view-edit::test-char');

      await handleButton(mockInteraction);

      expect(viewEditModule.handleViewEdit).toHaveBeenCalledWith(
        mockInteraction,
        'test-char',
        expect.any(Object)
      );
    });

    it('should handle expand field button', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue({
        command: 'character',
        action: 'expand',
        characterId: 'test-char',
        fieldName: 'personalityTraits',
      });

      const mockInteraction = createMockButtonInteraction(
        'character:expand:test-char:personalityTraits'
      );

      await handleButton(mockInteraction);

      expect(viewModule.handleExpandField).toHaveBeenCalledWith(
        mockInteraction,
        'test-char',
        'personalityTraits',
        expect.any(Object)
      );
    });

    it('should delegate to shared close handler', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'close',
        entityId: 'test-char',
      });

      const mockInteraction = createMockButtonInteraction('character::close::test-char');

      await handleButton(mockInteraction);

      // Verify delegation to shared handler
      expect(handleDashboardClose).toHaveBeenCalledWith(mockInteraction, 'character', 'test-char');
    });

    it('should handle refresh button', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'refresh',
        entityId: 'test-char',
      });

      vi.mocked(api.fetchCharacter).mockResolvedValue({
        id: 'uuid',
        name: 'Test',
        slug: 'test-char',
        displayName: null,
        isPublic: false,
        definitionPublic: false,
        definitionRedacted: false,
        tags: [],
        ownerId: 'user-123',
        characterInfo: '',
        personalityTraits: '',
        personalityTone: null,
        personalityAge: null,
        personalityAppearance: null,
        personalityLikes: null,
        personalityDislikes: null,
        conversationalGoals: null,
        conversationalExamples: null,
        errorMessage: null,
        birthMonth: null,
        birthDay: null,
        birthYear: null,
        voiceEnabled: false,
        hasVoiceReference: false,
        imageEnabled: false,
        avatarData: null,
        createdAt: '',
        updatedAt: '',
        canEdit: true,
      });

      const mockInteraction = createMockButtonInteraction('character::refresh::test-char');

      await handleButton(mockInteraction);

      expect(mockInteraction.deferUpdate).toHaveBeenCalled();
      expect(api.fetchCharacter).toHaveBeenCalledWith(
        'test-char',
        expect.any(Object),
        expect.any(Object)
      );
      expect(mockInteraction.editReply).toHaveBeenCalled();
    });

    it('should handle character not found on refresh', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'refresh',
        entityId: 'nonexistent',
      });

      // Explicitly null out the shared session-get mock. `vi.clearAllMocks` in
      // beforeEach wipes call history but preserves implementations set by
      // earlier tests in this suite (e.g. the modal-submit test seeds
      // browseContext). Without this reset, renderTerminalScreen would see a
      // leaked browseContext and render the Back-to-Browse button instead of
      // the clean terminal expected here.
      vi.mocked(dashboardUtils.getSessionManager().get).mockResolvedValue(null);
      vi.mocked(api.fetchCharacter).mockResolvedValue(null);

      const mockInteraction = createMockButtonInteraction('character::refresh::nonexistent');

      await handleButton(mockInteraction);

      expect(mockInteraction.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Character not found'),
        embeds: [],
        components: [],
      });
    });

    // Truncation-warning button dispatch — verifies the router in
    // `handleButton` maps the three underscore-delimited action names to
    // the correct downstream handlers in truncationWarning.ts. A typo in
    // any of these action strings would otherwise be invisible because
    // the handlers are tested separately in truncationWarning.test.ts.
    it('should route edit_truncated to handleEditTruncatedButton', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'edit_truncated',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockButtonInteraction(
        'character::edit_truncated::test-char::identity'
      );

      await handleButton(mockInteraction);

      expect(truncationWarning.handleEditTruncatedButton).toHaveBeenCalledWith(
        mockInteraction,
        'test-char',
        'identity'
      );
    });

    it('should route view_full to handleViewFullButton', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'view_full',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockButtonInteraction(
        'character::view_full::test-char::identity'
      );

      await handleButton(mockInteraction);

      expect(truncationWarning.handleViewFullButton).toHaveBeenCalledWith(
        mockInteraction,
        'test-char',
        'identity'
      );
    });

    it('should route open_editor to handleOpenEditorButton', async () => {
      // Step 2 of the two-click Edit-with-Truncation flow. The button's
      // customId carries entity + section so the handler can build the
      // modal with zero preamble — session is warmed by the preceding
      // edit_truncated click.
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'open_editor',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockButtonInteraction(
        'character::open_editor::test-char::identity'
      );

      await handleButton(mockInteraction);

      expect(truncationWarning.handleOpenEditorButton).toHaveBeenCalledWith(
        mockInteraction,
        'test-char',
        'identity'
      );
    });

    it('should route cancel_edit to handleCancelEditButton', async () => {
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'cancel_edit',
        entityId: 'test-char',
        sectionId: 'identity',
      });

      const mockInteraction = createMockButtonInteraction(
        'character::cancel_edit::test-char::identity'
      );

      await handleButton(mockInteraction);

      expect(truncationWarning.handleCancelEditButton).toHaveBeenCalledWith(mockInteraction);
    });

    it('should NOT call edit_truncated handler when sectionId is missing', async () => {
      // The router guards with `sectionId !== undefined`. Without a sectionId
      // the handler would crash trying to build the modal, so the branch
      // falls through silently.
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'edit_truncated',
        entityId: 'test-char',
        sectionId: undefined,
      });

      const mockInteraction = createMockButtonInteraction('character::edit_truncated::test-char');

      await handleButton(mockInteraction);

      expect(truncationWarning.handleEditTruncatedButton).not.toHaveBeenCalled();
    });

    it('should NOT call view_full handler when sectionId is missing', async () => {
      // Parallel guard: same `sectionId !== undefined` check as edit_truncated.
      // A typo that drops the guard or rewrites the action key would pass CI
      // without this test because the downstream handler tolerates missing
      // section context via sectionContext's ephemeral error path.
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'view_full',
        entityId: 'test-char',
        sectionId: undefined,
      });

      const mockInteraction = createMockButtonInteraction('character::view_full::test-char');

      await handleButton(mockInteraction);

      expect(truncationWarning.handleViewFullButton).not.toHaveBeenCalled();
    });

    it('should NOT call open_editor handler when sectionId is missing', async () => {
      // Parallel guard for the two-click flow's step 2. Missing sectionId
      // here means the button customId was malformed, which the router
      // handles by falling through silently rather than invoking showModal
      // on undefined section context (which would throw).
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);
      vi.mocked(dashboardUtils.parseDashboardCustomId).mockReturnValue({
        entityType: 'character',
        action: 'open_editor',
        entityId: 'test-char',
        sectionId: undefined,
      });

      const mockInteraction = createMockButtonInteraction('character::open_editor::test-char');

      await handleButton(mockInteraction);

      expect(truncationWarning.handleOpenEditorButton).not.toHaveBeenCalled();
    });
  });

  describe('isCharacterDashboardInteraction', () => {
    it('should return true for dashboard-specific actions', () => {
      vi.mocked(dashboardUtils.isDashboardInteraction).mockReturnValue(true);

      // Test each dashboard action
      const dashboardActions = [
        'menu',
        'modal',
        'close',
        'refresh',
        'back',
        'delete',
        'delete_confirm',
        'delete_cancel',
        'edit_truncated',
        'view_full',
        'open_editor',
        'cancel_edit',
      ];

      for (const action of dashboardActions) {
        vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue({
          command: 'character',
          action,
          characterId: 'test-char',
        });

        expect(isCharacterDashboardInteraction(`character::${action}::test-char`)).toBe(true);
      }
    });

    it('should return false for non-character customId', () => {
      vi.mocked(dashboardUtils.isDashboardInteraction).mockReturnValue(false);

      expect(isCharacterDashboardInteraction('persona::menu::test')).toBe(false);
    });

    it('should return false for non-dashboard character actions', () => {
      vi.mocked(dashboardUtils.isDashboardInteraction).mockReturnValue(true);

      // Browse actions should NOT be matched
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue({
        command: 'character',
        action: 'browse',
        page: 0,
      });
      expect(isCharacterDashboardInteraction('character::browse::0::all::date::')).toBe(false);

      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue({
        command: 'character',
        action: 'browse-select',
      });
      expect(isCharacterDashboardInteraction('character::browse-select')).toBe(false);

      // List action should NOT be matched
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue({
        command: 'character',
        action: 'list',
        page: 0,
      });
      expect(isCharacterDashboardInteraction('character::list::0')).toBe(false);
    });

    it('should return false if parse returns null', () => {
      vi.mocked(dashboardUtils.isDashboardInteraction).mockReturnValue(true);
      vi.mocked(customIds.CharacterCustomIds.parse).mockReturnValue(null);

      expect(isCharacterDashboardInteraction('character::invalid')).toBe(false);
    });
  });
});
