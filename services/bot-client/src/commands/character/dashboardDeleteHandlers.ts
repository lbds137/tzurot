/**
 * Dashboard delete action handlers.
 *
 * Handles the delete confirmation flow for character dashboards:
 * - Show confirmation dialog from dashboard delete button
 * - Process confirm/cancel responses
 */

import { escapeMarkdown, MessageFlags, type ButtonInteraction } from 'discord.js';
import { type EnvConfig } from '@tzurot/common-types/config/config';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  buildConfirmAction,
  buildDeleteConfirmation,
} from '../../utils/confirmation/confirmAction.js';
import { DASHBOARD_MESSAGES, formatSuccessBanner } from '../../utils/dashboard/messages.js';
import { getSessionManager } from '../../utils/dashboard/SessionManager.js';
import { renderPostActionScreen } from '../../utils/dashboard/postActionScreen.js';
import { CharacterCustomIds } from '../../utils/customIds.js';
import { invalidateUserCache } from '../../utils/autocomplete/autocompleteCache.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { fetchCharacter } from './api.js';
import type { CharacterData } from './characterTypes.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { ackUpdate } from '../../ux/render/reply.js';

const logger = createLogger('character-dashboard');

/**
 * Handle delete button click from dashboard - show confirmation dialog.
 *
 * `fetchCharacter` is a gateway round-trip that can exceed Discord's 3-second
 * interaction budget under load, so we `deferUpdate` first (ack the click
 * within the budget) and use `followUp` / `editReply` for the subsequent
 * response. See `.claude/rules/04-discord.md` — "defer first, then process."
 */
export async function handleDeleteAction(
  interaction: ButtonInteraction,
  slug: string,
  config: EnvConfig
): Promise<void> {
  await ackUpdate(interaction);

  const { userClient } = clientsFor(interaction);
  // Re-fetch to verify current state and permissions
  const character = await fetchCharacter(slug, config, userClient);
  if (!character) {
    await interaction.followUp({
      content: DASHBOARD_MESSAGES.NOT_FOUND('Character'),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Verify user can delete
  if (!character.canEdit) {
    await interaction.followUp({
      content: DASHBOARD_MESSAGES.NO_PERMISSION('delete this character'),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Check whether deleting will retain the character on the holding account
  // for other active users before choosing which warning to show.
  const preview = await userClient.getPersonalityDeletePreview(slug);
  if (!preview.ok) {
    logger.error(
      { userId: interaction.user.id, slug, error: preview.error },
      'Delete preview API failed'
    );
    await interaction.followUp({
      content: renderSpec(
        classifyGatewayFailure(preview, 'character delete preview', { operation: 'read' })
      ),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Build confirmation dialog using shared utility
  const displayName = character.displayName ?? character.name;
  let confirmDialog: ReturnType<typeof buildConfirmAction>;
  if (preview.data.willRetain) {
    const escapedName = escapeMarkdown(displayName);
    const n = preview.data.otherUsersWithData;
    const reachLine =
      n === 1
        ? `**1 other person has history or memories with ${escapedName}.**`
        : `**${n} other people have history or memories with ${escapedName}.**`;
    const description = [
      `Are you sure you want to delete **${escapedName}**?`,
      '',
      `${reachLine} It will be kept for them and closed to new people, and you will lose access to edit or remove it.`,
      '',
      `**Deleted now:** your own conversation history, memories, settings, and aliases with ${escapedName}.`,
      `**Kept:** the character itself, including its description and avatar, and other people's data.`,
      '',
      'If something in it is private, edit it out before you delete, or ask the bot owner to remove it.',
      '',
      'This action cannot be undone.',
    ].join('\n');

    confirmDialog = buildConfirmAction({
      title: '⚠️ Delete Character?',
      description,
      confirmCustomId: CharacterCustomIds.deleteConfirm(slug),
      cancelCustomId: CharacterCustomIds.deleteCancel(slug),
      confirmLabel: 'Delete Forever',
      confirmEmoji: '🗑️',
      color: DISCORD_COLORS.ERROR,
    });
  } else {
    confirmDialog = buildDeleteConfirmation({
      entityType: 'Character',
      entityName: displayName,
      confirmCustomId: CharacterCustomIds.deleteConfirm(slug),
      cancelCustomId: CharacterCustomIds.deleteCancel(slug),
      title: '⚠️ Delete Character?',
      confirmLabel: 'Delete Forever',
      deletedItems: [
        'Conversation history',
        'Long-term memories',
        'Pending memories',
        'Activated channels',
        'Aliases',
        'Cached avatar',
      ],
    });
  }

  await interaction.editReply({
    embeds: [confirmDialog.embed],
    components: confirmDialog.components,
  });

  logger.info(
    { userId: interaction.user.id, slug, willRetain: preview.data.willRetain },
    'Showing delete confirmation from dashboard'
  );
}

interface DeletePersonalityOutcome {
  deletedName: string;
  retained: boolean;
  deletedCounts: {
    conversationHistory: number;
    memories: number;
    pendingMemories: number;
    channelSettings: number;
    aliases: number;
  };
}

function buildDeleteSuccessBanner(data: DeletePersonalityOutcome): string {
  const { deletedCounts: counts, deletedName, retained } = data;
  if (retained) {
    const escapedName = escapeMarkdown(deletedName);
    return `**${escapedName}** was removed from your account. Your own history, memories, settings, and aliases with it were deleted; the character itself was kept for the other people who have data with it and closed to new people.`;
  }

  // Build the secondary detail block (deletion counts) shown below the
  // banner in the success content. Filter out zero counts for terseness.
  const countLines = [
    counts.conversationHistory > 0 && `• ${counts.conversationHistory} conversation message(s)`,
    counts.memories > 0 &&
      `• ${counts.memories} long-term memor${counts.memories === 1 ? 'y' : 'ies'}`,
    counts.pendingMemories > 0 &&
      `• ${counts.pendingMemories} pending memor${counts.pendingMemories === 1 ? 'y' : 'ies'}`,
    counts.channelSettings > 0 && `• ${counts.channelSettings} channel setting(s)`,
    counts.aliases > 0 && `• ${counts.aliases} alias(es)`,
  ].filter((line): line is string => typeof line === 'string');

  let banner = formatSuccessBanner('Deleted character', deletedName);
  if (countLines.length > 0) {
    banner += '\n**Deleted data:**\n' + countLines.join('\n');
  }
  return banner;
}

/**
 * Handle delete confirmation button click.
 * Called when user clicks "Delete Forever" or "Cancel" on the delete confirmation dialog.
 *
 * Success routes through {@link renderPostActionScreen} — direct re-render of
 * the browse list with a banner in `content` when the user came from
 * `/character browse`, or a clean terminal otherwise. Error paths render as a
 * terminal with Back-to-Browse where applicable.
 *
 * The cancel path is left non-terminal (plain empty-components reply +
 * `intentionally-raw:` marker) — ideally it would restore the dashboard,
 * but character's dashboard renders its own embed without a shared refresh
 * helper. Tracked as a follow-up.
 */
export async function handleDeleteButton(
  interaction: ButtonInteraction,
  slug: string,
  confirmed: boolean
): Promise<void> {
  if (!confirmed) {
    // Cancel-delete is non-terminal — ideally it restores the dashboard (like
    // preset's handleCancelDeleteButton via refreshDashboardUI), but
    // character's dashboard renders its own embed without a shared refresh
    // helper. Tracked as a follow-up backlog item ("character cancel-delete
    // should restore dashboard").
    await interaction.update({
      content: '✅ Deletion cancelled.',
      embeds: [],
      // intentionally-raw: non-terminal cancel path; see block comment above.
      components: [],
    });
    return;
  }

  // User clicked confirm — ack the button. No intermediate "Deleting..."
  // message; the user sees the button's spinner while the DELETE resolves.
  await ackUpdate(interaction);

  // Fetch the session so browseContext (if any) can carry into the post-action
  // screen. Users who opened this dashboard from /character browse get the
  // refreshed browse list with a success banner; users who opened it via
  // /character view get a clean terminal state.
  const sessionManager = getSessionManager();
  const session = await sessionManager.get<CharacterData>(interaction.user.id, 'character', slug);
  const postActionSession = {
    userId: interaction.user.id,
    entityType: 'character' as const,
    entityId: slug,
    browseContext: session?.data.browseContext,
  };

  // Wrap the API call + response handling in try/catch so network errors
  // (fetch throws, timeout, DNS failure) don't propagate up to CommandHandler's
  // generic error reply. Matches the preset pattern.
  try {
    const { userClient } = clientsFor(interaction);
    const result = await userClient.deletePersonality(slug);

    if (!result.ok) {
      logger.error({ slug, error: result.error }, 'Delete API failed');
      await renderPostActionScreen({
        interaction,
        session: postActionSession,
        outcome: { kind: 'error', content: `❌ Failed to delete character: ${result.error}` },
      });
      return;
    }

    // Evict this user's autocomplete cache so the removed character drops
    // from slash-command suggestions immediately.
    invalidateUserCache(interaction.user.id);

    // Response shape is already validated by the typed client against
    // DeletePersonalityResponseSchema (route manifest's `output`).
    const { deletedCounts: counts, deletedSlug, retained } = result.data;
    const banner = buildDeleteSuccessBanner(result.data);

    await renderPostActionScreen({
      interaction,
      session: postActionSession,
      outcome: { kind: 'success', banner },
    });

    logger.info(
      { userId: interaction.user.id, slug: deletedSlug, retained, counts },
      retained ? 'Retained shared character on holding account' : 'Successfully deleted character'
    );
  } catch (error) {
    logger.error({ err: error, slug }, 'Failed to delete character');
    await renderPostActionScreen({
      interaction,
      session: postActionSession,
      outcome: {
        kind: 'error',
        content: '❌ An error occurred while deleting the character. Please try again.',
      },
    });
  }
}
