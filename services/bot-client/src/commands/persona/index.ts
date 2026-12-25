/**
 * Persona Command Group
 *
 * Manage your AI personas - customizable identities for interacting with AI.
 *
 * Commands:
 * - /persona view - View your current persona
 * - /persona edit [persona] - Edit a persona via dashboard
 * - /persona create - Create a new persona
 * - /persona browse - Browse all your personas
 * - /persona default <persona> - Set a persona as your default
 * - /persona override set <personality> <persona> - Override persona for personality
 * - /persona override clear <personality> - Clear persona override
 *
 * ARCHITECTURE NOTE:
 * Command name 'persona' matches dashboard entityType 'persona'.
 * This means customIds like 'persona::menu::...' route correctly without
 * needing componentPrefixes (unlike the old /me command which needed 'profile').
 */

import {
  SlashCommandBuilder,
  type ModalSubmitInteraction,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { SELECTOR_DESCRIPTION } from '@tzurot/common-types/constants/uxVocabulary';
import { personaEditOptions } from '@tzurot/common-types/generated/commandOptions';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { defineCommand } from '../../utils/defineCommand.js';
import type {
  SafeCommandContext,
  DeferredCommandContext,
} from '../../utils/commandContext/types.js';
import { createMixedModeSubcommandRouter } from '../../utils/mixedModeSubcommandRouter.js';
import {
  AUTOCOMPLETE_UNAVAILABLE_MESSAGE,
  isAutocompleteErrorSentinel,
} from '../../utils/apiCheck.js';
import { DestructiveCustomIds, PersonaCustomIds } from '../../utils/customIds.js';

// Persona handlers
import { handleViewPersona, handleExpandContent } from './view.js';
import { handleCreatePersona, handleCreateModalSubmit, buildPersonaCreateModal } from './create.js';
import { handleSetDefaultPersona } from './default.js';
import {
  handleOverrideSet,
  handleOverrideCreateModalSubmit,
  buildOverrideCreateModal,
} from './override/set.js';
import { handleModalRetry, isModalRetryInteraction } from '../../utils/modal/retry.js';
import { handleOverrideClear } from './override/clear.js';
import { handlePersonalityAutocomplete, handlePersonaAutocomplete } from './autocomplete.js';

// Persona-specific handlers
import { handleEditPersona } from './edit.js';
import {
  handleBrowse,
  handleBrowsePagination,
  handleBrowseSelect,
  isPersonaBrowseInteraction,
  isPersonaBrowseSelectInteraction,
} from './browse.js';
import {
  handleButton as handleDashboardButton,
  handleSelectMenu as handleDashboardSelectMenu,
  handleModalSubmit as handleDashboardModalSubmit,
  isPersonaDashboardInteraction,
} from './dashboard.js';
import {
  PERSONA_DELETE_OPERATION,
  handlePersonaDeleteButton,
  handlePersonaDeleteModal,
} from './deleteFlow.js';

const logger = createLogger('persona-command');

/**
 * Main subcommand router (mixed mode)
 * - create, override set show modals
 * - view, browse, override clear are deferred
 * Note: edit and default are handled separately due to parameter passing
 */
const mainRouter = createMixedModeSubcommandRouter(
  {
    deferred: {
      view: handleViewPersona,
      browse: handleBrowse,
    },
    modal: {
      create: handleCreatePersona,
    },
  },
  { logger, logPrefix: '[Persona]' }
);

/**
 * Override subcommand group router (mixed mode)
 */
const overrideRouter = createMixedModeSubcommandRouter(
  {
    deferred: {
      clear: handleOverrideClear,
    },
    modal: {
      set: handleOverrideSet,
    },
  },
  { logger, logPrefix: '[Persona/Override]' }
);

/**
 * Command execution router
 */
async function execute(context: SafeCommandContext): Promise<void> {
  const group = context.getSubcommandGroup();
  const subcommand = context.getSubcommand();

  if (group === 'override') {
    // Override subcommand group
    await overrideRouter(context);
  } else if (subcommand === 'edit') {
    // Edit opens the persona dashboard (deferred command)
    const personaId = personaEditOptions(context.interaction).persona();
    if (personaId !== null && isAutocompleteErrorSentinel(personaId)) {
      await (context as DeferredCommandContext).editReply({
        content: AUTOCOMPLETE_UNAVAILABLE_MESSAGE,
      });
      return;
    }
    await handleEditPersona(context as DeferredCommandContext, personaId);
  } else if (subcommand === 'default') {
    // Default needs the persona ID (deferred command)
    await handleSetDefaultPersona(context as DeferredCommandContext);
  } else {
    // view, create, browse use main router
    await mainRouter(context);
  }
}

/**
 * Handle modal submissions for persona command
 */
async function handleModal(interaction: ModalSubmitInteraction): Promise<void> {
  const customId = interaction.customId;

  // Check for Tier-B destructive confirmation modal submissions
  if (DestructiveCustomIds.isDestructive(customId)) {
    const destructive = DestructiveCustomIds.parse(customId);
    if (destructive?.operation === PERSONA_DELETE_OPERATION) {
      await handlePersonaDeleteModal(interaction);
      return;
    }
  }

  // Check for persona dashboard modal submissions first
  if (isPersonaDashboardInteraction(customId)) {
    await handleDashboardModalSubmit(interaction);
    return;
  }

  // Parse using persona customId utilities
  const parsed = PersonaCustomIds.parse(customId);
  if (parsed === null) {
    logger.warn({ customId }, 'Unknown modal customId');
    return;
  }

  if (parsed.action === 'create') {
    // Create new persona modal
    await handleCreateModalSubmit(interaction);
  } else if (parsed.action === 'override-create') {
    // Create persona for override - personalityId from customId
    await handleOverrideCreateModalSubmit(interaction, parsed.personalityId);
  } else {
    logger.warn({ customId, parsed }, 'Unknown modal action');
  }
}

/**
 * Autocomplete handler for personality and persona options
 */
async function autocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const focusedOption = interaction.options.getFocused(true);
  const subcommandGroup = interaction.options.getSubcommandGroup();
  const subcommand = interaction.options.getSubcommand();

  if (focusedOption.name === 'character') {
    // Personality autocomplete (for override commands)
    await handlePersonalityAutocomplete(interaction);
  } else if (focusedOption.name === 'persona') {
    // Persona autocomplete
    // Include "Create new" option only for override set (not for other persona commands)
    const includeCreateNew = subcommandGroup === 'override' && subcommand === 'set';
    await handlePersonaAutocomplete(interaction, includeCreateNew);
  } else {
    await interaction.respond([]);
  }
}

/**
 * Handle button interactions for the persona command
 */
async function handleButton(interaction: ButtonInteraction): Promise<void> {
  const customId = interaction.customId;

  // Check for Tier-B destructive confirmation buttons (Cancel / Delete Forever)
  if (DestructiveCustomIds.isDestructive(customId)) {
    const destructive = DestructiveCustomIds.parse(customId);
    if (destructive?.operation === PERSONA_DELETE_OPERATION) {
      await handlePersonaDeleteButton(interaction);
      return;
    }
  }

  // Try-again for a failed create-modal submission (prefilled reopen).
  // Two stash kinds share the 'persona' prefix: the plain create and the
  // create-for-override (whose customId needs the personality UUID from meta).
  if (isModalRetryInteraction(customId, 'persona')) {
    await handleModalRetry(
      interaction,
      (kind, values, meta) => {
        if (kind === 'create') {
          return buildPersonaCreateModal(values);
        }
        if (kind === 'override-create' && meta?.personalityId !== undefined) {
          return buildOverrideCreateModal(meta.personalityId, null, values);
        }
        return null;
      },
      '/persona create'
    );
    return;
  }

  // Check for browse pagination buttons
  if (isPersonaBrowseInteraction(customId)) {
    await handleBrowsePagination(interaction);
    return;
  }

  // Check for persona dashboard button interactions
  if (isPersonaDashboardInteraction(customId)) {
    await handleDashboardButton(interaction);
    return;
  }

  const parsed = PersonaCustomIds.parse(customId);
  if (parsed === null) {
    logger.warn({ customId }, 'Unknown button customId');
    return;
  }

  if (parsed.action === 'expand') {
    await handleExpandContent(interaction, parsed.entityId, parsed.field);
  } else {
    logger.warn({ customId, parsed }, 'Unknown button action');
  }
}

/**
 * Handle select menu interactions for the persona command
 */
async function handleSelectMenu(interaction: StringSelectMenuInteraction): Promise<void> {
  const customId = interaction.customId;

  // Check for browse select menu
  if (isPersonaBrowseSelectInteraction(customId)) {
    await handleBrowseSelect(interaction);
    return;
  }

  // Check for persona dashboard select menu interactions
  if (isPersonaDashboardInteraction(customId)) {
    await handleDashboardSelectMenu(interaction);
    return;
  }

  logger.warn({ customId }, 'Unknown select menu customId');
}

/**
 * Export command definition using defineCommand for type safety
 *
 * IMPORTANT: No componentPrefixes needed because command name 'persona'
 * matches dashboard entityType 'persona'. CustomIds like 'persona::menu::...'
 * route correctly via the command name prefix.
 */
export default defineCommand({
  deferralMode: 'ephemeral', // Default for most subcommands
  subcommandDeferralModes: {
    create: 'modal',
    'override set': 'modal',
  },
  // NO componentPrefixes needed - command name = entityType = 'persona'
  data: new SlashCommandBuilder()
    .setName('persona')
    .setDescription('Manage your personas — how characters see you')
    .addSubcommand(subcommand =>
      subcommand.setName('view').setDescription('View your current persona')
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('edit')
        .setDescription('Edit a persona (default: your default persona)')
        .addStringOption(option =>
          option
            .setName('persona')
            .setDescription(
              `${SELECTOR_DESCRIPTION.persona} to edit (optional, defaults to your default)`
            )
            .setRequired(false)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(subcommand =>
      subcommand.setName('create').setDescription('Create a new persona')
    )
    .addSubcommand(subcommand =>
      subcommand.setName('browse').setDescription('Browse all your personas')
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('default')
        .setDescription('Set a persona as your default')
        .addStringOption(option =>
          option
            .setName('persona')
            .setDescription(SELECTOR_DESCRIPTION.persona)
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('override')
        .setDescription('Set different personas for specific characters')
        .addSubcommand(subcommand =>
          subcommand
            .setName('set')
            .setDescription('Set a different persona for a specific character')
            .addStringOption(option =>
              option
                .setName('character')
                .setDescription(SELECTOR_DESCRIPTION.character)
                .setRequired(true)
                .setAutocomplete(true)
            )
            .addStringOption(option =>
              option
                .setName('persona')
                .setDescription(`${SELECTOR_DESCRIPTION.persona} — or a new name to create one`)
                .setRequired(true)
                .setAutocomplete(true)
            )
        )
        .addSubcommand(subcommand =>
          subcommand
            .setName('clear')
            .setDescription('Clear persona override for a specific character')
            .addStringOption(option =>
              option
                .setName('character')
                .setDescription(SELECTOR_DESCRIPTION.character)
                .setRequired(true)
                .setAutocomplete(true)
            )
        )
    ),
  execute,
  autocomplete,
  handleModal,
  handleButton,
  handleSelectMenu,
});
