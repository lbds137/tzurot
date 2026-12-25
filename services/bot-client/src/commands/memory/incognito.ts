/**
 * Memory Incognito Mode Handlers
 * Handles `/memory incognito enable|disable|status|forget` commands.
 *
 * `enable`, `disable`, and `status` are repointed to `/memory mode` for one
 * release (`enable` sets full Incognito via `setSessionMode`, `disable` sets
 * Normal via `setSessionMode`, `status` delegates to `handleModeStatus`).
 * `forget` is unchanged.
 */

import { escapeMarkdown, type SlashCommandSubcommandGroupBuilder } from 'discord.js';
import { SELECTOR_DESCRIPTION } from '@tzurot/common-types/constants/uxVocabulary';
import {
  memoryIncognitoEnableOptions,
  memoryIncognitoDisableOptions,
  memoryIncognitoForgetOptions,
} from '@tzurot/common-types/generated/commandOptions';
import {
  IncognitoForgetRequestSchema,
  type MemoryModeDuration,
} from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { createSuccessEmbed, createInfoEmbed } from '../../utils/commandHelpers.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { fetchAllSessionForOverride, handleModeStatus } from './mode.js';
import { MODE_TIMEFRAME_CHOICES } from './modeCommandGroups.js';
import {
  OLD_COMMAND_POINTER,
  formatOldIncognitoDisableReply,
  formatOldIncognitoEnableReply,
} from './modeText.js';
import { resolveMemoryModeTargetOrReply } from './resolveHelpers.js';

const logger = createLogger('memory-incognito');

/** Shared message for catch-all error logs in this module's handlers. */
const UNEXPECTED_ERROR_LOG_MESSAGE = 'Unexpected error';
/** Shared resource noun for the incognito classify paths. */
const INCOGNITO_RESOURCE = 'incognito mode';

/**
 * Handle `/memory incognito enable` — sets full Incognito via `setSessionMode`.
 */
export async function handleIncognitoEnable(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryIncognitoEnableOptions(context.interaction);
  const personalityInput = options.character();
  const duration = options.timeframe() as MemoryModeDuration;

  try {
    const resolved = await resolveMemoryModeTargetOrReply(context, userClient, personalityInput);
    if (resolved === null) {
      return;
    }

    const result = await userClient.setSessionMode({
      personalityId: resolved.id,
      mode: 'incognito',
      duration,
    });

    if (!result.ok) {
      logger.warn(
        { userId, personalityId: resolved.id, duration, status: result.status },
        'Enable failed'
      );
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, INCOGNITO_RESOURCE, {
            failedAction: 'enable incognito mode',
          })
        ),
      });
      return;
    }

    const data = result.data;
    const needsAllDetails =
      data.entry.personalityId !== 'all' && data.effectiveMode !== data.entry.mode;
    const allSession = needsAllDetails
      ? await fetchAllSessionForOverride(userClient, userId)
      : undefined;
    const characterName =
      data.entry.personalityId === 'all'
        ? null
        : (data.personalityName ?? resolved.name ?? data.entry.personalityId);

    const content = formatOldIncognitoEnableReply({
      entry: data.entry,
      effectiveMode: data.effectiveMode,
      previousMode: data.previousMode,
      characterName,
      allSession,
    });

    await context.editReply({ content });

    logger.info(
      { userId, personalityId: data.entry.personalityId, duration },
      'Mode enabled via repointed incognito command'
    );
  } catch (error) {
    logger.error({ err: error, userId }, UNEXPECTED_ERROR_LOG_MESSAGE);
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, INCOGNITO_RESOURCE, { failedAction: 'enable incognito mode' })
      ),
    });
  }
}

/**
 * Handle `/memory incognito disable` — sets Normal via `setSessionMode`.
 */
export async function handleIncognitoDisable(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryIncognitoDisableOptions(context.interaction);
  const personalityInput = options.character();

  try {
    const resolved = await resolveMemoryModeTargetOrReply(context, userClient, personalityInput);
    if (resolved === null) {
      return;
    }

    const result = await userClient.setSessionMode({
      personalityId: resolved.id,
      mode: 'normal',
    });

    if (!result.ok) {
      logger.warn({ userId, personalityId: resolved.id, status: result.status }, 'Disable failed');
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, INCOGNITO_RESOURCE, {
            failedAction: 'disable incognito mode',
          })
        ),
      });
      return;
    }

    const data = result.data;
    const needsAllDetails =
      data.entry.personalityId !== 'all' && data.effectiveMode !== data.entry.mode;
    const allSession = needsAllDetails
      ? await fetchAllSessionForOverride(userClient, userId)
      : undefined;
    const characterName =
      data.entry.personalityId === 'all'
        ? null
        : (data.personalityName ?? resolved.name ?? data.entry.personalityId);

    const content = formatOldIncognitoDisableReply({
      entry: data.entry,
      effectiveMode: data.effectiveMode,
      previousMode: data.previousMode,
      characterName,
      allSession,
    });

    await context.editReply({ content });

    logger.info(
      {
        userId,
        personalityId: data.entry.personalityId,
        previousMode: data.previousMode,
        effectiveMode: data.effectiveMode,
      },
      'Mode disabled via repointed incognito command'
    );
  } catch (error) {
    logger.error({ err: error, userId }, UNEXPECTED_ERROR_LOG_MESSAGE);
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, INCOGNITO_RESOURCE, {
          failedAction: 'disable incognito mode',
        })
      ),
    });
  }
}

/**
 * Handle `/memory incognito status` — delegates to `/memory mode status` with the pointer line.
 */
export async function handleIncognitoStatus(context: DeferredCommandContext): Promise<void> {
  await handleModeStatus(context, OLD_COMMAND_POINTER);
}

/**
 * Handle `/memory incognito forget` (unchanged).
 */
export async function handleIncognitoForget(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryIncognitoForgetOptions(context.interaction);
  const personalityInput = options.character();
  const timeframe = options.timeframe();

  try {
    const resolved = await resolveMemoryModeTargetOrReply(context, userClient, personalityInput);
    if (resolved === null) {
      return;
    }

    // Discord slash-command `choices` constrains the runtime value, but the
    // generated `commandOptions` typing is plain `string`. Narrow via the API
    // schema itself (the single source of truth) rather than an unchecked cast:
    // if Discord's choices ever drift from the enum, this fails closed with a
    // clear error instead of forwarding an invalid value to a 400.
    const timeframeParse = IncognitoForgetRequestSchema.shape.timeframe.safeParse(timeframe);
    if (!timeframeParse.success) {
      logger.warn({ userId, personalityId: resolved.id, timeframe }, 'Invalid incognito timeframe');
      await context.editReply({
        content: renderSpec(
          CATALOG.error.validation('Invalid timeframe. Please pick one of the provided choices.')
        ),
      });
      return;
    }

    const result = await userClient.incognitoForget({
      personalityId: resolved.id,
      timeframe: timeframeParse.data,
    });

    if (!result.ok) {
      logger.warn(
        { userId, personalityId: resolved.id, timeframe, status: result.status },
        'Forget failed'
      );
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, 'memories', { failedAction: 'delete recent memories' })
        ),
      });
      return;
    }

    const data = result.data;

    const embed =
      data.deletedCount > 0
        ? createSuccessEmbed(
            '🗑️ Memories Deleted',
            `**${data.deletedCount} memories** from the last ${timeframe} have been deleted.\n\n${data.personalities.length > 0 ? `**Affected characters:** ${data.personalities.map(p => escapeMarkdown(p)).join(', ')}` : ''}\n\n*Note: Locked memories are preserved.*`
          )
        : createInfoEmbed(
            '🗑️ No Memories Found',
            `No unlocked memories found in the last ${timeframe} for **${escapeMarkdown(resolved.name ?? personalityInput)}**.`
          );

    await context.editReply({ embeds: [embed] });

    logger.info(
      { userId, personalityId: resolved.id, timeframe, deletedCount: data.deletedCount },
      'Forget executed'
    );
  } catch (error) {
    logger.error({ err: error, userId }, UNEXPECTED_ERROR_LOG_MESSAGE);
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, 'memories', { failedAction: 'delete recent memories' })
      ),
    });
  }
}

/** Subcommand group builder for `/memory incognito` (sole group builder in this module). */
export function buildIncognitoSubcommandGroup(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('incognito')
    .setDescription('Manage incognito mode (disable memory saving)')
    .addSubcommand(subcommand =>
      subcommand
        .setName('enable')
        .setDescription('Enable incognito mode - new memories will NOT be saved')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — or "all" for global incognito`)
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addStringOption(option =>
          option
            .setName('timeframe')
            .setDescription('How long to stay in incognito mode')
            .setRequired(true)
            .addChoices(...MODE_TIMEFRAME_CHOICES)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('disable')
        .setDescription('Disable incognito mode - resume saving memories')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(
              `${SELECTOR_DESCRIPTION.character} — or "all" to disable global incognito`
            )
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('status')
        .setDescription('Check current incognito mode status')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — omit for all active sessions`)
            .setRequired(false)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('forget')
        .setDescription('Retroactively delete recent memories')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — or "all" for all characters`)
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addStringOption(option =>
          option
            .setName('timeframe')
            .setDescription('How far back to delete memories')
            .setRequired(true)
            .addChoices(
              { name: 'Last 5 minutes', value: '5m' },
              { name: 'Last 15 minutes', value: '15m' },
              { name: 'Last hour', value: '1h' }
            )
        )
    );
}
