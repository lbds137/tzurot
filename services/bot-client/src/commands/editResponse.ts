/**
 * "Edit Response" — message context-menu command to rewrite a character reply.
 *
 * Right-click a character's reply → Apps → Edit Response opens a modal prefilled
 * with the stored reply text. On submit the Discord message(s), the
 * conversation-history row and the exchange's long-term memory all carry the
 * edited text.
 *
 * Access control is server-side: the gateway answers the editable-message lookup
 * only for the persona owner (or the bot owner), and a non-owner's lookup 404s
 * exactly like a missing message. The submit path repeats that lookup BEFORE any
 * Discord mutation, so a forged modal submit cannot edit anything.
 *
 * Deferral: opening the modal is the first ack and must carry the prefill, so
 * this command opts out of the dispatcher's deferral (`deferralMode: 'modal'`)
 * and acks through `showModalWithTimeoutCatch`. The submit defers first.
 */

import { randomUUID } from 'node:crypto';
import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  MessageFlags,
  type ModalBuilder,
  type ModalSubmitInteraction,
} from 'discord.js';
import { EDIT_RESPONSE_MAX_CONTENT_LENGTH } from '@tzurot/common-types/constants/discord';
import { API_ERROR_SUBCODE } from '@tzurot/common-types/constants/error';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { redis } from '../redis.js';
import {
  EDIT_LOCK_PREFIX,
  acquireRerollGuard,
  getRerollGuardHolder,
  releaseRerollGuard,
  type RerollGuardHolder,
} from '../services/character/rerollGuard.js';
import { defineContextMenuCommand } from '../utils/defineCommand.js';
import { clientsFor } from '../utils/gatewayClients.js';
import { EditResponseCustomIds } from '../utils/customIds.js';
import { buildToolkitModal } from '../utils/modal/toolkit.js';
import { showModalWithTimeoutCatch } from '../utils/dashboard/showModalWithTimeoutCatch.js';
import { NOT_A_CHARACTER_MESSAGE } from '../utils/messageCharacterLookup.js';
import { isOlderThanHistoryRetention } from '../utils/sweptReplyIncognito.js';
import { buildEditedChunks } from '../utils/editResponse/chunkPlan.js';
import { applyEditedChunks, type EditTarget } from '../utils/editResponse/discordEdit.js';
import {
  endsInFooter,
  extractTrailingFooter,
  stripTrailingFooter,
} from '../utils/editResponse/footer.js';
import { fetchLiveChunks, resolveTarget } from '../utils/editResponse/liveTarget.js';
import { memoryPreflightMessage } from '../utils/editResponse/memoryPreflight.js';
import { prepareEditedText } from '../utils/editResponse/prepareEditedText.js';
import {
  lastChunkHasVoiceAudio,
  regenerateTtsForEditedReply,
  type RegenTarget,
} from '../utils/editResponse/ttsRegen.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import type { MessageSpec } from '../ux/catalog/types.js';
import { classifyGatewayFailure } from '../ux/catalog/classify.js';
import { replySpec, replySpecSafe } from '../ux/render/reply.js';

const logger = createLogger('edit-response');

const MODAL_PREFIX = 'edit-response';
const CONTENT_INPUT_ID = 'content';
/**
 * Self-healing TTL for the per-row lock held during an edit submit.
 * 60 s covers typical multi-chunk Discord edits while bounding crash-orphaned
 * locks; if a slow rate-limited edit outlives the TTL, the gateway's `rowId`
 * check and conditional `updateMany({ id, deletedAt: null })` remain the
 * authoritative backstop against writing over a replaced row.
 */
const EDIT_LOCK_TTL_MS = 60_000;

const NOT_YOURS_MESSAGE = "This isn't one of your character replies.";
const TOO_OLD_TO_EDIT_MESSAGE = `This reply is older than ${CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY} days and can no longer be edited.`;
const TOO_LONG_MESSAGE = 'This response is too long to edit here.';
const CANT_EDIT_MESSAGE = "I can't edit this message anymore.";
const EMPTY_MESSAGE = 'The response cannot be empty.';
const NO_CHANGES_MESSAGE = 'No changes to save.';
const FOOTER_HINT_MESSAGE =
  'Your saved response ends in a copy of the footer; delete it and submit again to fix a doubled footer.';
const REROLLING_NOW_MESSAGE = 'This reply is being rerolled right now. Try again once it finishes.';
const ALREADY_EDITING_MESSAGE = 'This reply is already being edited. Try again in a moment.';
const BUSY_NOW_MESSAGE = 'This reply is currently being updated. Try again in a moment.';
const LOCK_UNAVAILABLE_MESSAGE =
  "Couldn't check whether this reply is currently being updated. Please try again in a moment.";
const STALE_MODAL_MESSAGE =
  'This edit dialog is out of date. Open Edit Response again to edit the reply.';
const ROW_CHANGED_MESSAGE =
  'This reply was rerolled or changed while you were editing it. Open Edit Response again to edit the current text.';
const DONE_MESSAGE = 'Response edited.';
const PARTIAL_DONE_MESSAGE = "Response edited, but part of it couldn't be updated on Discord.";
const GENERIC_FAILURE_MESSAGE = 'Something went wrong editing the response.';
const SAVE_FAILED_MESSAGE =
  "The message was edited on Discord, but the change couldn't be saved, so the character may not remember it.";
const ROW_CHANGED_SAVE_FAILED_MESSAGE =
  "The message was edited on Discord, but the reply had already changed, so your edit couldn't be saved. Open Edit Response again to see the current stored text.";
const MEMORY_FAILED_MESSAGE =
  "The message was edited, but the character's memory couldn't be updated to match.";
const PARTIAL_MEMORY_FAILED_MESSAGE =
  "The message was edited, but part of it couldn't be updated on Discord, and the character's memory couldn't be updated to match.";

/** Honest refusal copy matching whoever currently holds the row lock. */
function lockHeldMessage(holder: RerollGuardHolder | null): string {
  if (holder === 'edit') {
    return ALREADY_EDITING_MESSAGE;
  }
  if (holder === 'reroll') {
    return REROLLING_NOW_MESSAGE;
  }
  return BUSY_NOW_MESSAGE;
}

/** Failure arm of a gateway result, rendered as the honest user-facing spec. */
function readFailureSpec(result: { status?: number; code?: string }): MessageSpec {
  if (result.status === 404) {
    return CATALOG.error.validation(NOT_YOURS_MESSAGE);
  }
  if (result.status === 409 && result.code === API_ERROR_SUBCODE.ROW_CHANGED) {
    return CATALOG.error.validation(ROW_CHANGED_MESSAGE);
  }
  return classifyGatewayFailure(result, 'response', { operation: 'read' });
}

/**
 * The no-changes reply: the plain message, plus the footer-repair hint when the
 * stored reply itself ends in a real footer line (a run of only `-# ⚠️ ` notice
 * lines is not a footer and gets no hint).
 */
function noChangesReply(storedContent: string): string {
  return endsInFooter(storedContent)
    ? `${NO_CHANGES_MESSAGE} ${FOOTER_HINT_MESSAGE}`
    : NO_CHANGES_MESSAGE;
}

function buildEditModal(
  channelId: string,
  messageId: string,
  rowId: string,
  content: string
): ModalBuilder {
  return buildToolkitModal({
    customId: EditResponseCustomIds.submit(channelId, messageId, rowId),
    title: 'Edit Response',
    items: [
      {
        kind: 'text',
        id: CONTENT_INPUT_ID,
        label: 'Response',
        style: 'paragraph',
        required: true,
        maxLength: EDIT_RESPONSE_MAX_CONTENT_LENGTH,
        initialValue: content,
      },
    ],
  });
}

/** The final ephemeral reply: a warning when memory is out of sync, else success. */
function outcomeSpec(memoryKind: string, partial: boolean): MessageSpec {
  const memoryOutOfSync = memoryKind === 'failed' || memoryKind === 'blocked';
  if (memoryOutOfSync) {
    return CATALOG.info.warning(partial ? PARTIAL_MEMORY_FAILED_MESSAGE : MEMORY_FAILED_MESSAGE);
  }
  return CATALOG.success.done(partial ? PARTIAL_DONE_MESSAGE : DONE_MESSAGE);
}

interface VoiceRegenPayload {
  hadVoice: boolean;
  partial: boolean;
  messageId: string;
  lastChunkId: string | undefined;
  target: Extract<EditTarget, { kind: 'webhook' | 'dm' }>;
  channelId: string;
}

/**
 * Runs the check → Discord edit → history PATCH sequence while the caller holds
 * `reroll:lock:<rowId>`. Returns the voice-regen payload on success so the
 * caller can fire regen AFTER releasing the row lock.
 */
async function submitLockedEdit(
  interaction: ModalSubmitInteraction,
  input: {
    channelId: string;
    messageId: string;
    rowId: string;
    raw: string;
    newText: string;
  }
): Promise<VoiceRegenPayload | null> {
  const { channelId, messageId, rowId, raw, newText } = input;
  const { userClient } = clientsFor(interaction);

  // Authoritative auth, row-version check, AND memory check in one gateway call
  // before any Discord mutation.
  const lookup = await userClient.checkEditAssistantMessage(messageId, {
    content: newText,
    rowId,
  });
  if (!lookup.ok) {
    await replySpec(interaction, readFailureSpec(lookup));
    return null;
  }
  const { discordMessageIds, personalityId, memorySync } = lookup.data;

  // Exact compare: text is stored as typed, so a whitespace-only change is an edit.
  // An unchanged submit is not an edit and must not rewrite the Discord message,
  // which would drop attachments such as the TTS audio.
  // The `raw` half catches an untouched resubmit of a stored reply that itself
  // ends in a real footer line: `newText` is then the stripped text, which
  // differs from what is stored.
  if (raw === lookup.data.content || newText === lookup.data.content) {
    await replySpec(interaction, CATALOG.error.validation(noChangesReply(lookup.data.content)));
    return null;
  }

  // A link not already bare in the stored reply is sent in angle brackets, so Discord shows no preview.
  const prepared = prepareEditedText(newText, lookup.data.content);
  switch (prepared.kind) {
    case 'unchanged':
      await replySpec(interaction, CATALOG.error.validation(noChangesReply(lookup.data.content)));
      return null;
    case 'too-long':
      await replySpec(interaction, CATALOG.error.validation(prepared.message));
      return null;
    case 'ready':
      break;
  }
  const editedText = prepared.text;

  // Memory must be able to follow the edit; refuse before Discord is touched.
  const refusal = memoryPreflightMessage(memorySync);
  if (refusal !== null) {
    await replySpec(interaction, CATALOG.error.validation(refusal));
    return null;
  }

  const live = await fetchLiveChunks(interaction.client, channelId, discordMessageIds);
  if (live === null) {
    await replySpec(interaction, CATALOG.error.validation(CANT_EDIT_MESSAGE));
    return null;
  }

  // Read BEFORE the edit clears the attachment (discordEdit's `clear` mode):
  // a voice reply's audio lives on its last chunk.
  const hadVoice = lastChunkHasVoiceAudio(live.chunks);

  const resolved = await resolveTarget(live.channel, live.chunks, personalityId, channelId);
  if (resolved === null) {
    await replySpec(interaction, CATALOG.error.validation(CANT_EDIT_MESSAGE));
    return null;
  }

  const footer = extractTrailingFooter(live.chunks[live.chunks.length - 1].content);
  const newChunks = buildEditedChunks(editedText, resolved.dmPrefix, footer);

  const applied = await applyEditedChunks(resolved.target, live.chunks, newChunks);
  if (!applied.ok) {
    const message = applied.reason === 'uneditable' ? CANT_EDIT_MESSAGE : GENERIC_FAILURE_MESSAGE;
    await replySpec(interaction, CATALOG.error.validation(message));
    return null;
  }

  // The first stored chunk is never deleted, so it stays a valid route key.
  const saved = await userClient.editAssistantMessage(discordMessageIds[0], {
    content: editedText,
    discordMessageIds: applied.messageIds,
    rowId,
  });
  if (!saved.ok) {
    logger.warn(
      { messageId, rowId, status: saved.status, code: saved.code },
      'Discord edited but the history update failed'
    );
    const saveErrorMessage =
      saved.status === 409 && saved.code === API_ERROR_SUBCODE.ROW_CHANGED
        ? ROW_CHANGED_SAVE_FAILED_MESSAGE
        : SAVE_FAILED_MESSAGE;
    await replySpec(interaction, CATALOG.error.validation(saveErrorMessage));
    return null;
  }

  logger.info(
    {
      messageId,
      rowId,
      chunks: applied.messageIds.length,
      partial: applied.partial,
      memory: saved.data.memory.kind,
    },
    'Response edited'
  );
  // `blocked` here is the race: the memory changed after the preflight.
  await replySpec(interaction, outcomeSpec(saved.data.memory.kind, applied.partial));
  return {
    hadVoice,
    partial: applied.partial,
    // The never-deleted first chunk: the right-clicked one may be a chunk this edit
    // just deleted, which the route would 404.
    messageId: discordMessageIds[0],
    lastChunkId: applied.messageIds[applied.messageIds.length - 1],
    target: resolved.target,
    channelId,
  };
}

async function handleSubmit(interaction: ModalSubmitInteraction): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const parsed = EditResponseCustomIds.parse(interaction.customId);
  if (parsed?.action !== 'submit') {
    const message = interaction.customId.startsWith(`${MODAL_PREFIX}::submit::`)
      ? STALE_MODAL_MESSAGE
      : GENERIC_FAILURE_MESSAGE;
    await replySpecSafe(interaction, CATALOG.error.validation(message));
    return;
  }
  const { channelId, messageId, rowId } = parsed;

  // A footer pasted from the live message is not reply text: strip it before the
  // empty check, so a footer-only submission counts as empty.
  const raw = interaction.fields.getTextInputValue(CONTENT_INPUT_ID);
  const newText = stripTrailingFooter(raw);
  if (newText.trim().length === 0) {
    await replySpec(interaction, CATALOG.error.validation(EMPTY_MESSAGE));
    return;
  }

  const lockToken = `${EDIT_LOCK_PREFIX}${randomUUID()}`;
  let acquired: boolean;
  try {
    acquired = await acquireRerollGuard(redis, rowId, lockToken, EDIT_LOCK_TTL_MS);
  } catch (err) {
    logger.error({ err, messageId, rowId }, 'Failed to acquire edit/reroll row lock');
    await replySpec(interaction, CATALOG.error.validation(LOCK_UNAVAILABLE_MESSAGE));
    return;
  }
  if (!acquired) {
    const holder = await getRerollGuardHolder(redis, rowId).catch(() => null);
    await replySpec(interaction, CATALOG.error.validation(lockHeldMessage(holder)));
    return;
  }

  let voiceRegen: VoiceRegenPayload | null;
  try {
    voiceRegen = await submitLockedEdit(interaction, {
      channelId,
      messageId,
      rowId,
      raw,
      newText,
    });
  } finally {
    await releaseRerollGuard(redis, rowId, lockToken);
  }

  // Both outcomes (memory in sync or not) re-synthesize after the reply and
  // after releasing the row lock so long TTS regen never blocks later actions.
  if (voiceRegen !== null) {
    void regenerateVoiceIfApplicable(interaction, voiceRegen);
  }
}

/**
 * A voice reply's audio speaks the OLD text once the edit lands (discordEdit
 * clears it with the text edit), so a successful edit of a reply that carried
 * audio re-synthesizes the NEW stored text and reattaches the fresh clip.
 * Fire-and-forget AFTER the final confirmation reply: a failure only demotes
 * to an ephemeral warning followUp and never rewrites the edit's outcome.
 * Voice-off resolves as a silent skip inside the helper; the partial arm is
 * excluded because a missing chunk has no stable last-chunk id to reattach to.
 */
async function regenerateVoiceIfApplicable(
  interaction: ModalSubmitInteraction,
  input: {
    hadVoice: boolean;
    partial: boolean;
    messageId: string;
    lastChunkId: string | undefined;
    target: Extract<EditTarget, { kind: 'webhook' | 'dm' }>;
    channelId: string;
  }
): Promise<void> {
  if (!input.hadVoice || input.partial || input.lastChunkId === undefined) {
    return;
  }
  const target: RegenTarget =
    input.target.kind === 'webhook'
      ? {
          kind: 'webhook',
          webhook: input.target.webhook,
          threadId: input.target.threadId,
        }
      : { kind: 'dm', channelId: input.channelId };
  await regenerateTtsForEditedReply(interaction, {
    messageId: input.messageId,
    lastChunkId: input.lastChunkId,
    target,
  });
}

export default defineContextMenuCommand({
  data: new ContextMenuCommandBuilder()
    .setName('Edit Response')
    .setType(ApplicationCommandType.Message),
  deferralMode: 'modal',
  modalPrefix: MODAL_PREFIX,

  execute: async interaction => {
    const target = interaction.targetMessage;
    const botId = interaction.client.user.id;
    const isForeignWebhook =
      target.webhookId !== null &&
      target.applicationId !== null &&
      target.applicationId !== undefined &&
      target.applicationId !== botId;
    if ((target.webhookId === null && target.author.id !== botId) || isForeignWebhook) {
      await replySpec(interaction, CATALOG.error.validation(NOT_A_CHARACTER_MESSAGE));
      return;
    }

    const { userClient } = clientsFor(interaction);
    try {
      const lookup = await userClient.getEditableMessage(target.id);
      if (!lookup.ok) {
        const spec =
          lookup.status === 404 && isOlderThanHistoryRetention(target)
            ? CATALOG.error.validation(TOO_OLD_TO_EDIT_MESSAGE)
            : readFailureSpec(lookup);
        await replySpec(interaction, spec);
        return;
      }
      const refusal = memoryPreflightMessage(lookup.data.memorySync);
      if (refusal !== null) {
        await replySpec(interaction, CATALOG.error.validation(refusal));
        return;
      }
      if (lookup.data.content.length > EDIT_RESPONSE_MAX_CONTENT_LENGTH) {
        await replySpec(interaction, CATALOG.error.validation(TOO_LONG_MESSAGE));
        return;
      }
      let holder: RerollGuardHolder | null;
      try {
        holder = await getRerollGuardHolder(redis, lookup.data.rowId);
      } catch (err) {
        logger.error(
          { err, messageId: target.id, rowId: lookup.data.rowId },
          'Failed to check edit/reroll row lock'
        );
        await replySpec(interaction, CATALOG.error.validation(LOCK_UNAVAILABLE_MESSAGE));
        return;
      }
      if (holder !== null) {
        await replySpec(interaction, CATALOG.error.validation(lockHeldMessage(holder)));
        return;
      }

      await showModalWithTimeoutCatch(
        interaction,
        buildEditModal(interaction.channelId, target.id, lookup.data.rowId, lookup.data.content),
        {
          source: 'editResponse',
          userId: interaction.user.id,
          entityId: target.id,
          sectionId: CONTENT_INPUT_ID,
        },
        '⏰ Took too long to open the editor. Please try again.'
      );
    } catch (error) {
      logger.error({ err: error, targetId: target.id }, 'Failed to open the edit modal');
      await replySpecSafe(
        interaction,
        classifyGatewayFailure(error, 'response', { operation: 'read' })
      );
    }
  },

  handleModal: async interaction => {
    try {
      await handleSubmit(interaction);
    } catch (error) {
      logger.error({ err: error, customId: interaction.customId }, 'Edit response submit failed');
      await replySpecSafe(
        interaction,
        classifyGatewayFailure(error, 'response', { operation: 'write' })
      );
    }
  },
});
