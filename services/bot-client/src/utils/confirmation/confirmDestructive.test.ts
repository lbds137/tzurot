/**
 * Tests for Tier-B destructive confirmation (typed-phrase flow).
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { ButtonStyle, EmbedBuilder, MessageFlags, escapeMarkdown } from 'discord.js';
import type {
  APIButtonComponentWithCustomId,
  ButtonInteraction,
  ModalSubmitInteraction,
} from 'discord.js';
import { DestructiveCustomIds } from '../customIds.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { renderSpec } from '../../ux/render/render.js';
import {
  buildDestructiveWarning,
  buildConfirmationModal,
  handleDestructiveCancel,
  handleDestructiveConfirmButton,
  handleDestructiveModalSubmit,
  validateConfirmationPhrase,
  createHardDeleteConfig,
  dynamicDeletePhrase,
  hardDeleteModalDisplay,
  FIXED_DELETE_PHRASE,
  type DestructiveConfirmationConfig,
} from './confirmDestructive.js';

const { mockLoggerError } = vi.hoisted(() => ({ mockLoggerError: vi.fn() }));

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
      error: mockLoggerError,
    }),
  };
});

const INVOKER = '123456789012345678';
const OTHER_USER = '999999999999999999';

const testConfig: DestructiveConfirmationConfig = {
  source: 'history',
  operation: 'hard-delete',
  entityId: 'test-personality|555',
  warningTitle: 'Delete History',
  warningDescription: 'This will permanently delete your conversation history.',
  buttonLabel: 'Delete Forever',
  modalTitle: 'Confirm Deletion',
  confirmationLabel: 'Type: DELETE',
  confirmationPhrase: 'DELETE',
  confirmationPlaceholder: 'DELETE',
};

const display = hardDeleteModalDisplay('test', 'DELETE');

function buttonInteraction(
  customId: string,
  userId: string = INVOKER,
  options: { noMetadata?: boolean } = {}
): ButtonInteraction & {
  reply: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  showModal: ReturnType<typeof vi.fn>;
} {
  return {
    customId,
    user: { id: userId },
    // Invoker ownership is read from the parent message's metadata (the
    // original slash invoker), never from the customId.
    message:
      options.noMetadata === true
        ? { interactionMetadata: null }
        : { interactionMetadata: { user: { id: INVOKER } } },
    reply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    showModal: vi.fn().mockResolvedValue(undefined),
  } as unknown as ButtonInteraction & {
    reply: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    showModal: ReturnType<typeof vi.fn>;
  };
}

function modalInteraction(
  customId: string,
  typed: string,
  options: { userId?: string; fromMessage?: boolean; parentEditThrows?: boolean } = {}
): ModalSubmitInteraction & {
  reply: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  editReply: ReturnType<typeof vi.fn>;
  message: { edit: ReturnType<typeof vi.fn> } | null;
} {
  const parentEdit =
    options.parentEditThrows === true
      ? vi.fn().mockRejectedValue(new Error('parent gone'))
      : vi.fn().mockResolvedValue(undefined);
  return {
    customId,
    user: { id: options.userId ?? INVOKER },
    fields: { getTextInputValue: vi.fn().mockReturnValue(typed) },
    isFromMessage: vi.fn().mockReturnValue(options.fromMessage ?? true),
    message: { edit: parentEdit, interactionMetadata: { user: { id: INVOKER } } },
    reply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as ModalSubmitInteraction & {
    reply: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    editReply: ReturnType<typeof vi.fn>;
    message: { edit: ReturnType<typeof vi.fn> } | null;
  };
}

describe('buildDestructiveWarning', () => {
  it('orders buttons Cancel first, Danger last', () => {
    const result = buildDestructiveWarning(testConfig);
    const buttons = result.components[0].components.map(
      b => b.data as APIButtonComponentWithCustomId
    );

    expect(buttons).toHaveLength(2);
    expect(buttons[0].style).toBe(ButtonStyle.Secondary);
    expect(buttons[0].label).toBe('Cancel');
    expect(buttons[1].style).toBe(ButtonStyle.Danger);
    expect(buttons[1].label).toBe('Delete Forever');
  });

  it('carries source, operation, and entity in the custom IDs', () => {
    const result = buildDestructiveWarning(testConfig);
    const [cancel, confirm] = result.components[0].components.map(
      b => (b.data as APIButtonComponentWithCustomId).custom_id
    );

    expect(confirm).toBe('history::destructive::confirm_button::hard-delete::test-personality|555');
    expect(cancel).toBe('history::destructive::cancel_button::hard-delete::test-personality|555');
  });

  it('renders the warning embed title and description', () => {
    const result = buildDestructiveWarning(testConfig);

    expect(result.embeds[0].data.title).toBe('Delete History');
    expect(result.embeds[0].data.description).toBe(
      'This will permanently delete your conversation history.'
    );
  });

  it('builds within the customId budget for a MAX-length slug riding the footer', () => {
    // Regression pin for the history-purge overflow: a slug can reach
    // SLUG_MAX_LENGTH (50). Embedded in entityId it blew Discord's 100-char
    // customId cap and setCustomId THREW synchronously. The escape hatch is
    // structural: only the snowflake channelId rides the customId; the slug
    // rides footerText.
    const longSlug = 'a'.repeat(50);
    const config = createHardDeleteConfig({
      entityType: 'conversation history',
      entityName: longSlug,
      additionalWarning: 'warning',
      source: 'history',
      operation: 'history-purge',
      entityId: '123456789012345678901', // widest snowflake shape
      footerText: `slug:${longSlug}`,
    });

    const result = buildDestructiveWarning(config);

    const customIds = result.components[0].components.map(
      b => (b.data as APIButtonComponentWithCustomId).custom_id
    );
    for (const id of customIds) {
      expect(id.length).toBeLessThanOrEqual(100);
    }
    expect(result.embeds[0].data.footer?.text).toBe(`slug:${longSlug}`);
  });

  it('THROWS when a max-length slug is embedded in the entityId (the budget is real)', () => {
    // Documents the constraint the footer pattern exists for: discord.js
    // validates the 100-char cap at setCustomId time. If this ever stops
    // throwing, the budget assumption changed — revisit the escape hatch.
    const longSlug = 'a'.repeat(50);
    expect(() =>
      buildDestructiveWarning({
        ...testConfig,
        operation: 'history-purge',
        entityId: `${longSlug}|123456789012345678901`,
      })
    ).toThrow();
  });
});

describe('buildConfirmationModal', () => {
  it('derives the modal customId from the parsed button customId', () => {
    const buttonId = DestructiveCustomIds.confirmButton('voice', 'voice-clear', 'all');
    const parsed = DestructiveCustomIds.parse(buttonId);
    expect(parsed).not.toBeNull();
    if (parsed === null) {
      return;
    }

    const modal = buildConfirmationModal(parsed, display);

    expect(modal.data.custom_id).toBe('voice::destructive::modal_submit::voice-clear::all');
  });

  it('bounds the input length to the phrase length plus buffer', () => {
    const buttonId = DestructiveCustomIds.confirmButton('history', 'hard-delete');
    const parsed = DestructiveCustomIds.parse(buttonId);
    if (parsed === null) {
      throw new Error('parse failed');
    }

    const modal = buildConfirmationModal(parsed, hardDeleteModalDisplay('lilith'));
    const row = modal.components[0] as { components: Array<{ data: Record<string, unknown> }> };
    const input = row.components[0];

    expect(input.data.min_length).toBe('DELETE LILITH'.length);
    expect(input.data.max_length).toBe('DELETE LILITH'.length + 5);
  });
});

describe('handleDestructiveConfirmButton', () => {
  it('shows a modal whose routing derives from the button, not the display config', async () => {
    // Regression: the voice-clear confirm handler once re-built its config with
    // source 'settings', routing the modal to a command with no destructive
    // branch — the typed confirmation was silently dropped.
    const interaction = buttonInteraction(
      DestructiveCustomIds.confirmButton('voice', 'voice-clear', 'all')
    );

    await handleDestructiveConfirmButton(interaction, display);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = interaction.showModal.mock.calls[0][0] as { data: { custom_id: string } };
    expect(modal.data.custom_id.startsWith('voice::destructive::modal_submit::')).toBe(true);
  });

  it('rejects a click from a different user without showing the modal', async () => {
    const interaction = buttonInteraction(
      DestructiveCustomIds.confirmButton('history', 'hard-delete'),
      OTHER_USER
    );

    await handleDestructiveConfirmButton(interaction, display);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('rejects a malformed customId', async () => {
    const interaction = buttonInteraction('not-a-destructive-id');

    await handleDestructiveConfirmButton(interaction, display);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('fails OPEN when the parent message has no interactionMetadata', async () => {
    // Defense-in-depth posture: the ephemeral surface is the primary gate;
    // missing metadata must not lock the invoker out of their own confirm.
    const interaction = buttonInteraction(
      DestructiveCustomIds.confirmButton('history', 'hard-delete'),
      INVOKER,
      { noMetadata: true }
    );

    await handleDestructiveConfirmButton(interaction, display);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
  });
});

describe('handleDestructiveCancel', () => {
  it('updates the message with the cancel text for the invoker', async () => {
    const interaction = buttonInteraction(
      DestructiveCustomIds.cancelButton('history', 'hard-delete')
    );

    await handleDestructiveCancel(interaction, 'Deletion cancelled.');

    expect(interaction.update).toHaveBeenCalledWith({
      content: 'Deletion cancelled.',
      embeds: [],
      components: [],
    });
  });

  it('rejects a cancel from a different user', async () => {
    const interaction = buttonInteraction(
      DestructiveCustomIds.cancelButton('history', 'hard-delete'),
      OTHER_USER
    );

    await handleDestructiveCancel(interaction);

    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('runs a custom cancel handler with the parsed customId and skips default update', async () => {
    const interaction = buttonInteraction(
      DestructiveCustomIds.cancelButton('persona', 'persona-delete', 'ent-42')
    );
    const onCancel = vi.fn().mockResolvedValue(undefined);

    await handleDestructiveCancel(interaction, onCancel);

    expect(onCancel).toHaveBeenCalledWith({
      source: 'persona',
      action: 'cancel_button',
      operation: 'persona-delete',
      entityId: 'ent-42',
    });
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it('rejects a non-invoker before running a custom cancel handler', async () => {
    const interaction = buttonInteraction(
      DestructiveCustomIds.cancelButton('persona', 'persona-delete', 'ent-42'),
      OTHER_USER
    );
    const onCancel = vi.fn().mockResolvedValue(undefined);

    await handleDestructiveCancel(interaction, onCancel);

    expect(onCancel).not.toHaveBeenCalled();
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });
});

describe('validateConfirmationPhrase', () => {
  it.each([
    ['DELETE', true],
    ['delete', true],
    ['  DELETE  ', true],
    ['REMOVE', false],
    ['', false],
  ])('input %j → %s', (typed, expected) => {
    const interaction = modalInteraction('x', typed);
    expect(validateConfirmationPhrase(interaction, 'DELETE')).toBe(expected);
  });
});

describe('handleDestructiveModalSubmit', () => {
  const modalId = DestructiveCustomIds.modalSubmit('history', 'hard-delete', 'e|c');

  it('acks with progress, runs the operation with the entered phrase, and renders success', async () => {
    const interaction = modalInteraction(modalId, 'delete lilith');
    const executeOperation = vi
      .fn()
      .mockResolvedValue({ success: true, successMessage: 'Deleted!' });

    await handleDestructiveModalSubmit(interaction, 'DELETE LILITH', executeOperation, {
      progressContent: 'Deleting…',
    });

    expect(interaction.update).toHaveBeenCalledWith({
      content: 'Deleting…',
      embeds: [],
      components: [],
    });
    expect(executeOperation).toHaveBeenCalledWith('delete lilith');
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Deleted!',
      embeds: [],
      components: [],
    });
  });

  it('renders a success embed when provided', async () => {
    const interaction = modalInteraction(modalId, 'DELETE');
    const embed = new EmbedBuilder().setTitle('Done');
    const executeOperation = vi.fn().mockResolvedValue({ success: true, successEmbed: embed });

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: '',
      embeds: [embed],
      components: [],
    });
  });

  it('renders the failure message when the operation fails', async () => {
    const interaction = modalInteraction(modalId, 'DELETE');
    const executeOperation = vi
      .fn()
      .mockResolvedValue({ success: false, errorMessage: 'Gateway said no.' });

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Gateway said no.',
      embeds: [],
      components: [],
    });
  });

  it('on phrase mismatch: ephemeral notice + parent cleanup, no operation', async () => {
    const interaction = modalInteraction(modalId, 'WRONG');
    const executeOperation = vi.fn();

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(executeOperation).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        flags: MessageFlags.Ephemeral,
        content: expect.stringContaining('did not match'),
      })
    );
    expect(interaction.message?.edit).toHaveBeenCalled();
  });

  it('escapes markdown in the echoed mismatch input', async () => {
    const interaction = modalInteraction(modalId, 'WRONG`injection`');

    await handleDestructiveModalSubmit(interaction, 'DELETE', vi.fn());

    const call = interaction.reply.mock.calls[0][0] as { content: string };
    expect(call.content).toContain('\\`injection\\`');
  });

  it('survives a failing parent-message edit on mismatch', async () => {
    const interaction = modalInteraction(modalId, 'WRONG', { parentEditThrows: true });

    await expect(
      handleDestructiveModalSubmit(interaction, 'DELETE', vi.fn())
    ).resolves.toBeUndefined();
    expect(interaction.reply).toHaveBeenCalled();
  });

  it('rejects a submit from a different user without running the operation', async () => {
    const interaction = modalInteraction(modalId, 'DELETE', { userId: OTHER_USER });
    const executeOperation = vi.fn();

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(executeOperation).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('rejects a modal without a parent message before running the operation', async () => {
    const interaction = modalInteraction(modalId, 'DELETE', { fromMessage: false });
    const executeOperation = vi.fn();

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(executeOperation).not.toHaveBeenCalled();
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it('uses the default progress and success texts when none are provided', async () => {
    const interaction = modalInteraction(modalId, 'DELETE');
    const executeOperation = vi.fn().mockResolvedValue({ success: true });

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(interaction.update).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Working…' })
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Operation completed successfully.' })
    );
  });

  it('delegates to renderResult on success instead of default editReply', async () => {
    const interaction = modalInteraction(modalId, 'DELETE');
    const renderResult = vi.fn().mockResolvedValue(undefined);
    const executeOperation = vi.fn().mockResolvedValue({ success: true, renderResult });

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(renderResult).toHaveBeenCalledWith(interaction);
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it('delegates to renderResult on error instead of default editReply', async () => {
    const interaction = modalInteraction(modalId, 'DELETE');
    const renderResult = vi.fn().mockResolvedValue(undefined);
    const executeOperation = vi.fn().mockResolvedValue({ success: false, renderResult });

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(renderResult).toHaveBeenCalledWith(interaction);
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it('renders the catalog fallback when a failure has no errorMessage', async () => {
    const interaction = modalInteraction(modalId, 'DELETE');
    const executeOperation = vi.fn().mockResolvedValue({ success: false });

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    const call = interaction.editReply.mock.calls[0][0] as { content: string };
    expect(call.content.length).toBeGreaterThan(0);
  });

  describe('outcome-honest applied-fallback when the success render throws', () => {
    beforeEach(() => {
      mockLoggerError.mockClear();
    });

    it('renders the caller-supplied appliedNotice and logs once, without crashing', async () => {
      const interaction = modalInteraction(modalId, 'DELETE');
      interaction.editReply.mockRejectedValueOnce(new Error('Discord API blip'));
      const executeOperation = vi.fn().mockResolvedValue({ success: true, successMessage: 'ok' });

      await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation, {
        appliedNotice: {
          whatApplied: 'The memories were purged',
          verifySteer: 'Use /memory browse to verify.',
        },
      });

      expect(interaction.editReply).toHaveBeenCalledTimes(2);
      expect(interaction.editReply).toHaveBeenLastCalledWith({
        content: expect.stringContaining(
          'The memories were purged, but showing the result failed. Use /memory browse to verify.'
        ),
        embeds: [],
        components: [],
      });
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
    });

    it('falls back to generic copy when appliedNotice is omitted', async () => {
      const interaction = modalInteraction(modalId, 'DELETE');
      interaction.editReply.mockRejectedValueOnce(new Error('Discord API blip'));
      const executeOperation = vi.fn().mockResolvedValue({ success: true, successMessage: 'ok' });

      await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

      expect(interaction.editReply).toHaveBeenLastCalledWith({
        content: expect.stringContaining(
          'The operation was applied, but showing the result failed. Re-run the command to verify.'
        ),
        embeds: [],
        components: [],
      });
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
    });

    it('propagates the failure-arm rejection untouched — no destructiveApplied render', async () => {
      const interaction = modalInteraction(modalId, 'DELETE');
      interaction.editReply.mockRejectedValue(new Error('Discord API blip'));
      const executeOperation = vi.fn().mockResolvedValue({ success: false });

      await expect(
        handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation)
      ).rejects.toThrow('Discord API blip');

      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      // The failure arm has no try/catch, so it never runs the applied-fallback
      // logger.error path — only the SUCCESS branch's catch is instrumented.
      expect(mockLoggerError).not.toHaveBeenCalled();
    });

    it('renders appliedNotice when custom renderResult throws on success', async () => {
      const interaction = modalInteraction(modalId, 'DELETE');
      const renderResult = vi.fn().mockRejectedValue(new Error('Post-action render blew up'));
      const executeOperation = vi.fn().mockResolvedValue({ success: true, renderResult });

      await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation, {
        appliedNotice: {
          whatApplied: 'The persona was deleted',
          verifySteer: 'Run `/persona browse` to verify.',
        },
      });

      expect(renderResult).toHaveBeenCalledWith(interaction);
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining(
          'The persona was deleted, but showing the result failed. Run `/persona browse` to verify.'
        ),
        embeds: [],
        components: [],
      });
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
    });

    it('lets a double-failure (fallback editReply also throws) propagate', async () => {
      const interaction = modalInteraction(modalId, 'DELETE');
      interaction.editReply.mockRejectedValue(new Error('still broken'));
      const executeOperation = vi.fn().mockResolvedValue({ success: true, successMessage: 'ok' });

      await expect(
        handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation)
      ).rejects.toThrow('still broken');

      expect(interaction.editReply).toHaveBeenCalledTimes(2);
    });
  });

  describe('failure-arm renderResult fallback', () => {
    beforeEach(() => {
      mockLoggerError.mockClear();
    });

    it('logs and falls back to errorMessage via editReply when renderResult rejects on failure', async () => {
      const interaction = modalInteraction(modalId, 'DELETE');
      const renderResult = vi.fn().mockRejectedValue(new Error('Post-action render failed'));
      const executeOperation = vi.fn().mockResolvedValue({
        success: false,
        errorMessage: 'Gateway rejected delete.',
        renderResult,
      });

      await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

      expect(renderResult).toHaveBeenCalledWith(interaction);
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: 'Gateway rejected delete.',
        embeds: [],
        components: [],
      });
    });

    it('logs and falls back to catalog operationFailed when renderResult rejects and errorMessage is omitted', async () => {
      const interaction = modalInteraction(modalId, 'DELETE');
      const renderResult = vi.fn().mockRejectedValue(new Error('Post-action render failed'));
      const executeOperation = vi.fn().mockResolvedValue({
        success: false,
        renderResult,
      });

      await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

      expect(renderResult).toHaveBeenCalledWith(interaction);
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: renderSpec(CATALOG.error.operationFailed('operation')),
        embeds: [],
        components: [],
      });
    });
  });

  it('rejects a malformed modal customId before any work', async () => {
    const interaction = modalInteraction('nope', 'DELETE');
    const executeOperation = vi.fn();

    await handleDestructiveModalSubmit(interaction, 'DELETE', executeOperation);

    expect(executeOperation).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });
});

describe('dynamicDeletePhrase', () => {
  it('builds DELETE {NAME} uppercased', () => {
    expect(dynamicDeletePhrase('lilith')).toBe('DELETE LILITH');
    expect(dynamicDeletePhrase('all your cloned voices')).toBe('DELETE ALL YOUR CLONED VOICES');
  });

  it('falls back to the fixed phrase when the dynamic form is too long to type', () => {
    const longName = 'a'.repeat(60);
    expect(dynamicDeletePhrase(longName)).toBe(FIXED_DELETE_PHRASE);
  });
});

describe('hardDeleteModalDisplay', () => {
  it('keeps the phrase consistent across label, phrase, and placeholder', () => {
    const result = hardDeleteModalDisplay('lilith');

    expect(result.confirmationPhrase).toBe('DELETE LILITH');
    expect(result.confirmationPlaceholder).toBe('DELETE LILITH');
    expect(result.confirmationLabel).toBe('Type: DELETE LILITH');
  });

  it('caps the label at the Discord 45-char limit', () => {
    const result = hardDeleteModalDisplay('x', 'D'.repeat(45));
    expect(result.confirmationLabel.length).toBeLessThanOrEqual(45);
  });

  it('honors a wire-contract phrase override', () => {
    const result = hardDeleteModalDisplay('anything', 'DELETE MY ACCOUNT');
    expect(result.confirmationPhrase).toBe('DELETE MY ACCOUNT');
  });
});

describe('createHardDeleteConfig', () => {
  it('uses the dynamic phrase and mentions it in the warning', () => {
    const config = createHardDeleteConfig({
      entityType: 'conversation history',
      entityName: 'lilith',
      additionalWarning: 'Permanent!',
      source: 'history',
      operation: 'hard-delete',
      entityId: 'lilith|555',
    });

    expect(config.confirmationPhrase).toBe('DELETE LILITH');
    expect(config.warningDescription).toContain('`DELETE LILITH`');
  });

  it('honors an explicit phrase override', () => {
    const config = createHardDeleteConfig({
      entityType: 'account',
      entityName: 'everything',
      additionalWarning: 'Permanent!',
      source: 'settings',
      operation: 'account-delete',
      confirmationPhrase: 'DELETE MY ACCOUNT',
    });

    expect(config.confirmationPhrase).toBe('DELETE MY ACCOUNT');
    expect(config.warningDescription).toContain('`DELETE MY ACCOUNT`');
  });

  it('escapes markdown in the displayed name while leaving the typed phrase raw', () => {
    // Short enough that the dynamic phrase stays under the typeable-length cap,
    // so the phrase assertion below pins the raw form rather than the fallback.
    const entityName = '**b** _i_ [x](https://e.co)';
    const config = createHardDeleteConfig({
      entityType: 'conversation history',
      entityName,
      additionalWarning: 'Permanent!',
      source: 'history',
      operation: 'hard-delete',
      entityId: 'e|555',
    });

    expect(config.warningDescription).toContain(escapeMarkdown(entityName, { maskedLink: true }));
    expect(config.warningDescription).not.toContain('**b**');
    // The typed phrase is a plain-text surface — escaping it would change what
    // the user must type to confirm.
    expect(config.confirmationPhrase).toBe('DELETE **B** _I_ [X](HTTPS://E.CO)');
  });
});
