/**
 * Timezone Set Handler
 * Handles /settings timezone set command
 */

import { getTimezoneInfo, timezoneDisplayName } from '@tzurot/common-types/constants/timezone';
import { settingsTimezoneSetOptions } from '@tzurot/common-types/generated/commandOptions';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../../utils/commandContext/types.js';
import { clientsFor } from '../../../utils/gatewayClients.js';
import { createSuccessEmbed } from '../../../utils/commandHelpers.js';
import { getCurrentTimeInTimezone } from './utils.js';

const logger = createLogger('timezone-set');

/**
 * Handle /settings timezone set
 */
export async function handleTimezoneSet(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const options = settingsTimezoneSetOptions(context.interaction);
  const timezone = options.timezone();

  try {
    const { userClient } = clientsFor(context.interaction);
    const result = await userClient.setTimezone({ timezone });

    if (!result.ok) {
      logger.warn({ userId, timezone, status: result.status }, 'Failed to set timezone');
      await context.editReply({ content: `❌ Failed to set timezone: ${result.error}` });
      return;
    }

    const data = result.data;

    // Known zones render '<label> - <offset>'; anything else shows the gateway's
    // label, which SetTimezoneResponseSchema requires and the route fills itself.
    const displayName =
      getTimezoneInfo(timezone) !== undefined ? timezoneDisplayName(timezone) : data.label;

    const embed = createSuccessEmbed(
      '⏰ Timezone Updated',
      `Your timezone has been set to **${displayName}**\n\nCharacters you talk with can see this (it shows in shared channels).`
    )
      .addFields({
        name: 'Current Time',
        value: getCurrentTimeInTimezone(timezone),
        inline: false,
      })
      .setFooter({ text: 'This affects how dates and times are displayed to you' })
      .setTimestamp();

    await context.editReply({ embeds: [embed] });

    logger.info({ userId, timezone }, 'Timezone updated successfully');
  } catch (error) {
    logger.error({ err: error, userId, command: 'Timezone Set' }, 'Error');
    await context.editReply({ content: '❌ An error occurred. Please try again later.' });
  }
}
