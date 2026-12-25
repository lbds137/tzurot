/**
 * Memory Fresh Mode Handlers (repointed to `/memory mode` for one release)
 * Handles `/memory fresh enable|disable|status` commands.
 *
 * `enable` and `disable` keep calling `enableFresh` / `disableFresh` so they
 * only touch the fresh switch and preserve separate end times on the incognito
 * switch, then read back the combined mode via `getSessionModes`.
 */

import type { SlashCommandSubcommandGroupBuilder } from 'discord.js';
import { SELECTOR_DESCRIPTION } from '@tzurot/common-types/constants/uxVocabulary';
import {
  memoryFreshEnableOptions,
  memoryFreshDisableOptions,
} from '@tzurot/common-types/generated/commandOptions';
import type { MemoryModeDuration } from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { handleModeStatus } from './mode.js';
import { MODE_TIMEFRAME_CHOICES } from './modeCommandGroups.js';
import {
  OLD_COMMAND_POINTER,
  formatOldFreshDisableFallbackReply,
  formatOldFreshDisableReply,
  formatOldFreshEnableFallbackReply,
  formatOldFreshEnableReply,
} from './modeText.js';
import { resolveMemoryModeTargetOrReply } from './resolveHelpers.js';

const logger = createLogger('memory-fresh');

const UNEXPECTED_ERROR_LOG_MESSAGE = 'Unexpected error';
const FRESH_RESOURCE = 'fresh mode';

/**
 * Handle `/memory fresh enable`
 */
export async function handleFreshEnable(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryFreshEnableOptions(context.interaction);
  const personalityInput = options.character();
  const duration = options.timeframe() as MemoryModeDuration;

  let resolved: { id: string; name: string | null } | null;
  try {
    resolved = await resolveMemoryModeTargetOrReply(context, userClient, personalityInput);
    if (resolved === null) {
      return;
    }

    const result = await userClient.enableFresh({ personalityId: resolved.id, duration });

    if (!result.ok) {
      logger.warn(
        { userId, personalityId: resolved.id, duration, status: result.status },
        'Enable failed'
      );
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, FRESH_RESOURCE, { failedAction: 'enable fresh mode' })
        ),
      });
      return;
    }

    logger.info(
      {
        userId,
        personalityId: resolved.id,
        duration,
        wasAlreadyActive: result.data.wasAlreadyActive,
      },
      'Mode enabled'
    );
  } catch (error) {
    logger.error({ err: error, userId }, UNEXPECTED_ERROR_LOG_MESSAGE);
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, FRESH_RESOURCE, { failedAction: 'enable fresh mode' })
      ),
    });
    return;
  }

  const characterName = resolved.id === 'all' ? null : (resolved.name ?? resolved.id);
  try {
    const statusResult = await userClient.getSessionModes({ personalityId: resolved.id });
    if (!statusResult.ok) {
      logger.warn(
        { userId, personalityId: resolved.id, status: statusResult.status },
        'Post-write session mode read failed after fresh enable'
      );
      await context.editReply({ content: formatOldFreshEnableFallbackReply(characterName) });
      return;
    }

    const targetEntry = statusResult.data.sessions.find(s => s.personalityId === resolved.id);
    if (targetEntry === undefined) {
      await context.editReply({ content: formatOldFreshEnableFallbackReply(characterName) });
      return;
    }

    const allEntry =
      resolved.id === 'all'
        ? undefined
        : statusResult.data.sessions.find(s => s.personalityId === 'all');
    const effectiveMode = statusResult.data.effectiveMode ?? targetEntry.mode;

    const content = formatOldFreshEnableReply({
      entry: targetEntry,
      effectiveMode,
      previousMode: 'normal',
      characterName,
      allSession:
        allEntry !== undefined ? { mode: allEntry.mode, expiresAt: allEntry.expiresAt } : null,
    });
    await context.editReply({ content });
  } catch (error) {
    logger.warn(
      { err: error, userId, personalityId: resolved.id },
      'Post-write session mode read threw after fresh enable'
    );
    await context.editReply({ content: formatOldFreshEnableFallbackReply(characterName) });
  }
}

/**
 * Handle `/memory fresh disable`
 */
export async function handleFreshDisable(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryFreshDisableOptions(context.interaction);
  const personalityInput = options.character();

  let resolved: { id: string; name: string | null } | null;
  try {
    resolved = await resolveMemoryModeTargetOrReply(context, userClient, personalityInput);
    if (resolved === null) {
      return;
    }

    const result = await userClient.disableFresh({ personalityId: resolved.id });

    if (!result.ok) {
      logger.warn({ userId, personalityId: resolved.id, status: result.status }, 'Disable failed');
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, FRESH_RESOURCE, { failedAction: 'disable fresh mode' })
        ),
      });
      return;
    }

    logger.info(
      { userId, personalityId: resolved.id, wasActive: result.data.disabled },
      'Mode disabled'
    );
  } catch (error) {
    logger.error({ err: error, userId }, UNEXPECTED_ERROR_LOG_MESSAGE);
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, FRESH_RESOURCE, { failedAction: 'disable fresh mode' })
      ),
    });
    return;
  }

  const characterName = resolved.id === 'all' ? null : (resolved.name ?? resolved.id);
  try {
    const statusResult = await userClient.getSessionModes({ personalityId: resolved.id });
    if (!statusResult.ok) {
      logger.warn(
        { userId, personalityId: resolved.id, status: statusResult.status },
        'Post-write session mode read failed after fresh disable'
      );
      await context.editReply({ content: formatOldFreshDisableFallbackReply(characterName) });
      return;
    }

    const targetEntry = statusResult.data.sessions.find(s => s.personalityId === resolved.id) ?? {
      personalityId: resolved.id,
      mode: 'normal' as const,
      expiresAt: null,
      nextMode: null,
    };
    const allEntry =
      resolved.id === 'all'
        ? undefined
        : statusResult.data.sessions.find(s => s.personalityId === 'all');
    const effectiveMode = statusResult.data.effectiveMode ?? targetEntry.mode;

    const content = formatOldFreshDisableReply({
      entry: targetEntry,
      effectiveMode,
      previousMode: 'fresh',
      characterName,
      allSession:
        allEntry !== undefined ? { mode: allEntry.mode, expiresAt: allEntry.expiresAt } : null,
    });
    await context.editReply({ content });
  } catch (error) {
    logger.warn(
      { err: error, userId, personalityId: resolved.id },
      'Post-write session mode read threw after fresh disable'
    );
    await context.editReply({ content: formatOldFreshDisableFallbackReply(characterName) });
  }
}

/**
 * Handle `/memory fresh status` — delegates to `/memory mode status` with the pointer line.
 */
export async function handleFreshStatus(context: DeferredCommandContext): Promise<void> {
  await handleModeStatus(context, OLD_COMMAND_POINTER);
}

/** Subcommand group builder for `/memory fresh` (sole group builder in this module). */
export function buildFreshSubcommandGroup(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('fresh')
    .setDescription(
      'Fresh-start mode — replies skip memories of you, recent days and other channels (nothing is deleted)'
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('enable')
        .setDescription(
          'Start fresh — replies skip memories, the recent-days recap and other channels (all kept)'
        )
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — or "all" for every character`)
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addStringOption(option =>
          option
            .setName('timeframe')
            .setDescription('How long to stay fresh')
            .setRequired(true)
            .addChoices(...MODE_TIMEFRAME_CHOICES)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('disable')
        .setDescription(
          'End fresh mode — replies use memories, recent days and other channels again'
        )
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — or "all" to end a global session`)
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('status')
        .setDescription('See where fresh mode is active')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — omit for all active sessions`)
            .setRequired(false)
            .setAutocomplete(true)
        )
    );
}
