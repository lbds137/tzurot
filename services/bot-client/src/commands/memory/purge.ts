/**
 * Purge Handler
 * Handles /memory purge command - delete ALL memories for a character.
 * Requires typed confirmation via the shared Tier-B destructive flow
 * (utils/confirmation/confirmDestructive.ts): warning + Cancel/Proceed →
 * typed-phrase modal → token handshake → purge.
 *
 * Routing model (per `.claude/rules/04-discord.md` "Component Interaction
 * Routing"): the slash command renders the warning and returns; button +
 * modal interactions route via CommandHandler → memory's component router →
 * the exports below. State is restart-safe: personalityId rides the
 * destructive customId's entity segment, and the personality display name
 * (needed for the gateway-validated dynamic phrase) rides the warning
 * embed's footer.
 */

import {
  escapeMarkdown,
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { memoryPurgeOptions } from '@tzurot/common-types/generated/commandOptions';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type UserClient } from '@tzurot/clients';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { createSuccessEmbed } from '../../utils/commandHelpers.js';
import { resolveRequiredPersonality } from './resolveHelpers.js';
import {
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
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { ackUpdate } from '../../ux/render/reply.js';
import {
  SCOPE_ALL,
  SCOPE_MALFORMED,
  buildPurgeFooter,
  buildPurgePersonaPickerRow,
  parsePurgePersonaSelectId,
  readNameFromFooter,
  readScopeFromFooter,
  type PurgeScope,
} from './purgePersonaPicker.js';

const logger = createLogger('memory-purge');

/** Destructive-customId operation segment for /memory purge. */
export const MEMORY_PURGE_OPERATION = 'purge';

/**
 * Build the confirmation phrase the user must type. The GATEWAY validates
 * this exact form server-side (issuePurgeToken) — a wire contract; never
 * derive it any other way.
 */
function getConfirmationPhrase(personalityName: string): string {
  return `DELETE ${personalityName.toUpperCase()} MEMORIES`;
}

/** Modal display for the purge flow — phrase is the wire-contract override. */
function purgeModalDisplay(personalityName: string): DestructiveModalDisplay {
  return hardDeleteModalDisplay(personalityName, getConfirmationPhrase(personalityName));
}

/** Read the personality display name from the warning embed's footer. */
function readPersonalityNameFromMessage(
  interaction: ButtonInteraction | ModalSubmitInteraction
): string | null {
  return readNameFromFooter(interaction.message?.embeds[0]?.footer?.text);
}

/** What the warning embed describes: counts plus where they came from. */
interface PurgeWarningParams {
  personalityId: string;
  personalityName: string;
  totalCount: number;
  lockedCount: number;
  /** Persona the counts are scoped to; undefined = every persona the user owns. */
  persona?: { name: string };
  /** Footer scope; null writes no Scope segment (single-persona path). */
  footerScope: PurgeScope | null;
  /** True when the user chose "all" out of several personas. */
  allOfMany: boolean;
}

/** Build the destructive warning (embed + buttons) for a purge scope. */
function buildPurgeWarning(params: PurgeWarningParams): ReturnType<typeof buildDestructiveWarning> {
  const { personalityName, totalCount, lockedCount, persona } = params;
  const deletableCount = totalCount - lockedCount;
  const character = `**${escapeMarkdown(personalityName)}**`;
  let scopeText = '';
  if (persona !== undefined) {
    scopeText = ` from persona **${escapeMarkdown(persona.name)}**`;
  } else if (params.allOfMany) {
    scopeText = ' from **all your personas**';
  }

  let description = `You are about to **permanently delete ALL ${deletableCount} memories** for ${character}${scopeText}.`;
  if (lockedCount > 0) {
    description += `\n\n**${lockedCount}** locked (core) memories will be preserved.`;
  }
  description += '\n\n**This action cannot be undone.**';
  description += '\n\nTo confirm, you will need to type:';
  description += `\n\`${getConfirmationPhrase(personalityName)}\``;

  return buildDestructiveWarning({
    source: 'memory',
    operation: MEMORY_PURGE_OPERATION,
    entityId: params.personalityId,
    warningTitle: 'DANGER: Purge All Memories',
    warningDescription: description,
    footerText: buildPurgeFooter(personalityName, params.footerScope),
    buttonLabel: 'I Understand - Proceed',
    ...purgeModalDisplay(personalityName),
  });
}

/**
 * Handle /memory purge — show warning + confirmation buttons, then return.
 * Button + modal handling continues via handlePurgeButton / handlePurgeModal.
 * A caller who owns several personas with memories for the character picks
 * the scope first (handlePurgePersonaSelect continues from there).
 */
export async function handlePurge(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryPurgeOptions(context.interaction);
  const personalityInput = options.character();

  try {
    const personalityId = await resolveRequiredPersonality(context, userClient, personalityInput);
    if (personalityId === null) {
      return;
    }

    const statsResult = await userClient.getStats({ personalityId });

    if (!statsResult.ok) {
      logger.warn({ userId, personalityInput, status: statsResult.status }, 'Purge stats failed');
      await context.editReply({
        content:
          statsResult.status === 404
            ? renderSpec(
                CATALOG.error.notFound('Character', { name: escapeMarkdown(personalityInput) })
              )
            : renderSpec(
                classifyGatewayFailure(statsResult, 'memory stats', { operation: 'read' })
              ),
      });
      return;
    }

    const stats = statsResult.data;

    if (stats.totalCount === 0) {
      await context.editReply({
        content: `No memories found for **${escapeMarkdown(stats.personalityName)}**.`,
      });
      return;
    }

    if (stats.personas.length >= 2) {
      await context.editReply({
        content: renderSpec(
          CATALOG.info.note(
            `**${escapeMarkdown(stats.personalityName)}** has memories under ${stats.personas.length} of your personas. Which should be purged?`
          )
        ),
        components: [
          buildPurgePersonaPickerRow({
            personalityId,
            personas: stats.personas,
            totalCount: stats.totalCount,
          }),
        ],
      });
      return;
    }

    await context.editReply(
      buildPurgeWarning({
        personalityId,
        personalityName: stats.personalityName,
        totalCount: stats.totalCount,
        lockedCount: stats.lockedCount,
        footerScope: null,
        allOfMany: false,
      })
    );
  } catch (error) {
    logger.error({ err: error, userId }, 'Unexpected error');
    await context.editReply({
      content: renderSpec(
        // handlePurge's catch only wraps the READ phase (resolve + getStats);
        // the purge WRITE has its own error path in the handshake.
        classifyGatewayFailure(error, 'memories', { operation: 'read' })
      ),
    });
  }
}

/** Replace the picker message with a plain notice (no components). */
async function replacePickerWithNotice(
  interaction: StringSelectMenuInteraction,
  content: string
): Promise<void> {
  await interaction.editReply({ content, embeds: [], components: [] });
}

/**
 * Handle the persona picker select (memory::purge-persona::<personalityId>).
 * Stats are re-fetched after the ack — the picker may be stale — and the
 * message is edited into the scoped destructive warning.
 */
export async function handlePurgePersonaSelect(
  interaction: StringSelectMenuInteraction
): Promise<void> {
  const parsed = parsePurgePersonaSelectId(interaction.customId);
  const choice = interaction.values[0];
  if (parsed === null || choice === undefined) {
    await replyValidationError(interaction, 'Malformed persona choice.');
    return;
  }
  const invokerId = interaction.message.interactionMetadata?.user.id;
  if (invokerId !== undefined && invokerId !== interaction.user.id) {
    await replyValidationError(interaction, 'Only the person who ran this command can choose.');
    return;
  }

  await ackUpdate(interaction);

  const { userClient } = clientsFor(interaction);
  try {
    const statsResult = await userClient.getStats({ personalityId: parsed.personalityId });
    if (!statsResult.ok) {
      logger.warn(
        { userId: interaction.user.id, status: statsResult.status },
        'Purge re-stats failed'
      );
      await replacePickerWithNotice(
        interaction,
        renderSpec(classifyGatewayFailure(statsResult, 'memory stats', { operation: 'read' }))
      );
      return;
    }

    const stats = statsResult.data;
    const isAll = choice === SCOPE_ALL;
    const persona = isAll ? undefined : stats.personas.find(p => p.personaId === choice);
    const totalCount = isAll ? stats.totalCount : (persona?.totalCount ?? 0);
    if (totalCount === 0) {
      await replacePickerWithNotice(
        interaction,
        isAll
          ? `No memories found for **${escapeMarkdown(stats.personalityName)}**.`
          : 'That persona has no memories left.'
      );
      return;
    }

    await interaction.editReply({
      content: null,
      ...buildPurgeWarning({
        personalityId: parsed.personalityId,
        personalityName: stats.personalityName,
        totalCount,
        lockedCount: isAll ? stats.lockedCount : (persona?.lockedCount ?? 0),
        persona,
        footerScope: choice,
        allOfMany: isAll,
      }),
    });
  } catch (error) {
    logger.error({ err: error, userId: interaction.user.id }, 'Unexpected error in persona select');
    await replacePickerWithNotice(
      interaction,
      renderSpec(classifyGatewayFailure(error, 'memories', { operation: 'read' }))
    );
  }
}

/**
 * Handle proceed/cancel button clicks for /memory purge, routed from the
 * memory component router's destructive branch. Invoker ownership, modal
 * derivation, and ack discipline are owned by the Tier-B factory.
 */
export async function handlePurgeButton(interaction: ButtonInteraction): Promise<void> {
  const parsed = DestructiveCustomIds.parse(interaction.customId);
  if (parsed === null) {
    await replyValidationError(interaction, 'Malformed purge interaction.');
    return;
  }

  if (parsed.action === 'cancel_button') {
    await handleDestructiveCancel(interaction, 'Purge cancelled.');
    return;
  }

  if (parsed.action !== 'confirm_button') {
    logger.warn({ customId: interaction.customId }, 'Unknown purge button action');
    await replyValidationError(interaction, 'Unknown interaction.');
    return;
  }

  if (parsed.entityId === undefined || parsed.entityId === '') {
    logger.warn({ customId: interaction.customId }, 'Purge proceed button missing personalityId');
    await replyValidationError(interaction, 'Malformed purge button (missing character ID).');
    return;
  }

  const personalityName = readPersonalityNameFromMessage(interaction);
  if (personalityName === null) {
    logger.warn({ customId: interaction.customId }, 'Purge proceed button missing footer name');
    await replyValidationError(
      interaction,
      'This confirmation prompt is missing required state. Please run `/memory purge` again.'
    );
    return;
  }

  if (readScopeFromFooter(interaction.message?.embeds[0]?.footer?.text) === SCOPE_MALFORMED) {
    logger.warn({ customId: interaction.customId }, 'Purge proceed button has malformed scope');
    await replyValidationError(
      interaction,
      'This confirmation prompt has an unreadable scope. Please run `/memory purge` again.'
    );
    return;
  }

  await handleDestructiveConfirmButton(interaction, purgeModalDisplay(personalityName));
}

/**
 * Two-step purge handshake: exchange the confirmation phrase for a short-
 * lived purge token, then redeem the token to actually purge. The execute
 * call sees only the token — `personalityId` lives server-side under the
 * token key, eliminating phrase-vs-personality drift across the round trip.
 */
async function executePurgeHandshake(opts: {
  userClient: UserClient;
  userId: string;
  personalityId: string;
  enteredPhrase: string;
  scope: PurgeScope;
}): Promise<DestructiveOperationResult> {
  const { userClient, userId, personalityId, enteredPhrase, scope } = opts;
  // A persona id binds the token to that persona; "all" sends no personaId.
  const personaId = scope === SCOPE_ALL ? undefined : scope;
  const tokenResult = await userClient.issuePurgeToken({
    personalityId,
    confirmationPhrase: enteredPhrase,
    ...(personaId === undefined ? {} : { personaId }),
  });

  if (!tokenResult.ok) {
    return {
      success: false,
      errorMessage: renderSpec(
        classifyGatewayFailure(tokenResult, 'purge', { failedAction: 'confirm the purge' })
      ),
    };
  }

  const purgeResult = await userClient.purge({ purgeToken: tokenResult.data.purgeToken });

  if (!purgeResult.ok) {
    return {
      success: false,
      errorMessage: renderSpec(
        classifyGatewayFailure(purgeResult, 'memories', { failedAction: 'purge the memories' })
      ),
    };
  }

  const result = purgeResult.data;
  const scopeText = personaId === undefined ? '' : ' from the selected persona';
  let successDescription = `Purged **${result.deletedCount}** memories for **${escapeMarkdown(result.personalityName)}**${scopeText}.`;
  if (result.lockedPreserved > 0) {
    successDescription += `\n\n**${result.lockedPreserved}** locked (core) memories were preserved.`;
  }

  logger.warn(
    {
      userId,
      personalityId,
      scoped: personaId !== undefined,
      deletedCount: result.deletedCount,
      lockedPreserved: result.lockedPreserved,
    },
    'PURGE completed'
  );

  return {
    success: true,
    successEmbed: createSuccessEmbed('Memories Purged', successDescription),
  };
}

/**
 * Handle the "type the phrase" modal submission for /memory purge, routed
 * from the memory component router's destructive branch.
 */
export async function handlePurgeModal(interaction: ModalSubmitInteraction): Promise<void> {
  const parsed = DestructiveCustomIds.parse(interaction.customId);
  const personalityId = parsed?.entityId;
  if (personalityId === undefined || personalityId === '') {
    logger.warn({ customId: interaction.customId }, 'Purge modal missing personalityId');
    await replyValidationError(interaction, 'Malformed purge modal (missing character ID).');
    return;
  }

  const personalityName = readPersonalityNameFromMessage(interaction);
  if (personalityName === null) {
    logger.warn({ customId: interaction.customId }, 'Purge modal missing footer name');
    await replyValidationError(
      interaction,
      'Confirmation state lost. Please run `/memory purge` again.'
    );
    return;
  }

  const scope = readScopeFromFooter(interaction.message?.embeds[0]?.footer?.text);
  if (scope === SCOPE_MALFORMED) {
    logger.warn({ customId: interaction.customId }, 'Purge modal has malformed scope');
    await replyValidationError(
      interaction,
      'Confirmation scope is unreadable. Please run `/memory purge` again.'
    );
    return;
  }

  const expectedPhrase = getConfirmationPhrase(personalityName);
  const { userClient } = clientsFor(interaction);

  await handleDestructiveModalSubmit(
    interaction,
    expectedPhrase,
    enteredPhrase =>
      executePurgeHandshake({
        userClient,
        userId: interaction.user.id,
        personalityId,
        enteredPhrase,
        scope,
      }),
    {
      progressContent: 'Purging memories…',
      appliedNotice: {
        whatApplied: 'The memories were purged',
        verifySteer: 'Use /memory browse to verify.',
      },
    }
  );
}
