/**
 * Memory Command
 * Manage long-term memories (LTM)
 *
 * Commands:
 * - /memory stats <personality> - View memory statistics
 * - /memory browse [personality] - Browse memories with pagination
 * - /memory search <query> [personality] [limit] - Semantic search of memories
 * - /memory delete <personality> [timeframe] - Batch delete memories (skips locked)
 * - /memory purge <personality> - Purge ALL memories for personality (typed confirmation)
 * - /memory fresh enable <personality> <duration> - Skip memories, recent-days recap, other channels (kept)
 * - /memory fresh disable <personality> - Use all three again
 * - /memory fresh status [personality] - Overview of active fresh sessions
 * - /memory incognito enable <personality> <duration> - Disable LTM writing (memories not saved)
 * - /memory incognito disable <personality> - Re-enable LTM writing
 * - /memory incognito status - Check incognito mode status
 * - /memory incognito forget <personality> <timeframe> - Retroactively delete recent memories
 */

import { SlashCommandBuilder, type AutocompleteInteraction } from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { FACT_QUERY_MAX_LENGTH } from '@tzurot/common-types/constants/memory';
import { SELECTOR_DESCRIPTION } from '@tzurot/common-types/constants/uxVocabulary';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { defineCommand } from '../../utils/defineCommand.js';
import type {
  DeferredCommandContext,
  SafeCommandContext,
} from '../../utils/commandContext/types.js';
import { createTypedSubcommandRouter } from '../../utils/subcommandRouter.js';
import { handleStats } from './stats.js';
import { handleBrowse, MEMORY_BROWSE_PREFIX } from './browse.js';
import { handleSearch, MEMORY_SEARCH_PREFIX } from './search.js';
import { handleFreshEnable, handleFreshDisable, handleFreshStatus } from './fresh.js';
import {
  handleIncognitoEnable,
  handleIncognitoDisable,
  handleIncognitoStatus,
  handleIncognitoForget,
} from './incognito.js';
import { handleBatchDelete } from './batchDelete.js';
import { handlePurge } from './purge.js';
import { handlePersonalityAutocomplete, handleFactTagAutocomplete } from './autocomplete.js';
import { MEMORY_DETAIL_PREFIX } from './detail.js';
import { handleFacts, FACT_BROWSE_PREFIX } from './factsBrowse.js';
import { FACT_DETAIL_PREFIX } from './factsDetail.js';
import { handleButton, handleModal, handleSelectMenu } from './interactionHandlers.js';

const logger = createLogger('memory-command');

/**
 * Fresh subcommand router (typed for DeferredCommandContext)
 */
const freshRouter = createTypedSubcommandRouter(
  {
    enable: handleFreshEnable,
    disable: handleFreshDisable,
    status: handleFreshStatus,
  },
  { logger, logPrefix: '[Memory/Fresh]' }
);

/**
 * Incognito subcommand router (typed for DeferredCommandContext)
 */
const incognitoRouter = createTypedSubcommandRouter(
  {
    enable: handleIncognitoEnable,
    disable: handleIncognitoDisable,
    status: handleIncognitoStatus,
    forget: handleIncognitoForget,
  },
  { logger, logPrefix: '[Memory/Incognito]' }
);

/**
 * Command execution router
 *
 * Note: The function signature uses SafeCommandContext for TypeScript compatibility,
 * but the runtime value is always DeferredCommandContext when deferralMode is 'ephemeral'.
 */
async function execute(ctx: SafeCommandContext): Promise<void> {
  // Cast to the specific context type we expect for this deferralMode
  const context = ctx as DeferredCommandContext;
  const subcommandGroup = context.getSubcommandGroup();
  const subcommand = context.getSubcommand();

  if (subcommandGroup === 'fresh') {
    await freshRouter(context);
  } else if (subcommandGroup === 'incognito') {
    await incognitoRouter(context);
  } else if (subcommand === 'stats') {
    await handleStats(context);
  } else if (subcommand === 'browse') {
    await handleBrowse(context);
  } else if (subcommand === 'facts') {
    await handleFacts(context);
  } else if (subcommand === 'search') {
    await handleSearch(context);
  } else if (subcommand === 'delete') {
    await handleBatchDelete(context);
  } else if (subcommand === 'purge') {
    await handlePurge(context);
  } else {
    logger.warn({ subcommandGroup, subcommand }, 'Unknown subcommand');
  }
}

/**
 * Autocomplete handler for personality options
 */
async function autocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const focusedOption = interaction.options.getFocused(true);

  if (focusedOption.name === 'character') {
    await handlePersonalityAutocomplete(interaction);
  } else if (focusedOption.name === 'tag') {
    await handleFactTagAutocomplete(interaction);
  } else {
    await interaction.respond([]);
  }
}

/**
 * Export command definition using defineCommand for type safety
 * Category is injected by CommandHandler based on folder structure
 *
 * deferralMode: 'ephemeral' means all subcommands receive DeferredCommandContext.
 */
/** §4.2 `timeframe` choice sets (G11: named constants, not inline; sets differ per domain). */
const DELETE_TIMEFRAME_CHOICES: { name: string; value: string }[] = [
  { name: 'Last 24 hours', value: '24h' },
  { name: 'Last 7 days', value: '7d' },
  { name: 'Last 30 days', value: '30d' },
  { name: 'Last year', value: '1y' },
  { name: 'All time', value: 'all' },
];

const MODE_TIMEFRAME_CHOICES: { name: string; value: string }[] = [
  { name: '30 minutes', value: '30m' },
  { name: '1 hour', value: '1h' },
  { name: '4 hours', value: '4h' },
  { name: 'Until manually disabled', value: 'forever' },
];

export default defineCommand({
  deferralMode: 'ephemeral',
  data: new SlashCommandBuilder()
    .setName('memory')
    .setDescription('Manage your long-term memories')
    .addSubcommand(subcommand =>
      subcommand
        .setName('stats')
        .setDescription('View memory statistics')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(SELECTOR_DESCRIPTION.character)
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('browse')
        .setDescription('Browse your memories with pagination')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — omit for all`)
            .setRequired(false)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('facts')
        .setDescription('Browse and correct the facts a character has learned about you')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(SELECTOR_DESCRIPTION.character)
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addStringOption(option =>
          option
            .setName('tag')
            .setDescription('Only facts carrying this entity tag (e.g. commitment:promise)')
            .setRequired(false)
            .setMaxLength(DISCORD_LIMITS.AUTOCOMPLETE_CHOICE_MAX_LENGTH)
            .setAutocomplete(true)
        )
        .addStringOption(option =>
          option
            .setName('query')
            .setDescription('Only facts whose text contains this')
            .setRequired(false)
            .setMaxLength(FACT_QUERY_MAX_LENGTH)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('search')
        .setDescription('Search your memories semantically')
        .addStringOption(option =>
          option
            .setName('query')
            .setDescription('What to search for (natural language)')
            .setRequired(true)
        )
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — omit for all`)
            .setRequired(false)
            .setAutocomplete(true)
        )
        .addIntegerOption(option =>
          option
            .setName('limit')
            .setDescription('Number of results (1-10, default 5)')
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(10)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('delete')
        .setDescription('Batch delete memories with filters (skips locked)')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(SELECTOR_DESCRIPTION.character)
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addStringOption(option =>
          option
            .setName('timeframe')
            .setDescription('Only delete memories from this time period (e.g., 7d, 30d, 1y)')
            .setRequired(false)
            .addChoices(...DELETE_TIMEFRAME_CHOICES)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('purge')
        .setDescription('Purge ALL memories for a character (requires typed confirmation)')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(SELECTOR_DESCRIPTION.character)
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommandGroup(group =>
      group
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
                .setDescription(
                  `${SELECTOR_DESCRIPTION.character} — or "all" to end a global session`
                )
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
        )
    )
    .addSubcommandGroup(group =>
      group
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
        )
    ),
  execute,
  autocomplete,
  handleButton,
  handleModal,
  handleSelectMenu,
  componentPrefixes: [
    MEMORY_BROWSE_PREFIX,
    MEMORY_SEARCH_PREFIX,
    MEMORY_DETAIL_PREFIX,
    FACT_BROWSE_PREFIX,
    FACT_DETAIL_PREFIX,
  ],
});
