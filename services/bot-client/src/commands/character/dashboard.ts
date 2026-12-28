/**
 * Character Command - Dashboard Interaction Handlers
 *
 * Handles all dashboard interactions:
 * - Select menu for editing sections or triggering actions
 * - Button clicks (close, refresh, pagination)
 * - Modal submissions for section edits
 */

import {
  MessageFlags,
  type StringSelectMenuInteraction,
  type ButtonInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { getConfig, type EnvConfig } from '@tzurot/common-types/config/config';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isBotOwner, asIsAdmin } from '@tzurot/common-types/utils/ownerMiddleware';
import {
  buildDashboardEmbed,
  buildDashboardComponents,
  buildDashboardCustomId,
  buildSectionModal,
  extractAndMergeSectionValues,
  filterChangedSectionValues,
  getSessionManager,
  parseDashboardCustomId,
  isDashboardInteraction,
  handleSharedBackButton,
  type SectionDefinition,
} from '../../utils/dashboard/index.js';
import { showModalWithTimeoutCatch } from '../../utils/dashboard/showModalWithTimeoutCatch.js';
import { buildDashboardSaveErrorContent } from '../../utils/dashboard/saveError.js';
import { CharacterCustomIds } from '../../utils/customIds.js';
import {
  getCharacterDashboardConfig,
  buildCharacterDashboardOptions,
  type CharacterSessionData,
} from './config.js';
import type { CharacterData } from './characterTypes.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { renderSpec } from '../../ux/render/render.js';
import { sendShadowedAliasFollowUp, updateCharacter } from './api.js';
import { handleAction } from './dashboardActions.js';
import { handleSeedModalSubmit } from './create.js';
import { handleDeleteAction, handleDeleteButton } from './dashboardDeleteHandlers.js';
// Note: Browse pagination is handled in index.ts via handleBrowsePagination
import { handleViewPagination, handleExpandField } from './view.js';
import { handleViewEdit } from './viewEdit.js';
import { handleRefreshButton, handleCloseButton } from './dashboardButtons.js';
// Side-effect import: registers the character browse rebuilder used by
// renderPostActionScreen + handleSharedBackButton.
import './browse.js';
import {
  handleCancelEditButton,
  handleEditTruncatedButton,
  handleOpenEditorButton,
  handleViewFullButton,
  showTruncationWarning,
} from './truncationWarning.js';
import { detectOverLengthFields } from '../../utils/dashboard/truncationGate/index.js';
import { resolveCharacterSectionContext } from './sectionContext.js';
import { ackUpdate } from '../../ux/render/reply.js';

const logger = createLogger('character-dashboard');

/**
 * Diff submitted modal values against the session baseline so only edited
 * fields are sent to the gateway. When no baseline session exists, returns the
 * submitted section values as-is so edits and clears still go through.
 */
function buildCharacterSectionPatch(
  section: SectionDefinition<CharacterData>,
  submitted: Partial<CharacterData>,
  sessionData: CharacterSessionData | undefined
): Partial<CharacterData> {
  if (sessionData === undefined) {
    return submitted;
  }

  const patch = filterChangedSectionValues(section, submitted, sessionData);

  // The gateway syncs displayName from name whenever name is sent without
  // displayName (buildUpdateData in routes/user/personality/update.ts).
  // Re-include an unchanged non-empty displayName when name changes so editing
  // only name does not overwrite a custom displayName.
  if (
    patch.name !== undefined &&
    patch.displayName === undefined &&
    typeof submitted.displayName === 'string' &&
    submitted.displayName.length > 0
  ) {
    patch.displayName = submitted.displayName;
  }

  return patch;
}

/**
 * Persist the refreshed character data in the dashboard session. On a slug
 * rename, delete the old key BEFORE setting the new one because both share
 * `session.messageId` and `SessionManager.delete` removes the secondary index.
 */
async function syncCharacterSectionSession(options: {
  sessionManager: ReturnType<typeof getSessionManager>;
  session: Awaited<ReturnType<ReturnType<typeof getSessionManager>['get']>>;
  userId: string;
  entityId: string;
  updatedSlug: string;
  sessionData: CharacterSessionData;
}): Promise<void> {
  const { sessionManager, session, userId, entityId, updatedSlug, sessionData } = options;
  if (updatedSlug !== entityId) {
    await sessionManager.delete(userId, 'character', entityId);
    if (session) {
      await sessionManager.set<CharacterSessionData>({
        userId,
        entityType: 'character',
        entityId: updatedSlug,
        data: sessionData,
        messageId: session.messageId,
        channelId: session.channelId,
      });
    }
  } else if (session) {
    await sessionManager.update<CharacterSessionData>(userId, 'character', entityId, sessionData);
  }
}

/**
 * Handle modal submissions for character creation and editing
 */
export async function handleModalSubmit(
  interaction: ModalSubmitInteraction,
  config: EnvConfig
): Promise<void> {
  const customId = interaction.customId;

  // Handle seed modal (new character)
  // Format: character::seed
  if (customId === buildDashboardCustomId('character', 'seed')) {
    await handleSeedModalSubmit(interaction, config);
    return;
  }

  // Handle section edit modals
  // Format: character::modal::{entityId}::{sectionId}
  const parsed = parseDashboardCustomId(customId);
  if (
    parsed?.entityType === 'character' &&
    parsed.action === 'modal' &&
    parsed.entityId !== undefined &&
    parsed.sectionId !== undefined
  ) {
    await handleSectionModalSubmit(interaction, parsed.entityId, parsed.sectionId, config);
    return;
  }

  logger.warn({ customId }, 'Unknown modal submission');
  await interaction.reply({
    content: renderSpec(CATALOG.error.validation('Unknown form submission.')),
    flags: MessageFlags.Ephemeral,
  });
}

/**
 * Handle section modal submission - update character field
 */
async function handleSectionModalSubmit(
  interaction: ModalSubmitInteraction,
  entityId: string,
  sectionId: string,
  config: EnvConfig
): Promise<void> {
  await ackUpdate(interaction);

  // SECURITY: Re-verify admin status for admin section edits
  // Never trust session data - always check server-side
  const isAdmin = asIsAdmin(isBotOwner(interaction.user.id));
  if (sectionId === 'admin' && !isAdmin) {
    logger.warn(
      { userId: interaction.user.id, entityId, sectionId },
      'Non-admin attempted admin section edit'
    );
    // Silently ignore - the section shouldn't have been visible to non-admins
    return;
  }

  const sessionManager = getSessionManager();
  const session = await sessionManager.get<CharacterSessionData>(
    interaction.user.id,
    'character',
    entityId
  );

  if (session === null) {
    // Session expired - try to refresh data and continue
    logger.warn({ entityId, sectionId }, 'Session not found for modal submit');
  }

  // Get the appropriate dashboard config based on admin status.
  // hasVoiceReference=false is fine here — this config is only used for
  // extractAndMergeSectionValues (section field mapping), not action rendering.
  const dashboardConfig = getCharacterDashboardConfig(isAdmin, false);

  // Extract only this section's modal values (empty merge base, never the cached
  // session snapshot), then omit fields unchanged from the session baseline so
  // out-of-band edits to other sections or sibling fields survive the PUT.
  const extracted = extractAndMergeSectionValues(interaction, dashboardConfig, sectionId, {});
  if (extracted === null) {
    return;
  }

  const patch = buildCharacterSectionPatch(extracted.section, extracted.merged, session?.data);

  try {
    const { userClient } = clientsFor(interaction);
    // Update character via API (entityId is the slug)
    const { character: updated, shadowedAliases } = await updateCharacter(
      entityId,
      patch,
      userClient,
      config
    );

    // Build session data (preserve _isAdmin flag and browseContext)
    const sessionData: CharacterSessionData = {
      ...updated,
      _isAdmin: isAdmin,
      browseContext: session?.data?.browseContext, // Preserve browse context for back button
    };

    await syncCharacterSectionSession({
      sessionManager,
      session,
      userId: interaction.user.id,
      entityId,
      updatedSlug: updated.slug,
      sessionData,
    });

    // Rebuild config with updated hasVoiceReference for conditional actions
    const refreshConfig = getCharacterDashboardConfig(isAdmin, updated.hasVoiceReference);
    const embed = buildDashboardEmbed(refreshConfig, updated);
    const components = buildDashboardComponents(
      refreshConfig,
      updated.slug,
      updated,
      buildCharacterDashboardOptions(sessionData)
    );

    await interaction.editReply({ embeds: [embed], components });

    // Reverse-shadow advisory (warn-don't-block): a rename through the
    // identity section can shadow existing global aliases.
    await sendShadowedAliasFollowUp(interaction, shadowedAliases);

    logger.info(
      {
        slug: updated.slug,
        ...(updated.slug !== entityId ? { previousSlug: entityId } : {}),
        sectionId,
        isAdmin,
      },
      'Character section updated'
    );
  } catch (error) {
    logger.error({ err: error, entityId, sectionId }, 'Failed to update character section');
    // Notify user of failure via followUp (since we deferred update). Surface the
    // real gateway message (or the honest "still applying" notice on a status-0
    // abort) instead of a generic retry prompt that masks 400 validation errors.
    await interaction.followUp({
      content: buildDashboardSaveErrorContent(error, 'character'),
      flags: MessageFlags.Ephemeral,
    });
  }
}

/**
 * Handle select menu interactions for dashboard
 */
export async function handleSelectMenu(interaction: StringSelectMenuInteraction): Promise<void> {
  const config = getConfig();
  const parsed = parseDashboardCustomId(interaction.customId);
  if (parsed?.entityType !== 'character' || parsed.entityId === undefined) {
    return;
  }

  // Discord's contract says a select-menu interaction always carries at
  // least one value, but nothing structurally prevents an empty array — and
  // an undefined here would throw on the startsWith below.
  const value = interaction.values[0];
  if (value === undefined) {
    logger.warn({ customId: interaction.customId }, 'Select menu arrived with no values');
    return;
  }
  const entityId = parsed.entityId;

  // isAdmin is needed for the admin-section security check below. The
  // rest of the section context (dashboardConfig, data, DashboardContext)
  // is resolved inside resolveCharacterSectionContext so the select-menu
  // path shares its preamble with the truncation-warning button handlers.
  const isAdmin = asIsAdmin(isBotOwner(interaction.user.id));

  // Handle section edit selection
  if (value.startsWith('edit-')) {
    const sectionId = value.replace('edit-', '');

    // SECURITY: Block non-admins from admin section
    if (sectionId === 'admin' && !isAdmin) {
      logger.warn(
        { userId: interaction.user.id, entityId, sectionId },
        'Non-admin attempted to select admin section'
      );
      await interaction.reply({
        content: renderSpec(
          CATALOG.error.permissionDenied('edit this section — bot administrators only')
        ),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // Section lookup + data fetch are shared with the truncation-warning
    // button handlers; see sectionContext.ts. Helper sends its own
    // ephemeral error reply and returns null on failure.
    const ctx = await resolveCharacterSectionContext(interaction, entityId, sectionId, config);
    if (ctx === null) {
      return;
    }

    // Gate the modal on an informed consent when any field in the section
    // currently holds a value longer than its modal maxLength. The silent
    // truncation would otherwise happen in ModalFactory without user
    // awareness — see BACKLOG Production Issue on character field
    // silent data loss.
    const overLength = detectOverLengthFields(ctx.section, ctx.data);
    if (overLength.length > 0) {
      await showTruncationWarning(interaction, ctx.section, entityId, overLength);
      return;
    }

    // Build and show section modal (with context for field visibility).
    // The showModal call is wrapped via showModalWithTimeoutCatch to handle
    // the 10062 case where Redis/gateway latency + the (forbidden-by-Discord)
    // inability to deferReply before showModal blew the 3-second budget.
    const modal = buildSectionModal(
      ctx.dashboardConfig,
      ctx.section,
      entityId,
      ctx.data,
      ctx.context
    );
    await showModalWithTimeoutCatch(
      interaction,
      modal,
      { source: 'handleSelectMenu', userId: interaction.user.id, entityId, sectionId },
      '⏰ Took too long to open the editor. Please re-select the section from the dashboard, ' +
        'or click Refresh if the menu is no longer responsive.'
    );
    return;
  }

  // Handle action selection
  if (value.startsWith('action-')) {
    const actionId = value.replace('action-', '');
    await handleAction(interaction, entityId, actionId, config);
  }
}

/**
 * Handle character-specific button actions (list, view, expand, delete)
 * Returns true if handled, false if not a character button
 */
async function handleCharacterButtonAction(
  interaction: ButtonInteraction,
  config: EnvConfig
): Promise<boolean> {
  const characterParsed = CharacterCustomIds.parse(interaction.customId);
  if (!characterParsed) {
    return false;
  }

  switch (characterParsed.action) {
    // Note: 'list' and 'sort' cases removed - browse pagination handled in index.ts

    case 'view': {
      if (characterParsed.viewPage === undefined || characterParsed.characterId === undefined) {
        return true;
      }
      await handleViewPagination(
        interaction,
        characterParsed.characterId,
        characterParsed.viewPage,
        config
      );
      return true;
    }

    case 'expand': {
      if (characterParsed.characterId === undefined || characterParsed.fieldName === undefined) {
        return true;
      }
      await handleExpandField(
        interaction,
        characterParsed.characterId,
        characterParsed.fieldName,
        config
      );
      return true;
    }

    case 'view-edit': {
      if (characterParsed.characterId === undefined) {
        return true;
      }
      await handleViewEdit(interaction, characterParsed.characterId, config);
      return true;
    }

    case 'delete_confirm': {
      if (characterParsed.characterId === undefined) {
        return true;
      }
      await handleDeleteButton(interaction, characterParsed.characterId, true);
      return true;
    }

    case 'delete_cancel': {
      if (characterParsed.characterId === undefined) {
        return true;
      }
      await handleDeleteButton(interaction, characterParsed.characterId, false);
      return true;
    }

    default:
      return false;
  }
}

/**
 * Handle button interactions for dashboard and list pagination
 */
export async function handleButton(interaction: ButtonInteraction): Promise<void> {
  const config = getConfig();

  // Handle character-specific buttons (list, view, expand, delete)
  if (await handleCharacterButtonAction(interaction, config)) {
    return;
  }

  // Handle dashboard buttons
  const parsed = parseDashboardCustomId(interaction.customId);
  if (parsed?.entityType !== 'character' || parsed.entityId === undefined) {
    return;
  }

  const entityId = parsed.entityId;
  const action = parsed.action;

  if (action === 'close') {
    await handleCloseButton(interaction, entityId);
    return;
  }

  if (action === 'back') {
    await ackUpdate(interaction);
    await handleSharedBackButton(interaction, 'character', entityId);
    return;
  }

  if (action === 'refresh') {
    await handleRefreshButton(interaction, entityId);
    return;
  }

  if (action === 'delete') {
    await handleDeleteAction(interaction, entityId, config);
    return;
  }

  // Truncation-warning flow: three buttons rendered after the user picks
  // a section containing values longer than the modal maxLength. See
  // truncationWarning.ts for the producer side. Underscored action names
  // match the existing `delete_confirm` / `delete_cancel` convention.
  const sectionId = parsed.sectionId;
  if (action === 'edit_truncated' && sectionId !== undefined) {
    await handleEditTruncatedButton(interaction, entityId, sectionId);
    return;
  }

  if (action === 'view_full' && sectionId !== undefined) {
    await handleViewFullButton(interaction, entityId, sectionId);
    return;
  }

  // `open_editor` is step 2 of the Edit-with-Truncation two-click flow.
  // The customId carries entity + section so the handler can build the
  // modal with zero pre-work (session warmed by step 1's handler).
  if (action === 'open_editor' && sectionId !== undefined) {
    await handleOpenEditorButton(interaction, entityId, sectionId);
    return;
  }

  if (action === 'cancel_edit') {
    await handleCancelEditButton(interaction);
  }
}

/** Dashboard-specific actions that this handler manages */
const DASHBOARD_ACTIONS = new Set([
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
]);

/**
 * Check if interaction is a character dashboard interaction.
 * Only matches dashboard-specific actions, not all character:: customIds.
 */
export function isCharacterDashboardInteraction(customId: string): boolean {
  // Must start with character::
  if (!isDashboardInteraction(customId, 'character')) {
    return false;
  }

  // Parse to check the action
  const parsed = CharacterCustomIds.parse(customId);
  if (parsed === null) {
    return false;
  }

  // Only return true for dashboard-specific actions
  return DASHBOARD_ACTIONS.has(parsed.action);
}
