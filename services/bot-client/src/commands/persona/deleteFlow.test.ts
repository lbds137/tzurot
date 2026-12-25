/**
 * Tests for Persona Delete Confirmation Flow (Tier-B typed-phrase confirmation)
 *
 * Exercises the real `confirmDestructive.ts` factory end-to-end with only the
 * gateway (`clientsFor`) and Redis session (`SessionManager`) boundaries mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ButtonStyle, MessageFlags } from 'discord.js';
import {
  PERSONA_DELETE_OPERATION,
  buildPersonaDeleteWarning,
  handlePersonaDeleteButton,
  handlePersonaDeleteModal,
} from './deleteFlow.js';
import { DestructiveCustomIds } from '../../utils/customIds.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';

const TEST_PERSONA_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const TEST_USER_ID = '123456789';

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

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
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
});

describe('handlePersonaDeleteButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function createButtonInteraction(customId: string) {
    return {
      customId,
      user: { id: TEST_USER_ID },
      message: {
        interactionMetadata: { user: { id: TEST_USER_ID } },
      },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
      showModal: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
    };
  }

  it('cancels deletion on cancel_button click', async () => {
    const interaction = createButtonInteraction(
      DestructiveCustomIds.cancelButton('persona', PERSONA_DELETE_OPERATION, TEST_PERSONA_ID)
    );

    await handlePersonaDeleteButton(
      interaction as unknown as Parameters<typeof handlePersonaDeleteButton>[0]
    );

    expect(interaction.update).toHaveBeenCalledWith({
      content: 'Deletion cancelled.',
      embeds: [],
      components: [],
    });
    expect(interaction.showModal).not.toHaveBeenCalled();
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

  it('deletes the persona, cleans up the dashboard session, and renders the success banner on DELETE', async () => {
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

  it('still succeeds if dashboard session cleanup fails after persona deletion', async () => {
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
      content: expect.stringContaining('Deleted persona'),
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

  it('renders gateway rejection error and does not delete session when deletePersona fails', async () => {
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
