/**
 * Persona Delete Confirmation Flow (Tier-B typed-phrase confirmation)
 *
 * Shows live impact counts (messages, memories, pinned memories) and requires
 * typing `DELETE` in a modal before deleting the persona.
 */

import { escapeMarkdown, type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js';
import type { PersonaDeleteImpactResponse } from '@tzurot/common-types/schemas/api/persona';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  FIXED_DELETE_PHRASE,
  buildDestructiveWarning,
  handleDestructiveCancel,
  handleDestructiveConfirmButton,
  handleDestructiveModalSubmit,
  hardDeleteModalDisplay,
  replyValidationError,
  type DestructiveModalDisplay,
  type DestructiveOperationResult,
} from '../../utils/confirmation/confirmDestructive.js';
import { DestructiveCustomIds } from '../../utils/customIds.js';
import { formatSuccessBanner } from '../../utils/dashboard/messages.js';
import { renderPostActionScreen } from '../../utils/dashboard/postActionScreen.js';
import { refreshDashboardUI } from '../../utils/dashboard/refreshHandler.js';
import { requireDeferredSession } from '../../utils/dashboard/sessionHelpers.js';
import { getSessionManager } from '../../utils/dashboard/SessionManager.js';
import type { DashboardSession } from '../../utils/dashboard/types.js';
import { clampEmbedText, EMBED_CAPS } from '../../utils/embedLimits.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { renderSpec } from '../../ux/render/render.js';
import { deletePersona } from './api.js';
import {
  PERSONA_DASHBOARD_CONFIG,
  buildPersonaDashboardOptions,
  type FlattenedPersonaData,
} from './config.js';

const logger = createLogger('persona-delete-flow');

/** Operation identifier carried in DestructiveCustomIds for persona deletion. */
export const PERSONA_DELETE_OPERATION = 'persona-delete';

/** Shared modal display for persona deletion (fixed `DELETE` confirmation phrase). */
function personaDeleteModalDisplay(): DestructiveModalDisplay {
  return hardDeleteModalDisplay('persona', FIXED_DELETE_PHRASE);
}

/**
 * Build the Tier-B warning embed and Cancel / Delete Forever buttons for
 * persona deletion.
 */
export function buildPersonaDeleteWarning(
  entityId: string,
  personaName: string,
  impact: PersonaDeleteImpactResponse
): ReturnType<typeof buildDestructiveWarning> {
  const escapedName = escapeMarkdown(personaName, { maskedLink: true });
  const pinnedClause =
    impact.lockedMemories > 0 ? ` (including **${impact.lockedMemories}** pinned)` : '';

  const warningDescription =
    '**This action is PERMANENT and cannot be undone!**\n\n' +
    `Deleting **${escapedName}** will permanently delete:\n` +
    `• **${impact.messages}** conversation message(s)\n` +
    `• **${impact.memories}** long-term memories${pinnedClause}\n` +
    '• Facts, recaps, and history settings tied to this persona\n' +
    '• Any character-specific overrides using this persona\n\n' +
    `To confirm, click **Delete Forever** and type \`${FIXED_DELETE_PHRASE}\`.`;

  const display = personaDeleteModalDisplay();
  return buildDestructiveWarning({
    source: 'persona',
    operation: PERSONA_DELETE_OPERATION,
    entityId,
    warningTitle: clampEmbedText(`Delete Persona: ${personaName}`, EMBED_CAPS.title),
    warningDescription,
    buttonLabel: 'Delete Forever',
    ...display,
  });
}

/**
 * Route Cancel / Delete Forever button clicks for persona deletion.
 *
 * No deferUpdate before showModal — handleDestructiveConfirmButton calls
 * interaction.showModal directly as the first response.
 */
export async function handlePersonaDeleteButton(interaction: ButtonInteraction): Promise<void> {
  const parsed = DestructiveCustomIds.parse(interaction.customId);
  if (parsed === null) {
    return;
  }

  if (parsed.action === 'cancel_button') {
    await handleDestructiveCancel(interaction, async cancelParsed => {
      if (cancelParsed.entityId === undefined) {
        logger.warn({ customId: interaction.customId }, 'Persona delete cancel missing entityId');
        await replyValidationError(interaction, 'Malformed confirmation interaction.');
        return;
      }

      const session = await requireDeferredSession<FlattenedPersonaData>(
        interaction,
        'persona',
        cancelParsed.entityId,
        '/persona browse'
      );
      if (session === null) {
        return;
      }

      await refreshDashboardUI({
        interaction,
        entityId: cancelParsed.entityId,
        data: session.data,
        dashboardConfig: PERSONA_DASHBOARD_CONFIG,
        buildOptions: buildPersonaDashboardOptions,
      });
    });
    return;
  }

  if (parsed.action === 'confirm_button') {
    await handleDestructiveConfirmButton(interaction, personaDeleteModalDisplay());
  }
}

/**
 * Handle typed-phrase modal submission for persona deletion.
 */
export async function handlePersonaDeleteModal(interaction: ModalSubmitInteraction): Promise<void> {
  const parsed = DestructiveCustomIds.parse(interaction.customId);
  if (parsed?.action !== 'modal_submit') {
    return;
  }

  const entityId = parsed.entityId;
  if (entityId === undefined) {
    logger.warn({ customId: interaction.customId }, 'Persona delete modal missing entityId');
    await replyValidationError(interaction, 'Malformed confirmation interaction.');
    return;
  }

  const executeOperation = async (): Promise<DestructiveOperationResult> => {
    const sessionManager = getSessionManager();
    let session: DashboardSession<FlattenedPersonaData> | null = null;
    try {
      session = await sessionManager.get<FlattenedPersonaData>(
        interaction.user.id,
        'persona',
        entityId
      );
    } catch (err) {
      logger.warn(
        { err, userId: interaction.user.id, entityId },
        'Failed to read persona session before delete'
      );
    }

    const personaName = session?.data.name ?? 'Persona';
    const postActionSession = {
      userId: interaction.user.id,
      entityType: 'persona' as const,
      entityId,
      browseContext: session?.data.browseContext,
    };

    const { userClient } = clientsFor(interaction);
    const result = await deletePersona(entityId, userClient, interaction.user.id);

    if (!result.success) {
      const errorContent = renderSpec(
        CATALOG.error.gatewayRejection(result.error ?? 'Delete failed')
      );
      return {
        success: false,
        errorMessage: errorContent,
        renderResult: async modalInteraction => {
          await renderPostActionScreen({
            interaction: modalInteraction,
            session: postActionSession,
            outcome: {
              kind: 'error',
              content: errorContent,
            },
          });
        },
      };
    }

    logger.info({ userId: interaction.user.id, entityId }, 'Persona deleted');

    return {
      success: true,
      renderResult: async modalInteraction => {
        await renderPostActionScreen({
          interaction: modalInteraction,
          session: postActionSession,
          outcome: {
            kind: 'success',
            banner: formatSuccessBanner('Deleted persona', personaName),
          },
        });
      },
    };
  };

  await handleDestructiveModalSubmit(interaction, FIXED_DELETE_PHRASE, executeOperation, {
    progressContent: 'Deleting persona…',
    appliedNotice: {
      whatApplied: 'The persona was deleted',
      verifySteer: 'Run `/persona browse` to verify.',
    },
  });
}
