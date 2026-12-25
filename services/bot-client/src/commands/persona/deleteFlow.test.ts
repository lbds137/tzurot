/**
 * Tests for Persona Delete Confirmation Flow (Tier-B typed-phrase confirmation)
 *
 * Exercises the real `confirmDestructive.ts` factory end-to-end with only the
 * gateway (`clientsFor`) and Redis session (`SessionManager`) boundaries mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ButtonStyle, MessageFlags } from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import {
  PERSONA_DELETE_OPERATION,
  buildPersonaDeleteWarning,
  handlePersonaDeleteButton,
  handlePersonaDeleteModal,
} from './deleteFlow.js';
import { DestructiveCustomIds } from '../../utils/customIds.js';
import {
  registerBrowseRebuilder,
  clearBrowseRegistry,
} from '../../utils/dashboard/browseRebuilderRegistry.js';
import type { BrowseContext } from '../../utils/dashboard/types.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';

const TEST_PERSONA_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const TEST_USER_ID = '123456789';
const OTHER_USER_ID = '999999999';

const clientsForMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

const mockSessionGet = vi.fn();
const mockSessionDelete = vi.fn();
vi.mock('../../utils/dashboard/SessionManager.js', () => ({
  getSessionManager: () => ({
    get: mockSessionGet,
    delete: mockSessionDelete,
  }),
}));

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLoggerWarn,
      error: vi.fn(),
    }),
  };
});

interface DeleteClientStub {
  deletePersona: ReturnType<typeof vi.fn>;
}

function makeStub(): DeleteClientStub {
  return {
    deletePersona: vi.fn(),
  };
}

describe('buildPersonaDeleteWarning', () => {
  it('renders the exact approved warning copy including pinned clause when lockedMemories > 0', () => {
    const { embeds, components } = buildPersonaDeleteWarning(TEST_PERSONA_ID, 'Night Owl', {
      messages: 142,
      memories: 19,
      lockedMemories: 4,
    });

    expect(embeds).toHaveLength(1);
    const embedJson = embeds[0].toJSON();
    expect(embedJson.title).toBe('Delete Persona: Night Owl');
    expect(embedJson.description).toBe(
      '**This action is PERMANENT and cannot be undone!**\n\n' +
        'Deleting **Night Owl** will permanently delete:\n' +
        '• **142** conversation message(s)\n' +
        '• **19** long-term memories (including **4** pinned)\n' +
        '• Facts, recaps, and history settings tied to this persona\n' +
        '• Any character-specific overrides using this persona\n\n' +
        'To confirm, click **Delete Forever** and type `DELETE`.'
    );

    expect(components).toHaveLength(1);
    const rowJson = components[0].toJSON();
    expect(rowJson.components).toHaveLength(2);
    expect(rowJson.components[0]).toMatchObject({
      custom_id: DestructiveCustomIds.cancelButton(
        'persona',
        PERSONA_DELETE_OPERATION,
        TEST_PERSONA_ID
      ),
      label: 'Cancel',
      style: ButtonStyle.Secondary,
    });
    expect(rowJson.components[1]).toMatchObject({
      custom_id: DestructiveCustomIds.confirmButton(
        'persona',
        PERSONA_DELETE_OPERATION,
        TEST_PERSONA_ID
      ),
      label: 'Delete Forever',
      style: ButtonStyle.Danger,
    });
  });

  it('omits the pinned clause when lockedMemories is 0', () => {
    const { embeds } = buildPersonaDeleteWarning(TEST_PERSONA_ID, 'Day Walker', {
      messages: 0,
      memories: 5,
      lockedMemories: 0,
    });

    const embedJson = embeds[0].toJSON();
    expect(embedJson.title).toBe('Delete Persona: Day Walker');
    expect(embedJson.description).toBe(
      '**This action is PERMANENT and cannot be undone!**\n\n' +
        'Deleting **Day Walker** will permanently delete:\n' +
        '• **0** conversation message(s)\n' +
        '• **5** long-term memories\n' +
        '• Facts, recaps, and history settings tied to this persona\n' +
        '• Any character-specific overrides using this persona\n\n' +
        'To confirm, click **Delete Forever** and type `DELETE`.'
    );
    expect(embedJson.description).not.toContain('pinned');
  });

  it('escapes markdown in the persona name inside the warning description', () => {
    const { embeds } = buildPersonaDeleteWarning(
      TEST_PERSONA_ID,
      '*Rogue* [Link](https://example.com)',
      { messages: 1, memories: 2, lockedMemories: 0 }
    );

    const embedJson = embeds[0].toJSON();
    expect(embedJson.title).toBe('Delete Persona: *Rogue* [Link](https://example.com)');
    expect(embedJson.description).toContain(
      'Deleting **\\*Rogue\\* \\[Link](https://example.com)** will permanently delete:'
    );
  });

  it('clamps a 255-char persona name title to DISCORD_LIMITS.EMBED_TITLE without throwing', () => {
    const longName = 'A'.repeat(255);
    const { embeds } = buildPersonaDeleteWarning(TEST_PERSONA_ID, longName, {
      messages: 0,
      memories: 0,
      lockedMemories: 0,
    });

    const embedJson = embeds[0].toJSON();
    expect(embedJson.title).toBeDefined();
    expect(embedJson.title?.startsWith('Delete Persona: ')).toBe(true);
    expect(embedJson.title?.endsWith('\u2026')).toBe(true);
    expect(embedJson.title?.length).toBeLessThanOrEqual(DISCORD_LIMITS.EMBED_TITLE);
    expect(embedJson.title).toHaveLength(DISCORD_LIMITS.EMBED_TITLE);
  });
});

describe('handlePersonaDeleteButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function createButtonInteraction(customId: string, userId = TEST_USER_ID) {
    return {
      customId,
      user: { id: userId },
      message: {
        interactionMetadata: { user: { id: TEST_USER_ID } },
      },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
      showModal: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
    };
  }

  it('restores the persona dashboard on cancel_button click when session is live', async () => {
    mockSessionGet.mockResolvedValue({
      data: {
        id: TEST_PERSONA_ID,
        name: 'Night Owl',
        description: 'Nocturnal',
        preferredName: 'Owl',
        pronouns: 'they/them',
        content: 'Loves the night',
        isDefault: false,
      },
    });
    const interaction = createButtonInteraction(
      DestructiveCustomIds.cancelButton('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID)
    );

    await handlePersonaDeleteButton(
      interaction as unknown as Parameters<typeof handlePersonaDeleteButton>[0]
    );

    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(mockSessionGet).toHaveBeenCalledWith(TEST_USER_ID, 'persona', TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledWith({
      embeds: [expect.anything()],
      components: expect.arrayContaining([expect.anything()]),
    });
    const editCall = interaction.editReply.mock.calls[0][0] as {
      embeds: Array<{ toJSON: () => { title?: string } }>;
      components: unknown[];
    };
    expect(editCall.embeds[0].toJSON().title).toContain('Night Owl');
    expect(editCall.components.length).toBeGreaterThan(0);
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('shows session expired message on cancel_button click when session has expired', async () => {
    mockSessionGet.mockResolvedValue(null);
    const interaction = createButtonInteraction(
      DestructiveCustomIds.cancelButton('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID)
    );

    await handlePersonaDeleteButton(
      interaction as unknown as Parameters<typeof handlePersonaDeleteButton>[0]
    );

    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('/persona browse'),
      embeds: [],
      components: [],
    });
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('replies with validation error when cancel_button customId has no entityId', async () => {
    const interaction = createButtonInteraction(
      DestructiveCustomIds.cancelButton('persona', PERSONA_DELETE_OPERATION)
    );

    await handlePersonaDeleteButton(
      interaction as unknown as Parameters<typeof handlePersonaDeleteButton>[0]
    );

    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(mockSessionGet).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: expect.stringContaining('Malformed confirmation interaction'),
      flags: MessageFlags.Ephemeral,
    });
  });

  it('rejects a non-invoker clicking cancel_button without calling deferUpdate or sessionManager.get', async () => {
    const interaction = createButtonInteraction(
      DestructiveCustomIds.cancelButton('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      OTHER_USER_ID
    );

    await handlePersonaDeleteButton(
      interaction as unknown as Parameters<typeof handlePersonaDeleteButton>[0]
    );

    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(mockSessionGet).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: expect.stringContaining('only the original command invoker'),
      flags: MessageFlags.Ephemeral,
    });
  });

  it('opens the DELETE confirmation modal on confirm_button without calling deferUpdate', async () => {
    const interaction = createButtonInteraction(
      DestructiveCustomIds.confirmButton('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID)
    );

    await handlePersonaDeleteButton(
      interaction as unknown as Parameters<typeof handlePersonaDeleteButton>[0]
    );

    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);

    const modal = interaction.showModal.mock.calls[0][0].toJSON() as {
      custom_id: string;
      title: string;
      components: Array<{
        components: Array<{
          custom_id: string;
          label: string;
          placeholder: string;
        }>;
      }>;
    };
    expect(modal.custom_id).toBe(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID)
    );
    expect(modal.title).toBe('Confirm Deletion');
    expect(modal.components[0].components[0]).toMatchObject({
      custom_id: 'confirmation_phrase',
      label: 'Type: DELETE',
      placeholder: 'DELETE',
    });
  });

  it('ignores non-destructive customIds', async () => {
    const interaction = createButtonInteraction(`persona::delete::${TEST_PERSONA_ID}`);

    await handlePersonaDeleteButton(
      interaction as unknown as Parameters<typeof handlePersonaDeleteButton>[0]
    );

    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.showModal).not.toHaveBeenCalled();
  });
});

describe('handlePersonaDeleteModal', () => {
  let stub: DeleteClientStub;

  beforeEach(() => {
    vi.clearAllMocks();
    stub = makeStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
    mockSessionGet.mockResolvedValue({ data: { name: 'Night Owl' } });
    mockSessionDelete.mockResolvedValue(undefined);
  });

  afterEach(() => {
    clearBrowseRegistry();
  });

  function createModalInteraction(customId: string, phrase: string) {
    return {
      customId,
      user: { id: TEST_USER_ID },
      message: {
        interactionMetadata: { user: { id: TEST_USER_ID } },
        edit: vi.fn().mockResolvedValue(undefined),
      },
      fields: {
        getTextInputValue: vi.fn().mockReturnValue(phrase),
      },
      isFromMessage: vi.fn().mockReturnValue(true),
      update: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
    };
  }

  it('deletes the persona, cleans up the dashboard session, and renders the success banner without browseContext', async () => {
    stub.deletePersona.mockResolvedValue(makeOk({ message: 'Persona deleted' }));
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(interaction.update).toHaveBeenCalledWith({
      content: 'Deleting persona…',
      embeds: [],
      components: [],
    });
    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(mockSessionDelete).toHaveBeenCalledWith(TEST_USER_ID, 'persona', TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Deleted persona'),
      embeds: [],
      components: [],
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Night Owl'),
      embeds: [],
      components: [],
    });
  });

  it('rebuilds the browse view with success banner and deletes session when browseContext is present', async () => {
    const browseContext: BrowseContext = {
      source: 'browse',
      page: 1,
      filter: 'all',
      sort: 'name',
    };
    mockSessionGet.mockResolvedValue({
      data: { name: 'Night Owl', browseContext },
    });
    stub.deletePersona.mockResolvedValue(makeOk({ message: 'Persona deleted' }));

    const rebuiltView = {
      content: 'rebuilt browse view',
      embeds: [],
      components: [],
    };
    const rebuilder = vi.fn().mockResolvedValue(rebuiltView);
    registerBrowseRebuilder('persona', rebuilder);

    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(rebuilder).toHaveBeenCalledWith(
      interaction,
      browseContext,
      expect.stringContaining('Deleted persona')
    );
    expect(mockSessionDelete).toHaveBeenCalledWith(TEST_USER_ID, 'persona', TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledWith(rebuiltView);
  });

  it('keeps session alive and renders Back to Browse button on failure when browseContext is present', async () => {
    const browseContext: BrowseContext = {
      source: 'browse',
      page: 0,
      filter: 'all',
      sort: 'name',
    };
    mockSessionGet.mockResolvedValue({
      data: { name: 'Night Owl', browseContext },
    });
    stub.deletePersona.mockResolvedValue(
      makeErr(400, 'Cannot delete your default persona. Set a different default first.')
    );
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(mockSessionDelete).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const replyArg = interaction.editReply.mock.calls[0][0] as {
      content: string;
      embeds: unknown[];
      components: Array<{
        toJSON: () => { components: Array<{ custom_id: string; label: string }> };
      }>;
    };
    expect(replyArg.content).toContain('Cannot delete your default persona');
    expect(replyArg.components).toHaveLength(1);
    expect(replyArg.components[0].toJSON().components[0]).toMatchObject({
      custom_id: `persona::back::${TEST_PERSONA_ID}`,
      label: 'Back to Browse',
    });
  });

  it('falls back to "Persona" in the success banner when the session is missing/expired', async () => {
    mockSessionGet.mockResolvedValue(null);
    stub.deletePersona.mockResolvedValue(makeOk({ message: 'Persona deleted' }));
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringMatching(/Deleted persona.*Persona/),
      embeds: [],
      components: [],
    });
  });

  it('logs a warning, falls back to "Persona", and still deletes when sessionManager.get throws', async () => {
    mockSessionGet.mockRejectedValue(new Error('redis down'));
    stub.deletePersona.mockResolvedValue(makeOk({ message: 'Persona deleted' }));
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: TEST_USER_ID, entityId: TEST_PERSONA_ID }),
      'Failed to read persona session before delete'
    );
    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringMatching(/Deleted persona.*Persona/),
      embeds: [],
      components: [],
    });
  });

  it('renders outcome-honest appliedNotice when sessionManager.delete throws after persona deletion', async () => {
    stub.deletePersona.mockResolvedValue(makeOk({ message: 'Persona deleted' }));
    mockSessionDelete.mockRejectedValue(new Error('redis down'));
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'delete'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('The persona was deleted'),
      embeds: [],
      components: [],
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('/persona browse'),
      embeds: [],
      components: [],
    });
  });

  it('rejects a mismatched confirmation phrase without calling deletePersona', async () => {
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'WRONG'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).not.toHaveBeenCalled();
    expect(mockSessionDelete).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: expect.stringContaining('confirmation phrase did not match'),
      flags: MessageFlags.Ephemeral,
    });
  });

  it('renders gateway rejection error on failure without browseContext', async () => {
    stub.deletePersona.mockResolvedValue(
      makeErr(400, 'Cannot delete your default persona. Set a different default first.')
    );
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(mockSessionDelete).toHaveBeenCalledWith(TEST_USER_ID, 'persona', TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Cannot delete your default persona'),
      embeds: [],
      components: [],
    });
  });

  it('falls back to gateway rejection error via editReply when renderPostActionScreen throws on failure', async () => {
    stub.deletePersona.mockResolvedValue(
      makeErr(400, 'Cannot delete your default persona. Set a different default first.')
    );
    mockSessionDelete.mockRejectedValue(new Error('redis down'));
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).toHaveBeenCalledWith(TEST_PERSONA_ID);
    expect(mockSessionDelete).toHaveBeenCalledWith(TEST_USER_ID, 'persona', TEST_PERSONA_ID);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Cannot delete your default persona'),
      embeds: [],
      components: [],
    });
  });

  it('replies with validation error when modal customId has no entityId', async () => {
    const interaction = createModalInteraction(
      DestructiveCustomIds.modalSubmit('persona', PERSONA_DELETE_OPERATION),
      'DELETE'
    );

    await handlePersonaDeleteModal(
      interaction as unknown as Parameters<typeof handlePersonaDeleteModal>[0]
    );

    expect(stub.deletePersona).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: expect.stringContaining('Malformed confirmation interaction'),
      flags: MessageFlags.Ephemeral,
    });
  });
});
