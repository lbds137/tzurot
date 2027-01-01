/**
 * Random Command
 * Top-level `/random` — chat with a randomly picked character.
 *
 * Thin command surface over the shared character-turn engine
 * (services/character/characterTurn.ts), which also powers `/chat` and
 * `/chime-in`. Extracted from `/character random`: invoking a
 * character is the bot's primary action, so it lives at the top level.
 *
 * With a message it's a chat; with no message the random pick reads the
 * room (weigh-in mode). The "🎲 Picked X" notice replaces the deferred
 * reply so participants can see the pick was random rather than directed.
 *
 * `tag` narrows the pool to characters carrying a discovery tag before the
 * pick; the pool filters (`exclude-private`, `only-mine`, `owner`, `tag`)
 * compose as an AND.
 */

import { SlashCommandBuilder, type AutocompleteInteraction } from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  defineCommand,
  type DeferredCommandContext,
  type SafeCommandContext,
} from '../../utils/defineCommand.js';
import { handleRandom } from '../../services/character/characterTurn.js';
import {
  SUMMON_AS_CHOICES,
  SUMMON_AS_DESCRIPTION_RANDOM,
} from '../../services/character/summonAs.js';
import { handleTagAutocomplete } from '../../utils/autocomplete/index.js';
import { runGuardedAutocomplete } from '../../utils/autocomplete/guardedAutocomplete.js';

const logger = createLogger('random-command');

async function execute(ctx: SafeCommandContext): Promise<void> {
  await handleRandom(ctx as DeferredCommandContext);
}

/** Autocomplete for the `tag` option — the accessible pool's tag vocabulary. */
async function autocomplete(interaction: AutocompleteInteraction): Promise<void> {
  await runGuardedAutocomplete(interaction, logger, async () => {
    const handled = await handleTagAutocomplete(interaction, { optionName: 'tag' });
    if (!handled) {
      await interaction.respond([]);
    }
  });
}

export default defineCommand({
  deferralMode: 'ephemeral',
  data: new SlashCommandBuilder()
    .setName('random')
    .setDescription('Chat with a random character — or, with no message, have them read the room')
    .addStringOption(option =>
      option
        .setName('message')
        .setDescription(
          'Message to send (leave empty to have the random pick react to recent chat)'
        )
        .setRequired(false)
        .setMaxLength(DISCORD_LIMITS.CHAT_MESSAGE_INPUT_MAX_LENGTH)
    )
    // Literal on purpose: the command-options codegen reads only literal names. index.test pins it to SUMMON_AS_OPTION_NAME.
    .addStringOption(option =>
      option
        .setName('as')
        .setDescription(SUMMON_AS_DESCRIPTION_RANDOM)
        .setRequired(false)
        .addChoices(...SUMMON_AS_CHOICES)
    )
    .addBooleanOption(option =>
      option
        .setName('exclude-private')
        .setDescription('Only consider public characters (skip your private ones)')
        .setRequired(false)
    )
    .addBooleanOption(option =>
      option
        .setName('only-mine')
        .setDescription('Only consider characters you own (composable with exclude-private)')
        .setRequired(false)
    )
    .addUserOption(option =>
      option
        .setName('owner')
        .setDescription(
          'Only consider characters owned by this user (composable with the other filters)'
        )
        .setRequired(false)
    )
    .addStringOption(option =>
      option
        .setName('tag')
        .setDescription('Only consider characters carrying this tag')
        .setRequired(false)
        .setAutocomplete(true)
    ),
  execute,
  autocomplete,
});
