/**
 * Tests for dashboardDeleteHandlers
 *
 * Tests handleDeleteAction (show confirmation) and handleDeleteButton (confirm/cancel).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageFlags } from 'discord.js';
import type { ButtonInteraction } from 'discord.js';
import type { EnvConfig } from '@tzurot/common-types/config/config';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import type { UserClient } from '@tzurot/clients';

// Mock dependencies
vi.mock('./api.js', () => ({
  fetchCharacter: vi.fn(),
}));

interface StubUserClient {
  getPersonalityDeletePreview: ReturnType<typeof vi.fn>;
  deletePersonality: ReturnType<typeof vi.fn>;
}

const stub: StubUserClient = {
  getPersonalityDeletePreview: vi.fn(),
  deletePersonality: vi.fn(),
};

vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: vi.fn(() => ({ userClient: stub as unknown as UserClient })),
}));

vi.mock('../../utils/confirmation/confirmAction.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/confirmation/confirmAction.js')>(
    '../../utils/confirmation/confirmAction.js'
  );
  return {
    ...actual,
    buildDeleteConfirmation: vi.fn().mockReturnValue({
      embed: { data: { title: 'mock-full-delete' } },
      components: [{ type: 1 }],
    }),
  };
});

vi.mock('../../utils/dashboard/messages.js', () => ({
  DASHBOARD_MESSAGES: {
    NOT_FOUND: (type: string) => `${type} not found`,
    NO_PERMISSION: (action: string) => `No permission to ${action}`,
    CANCEL_LABEL: 'Cancel',
  },
  formatSuccessBanner: (verb: string, name: string) => `✅ **${verb}** · ${name}`,
}));

vi.mock('../../utils/customIds.js', () => ({
  CharacterCustomIds: {
    deleteConfirm: (slug: string) => `character::delete_confirm::${slug}`,
    deleteCancel: (slug: string) => `character::delete_cancel::${slug}`,
  },
}));

const mockSessionGet = vi.fn();
vi.mock('../../utils/dashboard/SessionManager.js', () => ({
  getSessionManager: () => ({
    get: mockSessionGet,
    set: vi.fn(),
    delete: vi.fn(),
  }),
}));

const mockRenderPostActionScreen = vi.fn();
vi.mock('../../utils/dashboard/postActionScreen.js', () => ({
  renderPostActionScreen: (...args: unknown[]) => mockRenderPostActionScreen(...args),
}));

const mockInvalidateUserCache = vi.fn();
vi.mock('../../utils/autocomplete/autocompleteCache.js', () => ({
  invalidateUserCache: (...args: unknown[]) => mockInvalidateUserCache(...args),
}));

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

import { fetchCharacter } from './api.js';
import { buildDeleteConfirmation } from '../../utils/confirmation/confirmAction.js';
import { handleDeleteAction, handleDeleteButton } from './dashboardDeleteHandlers.js';

function createMockButtonInteraction(overrides?: Partial<ButtonInteraction>): ButtonInteraction {
  return {
    customId: 'character::delete::test-char',
    user: { id: 'user-123', username: 'testuser' },
    message: { id: 'msg-123' },
    channelId: 'channel-123',
    reply: vi.fn(),
    update: vi.fn(),
    editReply: vi.fn(),
    followUp: vi.fn(),
    deferUpdate: vi.fn(),
    ...overrides,
  } as unknown as ButtonInteraction;
}

describe('dashboardDeleteHandlers', () => {
  const mockConfig = { GATEWAY_URL: 'http://localhost:3000' } as EnvConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    stub.getPersonalityDeletePreview.mockReset();
    stub.deletePersonality.mockReset();
    mockSessionGet.mockReset();
    mockRenderPostActionScreen.mockReset();
    // Default: unused character (full delete)
    stub.getPersonalityDeletePreview.mockResolvedValue({
      ok: true,
      data: {
        slug: 'test-char',
        name: 'Test Character',
        otherUsersWithData: 0,
        willRetain: false,
      },
    });
    // Default: no session (simulates dashboard opened via /character view with
    // no browseContext). Individual tests override when they need a session.
    mockSessionGet.mockResolvedValue(null);
  });

  describe('handleDeleteAction', () => {
    it('should show not found message when character does not exist', async () => {
      vi.mocked(fetchCharacter).mockResolvedValue(null);
      const interaction = createMockButtonInteraction();

      await handleDeleteAction(interaction, 'test-char', mockConfig);

      // 3-sec budget guard: handler defers FIRST, then does the gateway fetch,
      // then uses followUp for the ephemeral error branches.
      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith({
        content: 'Character not found',
        flags: MessageFlags.Ephemeral,
      });
    });

    it('should show no permission message when user cannot edit', async () => {
      vi.mocked(fetchCharacter).mockResolvedValue({
        name: 'Test Character',
        canEdit: false,
      } as ReturnType<typeof fetchCharacter> extends Promise<infer T> ? NonNullable<T> : never);
      const interaction = createMockButtonInteraction();

      await handleDeleteAction(interaction, 'test-char', mockConfig);

      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith({
        content: 'No permission to delete this character',
        flags: MessageFlags.Ephemeral,
      });
    });

    it('should show full-delete confirmation dialog when character is unused', async () => {
      vi.mocked(fetchCharacter).mockResolvedValue({
        name: 'Test Character',
        displayName: 'Test Display',
        canEdit: true,
      } as ReturnType<typeof fetchCharacter> extends Promise<infer T> ? NonNullable<T> : never);
      const interaction = createMockButtonInteraction();

      await handleDeleteAction(interaction, 'test-char', mockConfig);

      // After deferUpdate, the confirmation dialog is sent via editReply
      // (which edits the deferred placeholder message in place), not update.
      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(stub.getPersonalityDeletePreview).toHaveBeenCalledWith('test-char');
      expect(buildDeleteConfirmation).toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith({
        embeds: [{ data: { title: 'mock-full-delete' } }],
        components: [{ type: 1 }],
      });
    });

    it('should show full-delete confirmation when bot owner deletes a held character (willRetain=false despite otherUsersWithData>0)', async () => {
      vi.mocked(fetchCharacter).mockResolvedValue({
        name: 'Held Character',
        displayName: 'Held Display',
        canEdit: true,
      } as ReturnType<typeof fetchCharacter> extends Promise<infer T> ? NonNullable<T> : never);
      stub.getPersonalityDeletePreview.mockResolvedValue({
        ok: true,
        data: {
          slug: 'held-char',
          name: 'Held Character',
          otherUsersWithData: 3,
          willRetain: false,
        },
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteAction(interaction, 'held-char', mockConfig);

      expect(buildDeleteConfirmation).toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith({
        embeds: [{ data: { title: 'mock-full-delete' } }],
        components: [{ type: 1 }],
      });
    });

    it('should show singular retained-character warning when 1 other person has data', async () => {
      vi.mocked(fetchCharacter).mockResolvedValue({
        name: 'Shared Char',
        displayName: 'Shared_Char',
        canEdit: true,
      } as ReturnType<typeof fetchCharacter> extends Promise<infer T> ? NonNullable<T> : never);
      stub.getPersonalityDeletePreview.mockResolvedValue({
        ok: true,
        data: {
          slug: 'shared-char',
          name: 'Shared Char',
          otherUsersWithData: 1,
          willRetain: true,
        },
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteAction(interaction, 'shared-char', mockConfig);

      expect(buildDeleteConfirmation).not.toHaveBeenCalled();
      const replyCall = vi.mocked(interaction.editReply).mock.calls[0][0] as unknown as {
        embeds: { data: { title: string; description: string; color: number } }[];
        components: { components: { data: { custom_id: string; label: string } }[] }[];
      };
      expect(replyCall.embeds[0].data.title).toBe('⚠️ Delete Character?');
      expect(replyCall.embeds[0].data.color).toBe(DISCORD_COLORS.ERROR);
      expect(replyCall.embeds[0].data.description).toBe(
        [
          'Are you sure you want to delete **Shared\\_Char**?',
          '',
          '**1 other person has history or memories with Shared\\_Char.** It will be kept for them and closed to new people, and you will lose access to edit or remove it.',
          '',
          '**Deleted now:** your own conversation history, memories, settings, and aliases with Shared\\_Char.',
          "**Kept:** the character itself, including its description and avatar, and other people's data.",
          '',
          'If something in it is private, edit it out before you delete, or ask the bot owner to remove it.',
          '',
          'This action cannot be undone.',
        ].join('\n')
      );
      const buttons = replyCall.components[0].components.map(c => ({
        id: c.data.custom_id,
        label: c.data.label,
      }));
      expect(buttons).toEqual([
        { id: 'character::delete_cancel::shared-char', label: 'Cancel' },
        { id: 'character::delete_confirm::shared-char', label: 'Delete Forever' },
      ]);
    });

    it('should show plural retained-character warning when multiple other people have data', async () => {
      vi.mocked(fetchCharacter).mockResolvedValue({
        name: 'Popular Char',
        displayName: 'Popular Char',
        canEdit: true,
      } as ReturnType<typeof fetchCharacter> extends Promise<infer T> ? NonNullable<T> : never);
      stub.getPersonalityDeletePreview.mockResolvedValue({
        ok: true,
        data: {
          slug: 'popular-char',
          name: 'Popular Char',
          otherUsersWithData: 4,
          willRetain: true,
        },
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteAction(interaction, 'popular-char', mockConfig);

      const replyCall = vi.mocked(interaction.editReply).mock.calls[0][0] as unknown as {
        embeds: { data: { description: string } }[];
      };
      expect(replyCall.embeds[0].data.description).toContain(
        '**4 other people have history or memories with Popular Char.** It will be kept for them and closed to new people, and you will lose access to edit or remove it.'
      );
    });

    it('should reply with ephemeral error and never show a confirmation embed when preview fails', async () => {
      vi.mocked(fetchCharacter).mockResolvedValue({
        name: 'Test Character',
        displayName: 'Test Display',
        canEdit: true,
      } as ReturnType<typeof fetchCharacter> extends Promise<infer T> ? NonNullable<T> : never);
      stub.getPersonalityDeletePreview.mockResolvedValue({
        ok: false,
        kind: 'http',
        status: 503,
        error: 'Gateway unavailable',
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteAction(interaction, 'test-char', mockConfig);

      expect(interaction.followUp).toHaveBeenCalledWith({
        content: expect.stringContaining('Gateway unavailable'),
        flags: MessageFlags.Ephemeral,
      });
      expect(interaction.editReply).not.toHaveBeenCalled();
    });
  });

  describe('handleDeleteButton', () => {
    it('should cancel deletion when not confirmed', async () => {
      const interaction = createMockButtonInteraction();

      await handleDeleteButton(interaction, 'test-char', false);

      expect(interaction.update).toHaveBeenCalledWith({
        content: expect.stringContaining('Deletion cancelled'),
        embeds: [],
        components: [],
      });
      expect(stub.deletePersonality).not.toHaveBeenCalled();
      expect(mockInvalidateUserCache).not.toHaveBeenCalled();
    });

    it('should delete character when confirmed (retained=false)', async () => {
      stub.deletePersonality.mockResolvedValue({
        ok: true,
        data: {
          deletedCounts: {
            conversationHistory: 5,
            memories: 3,
            pendingMemories: 0,
            channelSettings: 1,
            aliases: 0,
          },
          deletedName: 'Test Character',
          deletedSlug: 'test-char',
          retained: false,
        },
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteButton(interaction, 'test-char', true);

      // Ack via deferUpdate (no intermediate progress message).
      expect(interaction.deferUpdate).toHaveBeenCalled();
      expect(stub.deletePersonality).toHaveBeenCalledWith('test-char');
      expect(mockInvalidateUserCache).toHaveBeenCalledWith('user-123');
      // Success goes through renderPostActionScreen — the helper decides
      // success-with-rebuild vs clean-terminal based on browseContext.
      expect(mockRenderPostActionScreen).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            entityType: 'character',
            entityId: 'test-char',
            browseContext: undefined,
          }),
          outcome: expect.objectContaining({
            kind: 'success',
            banner: expect.stringContaining('Test Character'),
          }),
        })
      );
    });

    it('should show verbatim retained banner when confirmed delete retains a shared character', async () => {
      stub.deletePersonality.mockResolvedValue({
        ok: true,
        data: {
          deletedCounts: {
            conversationHistory: 2,
            memories: 1,
            pendingMemories: 0,
            channelSettings: 0,
            aliases: 1,
          },
          deletedName: 'Shared_Char',
          deletedSlug: 'shared-char',
          retained: true,
        },
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteButton(interaction, 'shared-char', true);

      expect(mockInvalidateUserCache).toHaveBeenCalledWith('user-123');
      expect(mockRenderPostActionScreen).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: {
            kind: 'success',
            banner:
              '**Shared\\_Char** was removed from your account. Your own history, memories, settings, and aliases with it were deleted; the character itself was kept for the other people who have data with it and closed to new people.',
          },
        })
      );
    });

    it('should carry browseContext from session into the post-action screen', async () => {
      const browseContext = { page: 2, filter: 'all', sort: 'date' };
      mockSessionGet.mockResolvedValue({ data: { browseContext } });
      stub.deletePersonality.mockResolvedValue({
        ok: true,
        data: {
          deletedCounts: {
            conversationHistory: 0,
            memories: 0,
            pendingMemories: 0,
            channelSettings: 0,
            aliases: 0,
          },
          deletedName: 'Test Character',
          deletedSlug: 'test-char',
          retained: false,
        },
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteButton(interaction, 'test-char', true);

      expect(mockRenderPostActionScreen).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({ browseContext }),
        })
      );
    });

    it('should show error on API failure', async () => {
      stub.deletePersonality.mockResolvedValue({
        ok: false,
        error: 'Character not found',
      });
      const interaction = createMockButtonInteraction();

      await handleDeleteButton(interaction, 'test-char', true);

      expect(mockInvalidateUserCache).not.toHaveBeenCalled();
      expect(mockRenderPostActionScreen).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: expect.objectContaining({
            kind: 'error',
            content: expect.stringContaining('Failed to delete'),
          }),
        })
      );
    });

    // Schema validation is now performed inside the typed client (against
    // DeletePersonalityResponseSchema in the route manifest), not at the
    // handler level. If the gateway returns a malformed response the typed
    // client surfaces it as `result.ok === false`, exercised by the API
    // failure test above. The handler no longer has a
    // safeParse fallback branch — removed when the migration eliminated
    // the local `DeletePersonalityResponseSchema.safeParse` call.

    // A network-level throw from inside `callGateway` (DNS failure, abort)
    // surfaces as a graceful error message, not an unhandled rejection
    // bubbling out to CommandHandler's generic reply.
    it('should render graceful error when typed client throws', async () => {
      stub.deletePersonality.mockRejectedValueOnce(new Error('network down'));
      const interaction = createMockButtonInteraction();

      await handleDeleteButton(interaction, 'test-char', true);

      expect(mockInvalidateUserCache).not.toHaveBeenCalled();
      expect(mockRenderPostActionScreen).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: expect.objectContaining({
            kind: 'error',
            content: expect.stringContaining('error occurred'),
          }),
        })
      );
    });
  });
});
