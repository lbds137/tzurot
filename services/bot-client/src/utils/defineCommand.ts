/**
 * defineCommand - Type-safe command definition helper
 *
 * This helper enforces the command contract at compile-time. If you typo
 * a handler name (e.g., handleModalSubmit instead of handleModal), TypeScript
 * will catch it immediately.
 *
 * Background: We had a bug where a command exported `handleModalSubmit` but
 * CommandHandler looked for `handleModal`. The typo was silently ignored,
 * causing cryptic runtime errors. This pattern prevents that class of bug.
 *
 * Usage:
 * ```typescript
 * export default defineCommand({
 *   data: new SlashCommandBuilder().setName('ping').setDescription('Pong'),
 *   deferralMode: 'ephemeral', // Determines context type
 *   execute: async (context) => {
 *     // context.deferReply() would be a TypeScript ERROR here
 *     await context.editReply('Pong!');
 *   },
 * });
 * ```
 */

import {
  ApplicationIntegrationType,
  InteractionContextType,
  type ContextMenuCommandBuilder,
  type MessageContextMenuCommandInteraction,
  type ModalSubmitInteraction,
  type AutocompleteInteraction,
  type StringSelectMenuInteraction,
  type ButtonInteraction,
  type SlashCommandBuilder,
  type SlashCommandSubcommandsOnlyBuilder,
  type SlashCommandOptionsOnlyBuilder,
} from 'discord.js';
import type { DeferralMode, SafeCommandContext } from './commandContext/index.js';

// Re-export context types for convenience
export type { DeferralMode, SafeCommandContext } from './commandContext/index.js';
export type { DeferredCommandContext } from './commandContext/index.js';

/**
 * Command definition that can be passed to defineCommand.
 *
 * This is the "contract" between command modules and CommandHandler.
 * All properties are explicitly defined - no extra properties allowed.
 */
export interface CommandDefinition {
  /** Slash command builder with name, description, and options */
  data:
    | SlashCommandBuilder
    | SlashCommandSubcommandsOnlyBuilder
    | SlashCommandOptionsOnlyBuilder
    | Omit<SlashCommandBuilder, 'addSubcommand' | 'addSubcommandGroup'>;

  /**
   * How this command's interaction should be deferred.
   *
   * - 'ephemeral': Deferred with ephemeral: true (default - only user sees "thinking")
   * - 'public': Deferred with ephemeral: false (everyone sees "thinking")
   * - 'modal': Not deferred - command shows a modal first
   * - 'none': Not deferred - command handles response timing itself
   *
   * Optional: when unset, the dispatcher defaults to 'ephemeral'. The mode
   * determines which SafeCommandContext variant execute() receives, which is
   * what makes InteractionAlreadyReplied errors a compile-time failure.
   *
   * For commands with mixed subcommand modes, use `subcommandDeferralModes`
   * to override specific subcommands.
   */
  deferralMode?: DeferralMode;

  /**
   * Per-subcommand deferral mode overrides.
   *
   * Use this for commands where different subcommands need different deferral
   * behavior. The key is either the subcommand name (e.g., 'set') or the full
   * path for subcommand groups (e.g., 'profile create').
   *
   * @example
   * ```typescript
   * defineCommand({
   *   deferralMode: 'ephemeral', // Default for most subcommands
   *   subcommandDeferralModes: {
   *     'set': 'modal', // /settings apikey set shows a modal
   *   },
   *   execute: async (context) => {
   *     // Context type varies based on which subcommand was invoked
   *     // Framework handles this automatically
   *   },
   * });
   * ```
   */
  subcommandDeferralModes?: Record<string, DeferralMode>;

  /**
   * Main command execution handler.
   * Called when the slash command is invoked.
   *
   * Always receives a typed SafeCommandContext — the dispatcher creates the
   * variant matching the effective deferral mode before calling this.
   */
  execute: (context: SafeCommandContext) => Promise<void>;

  /**
   * Autocomplete handler for commands with autocomplete options.
   * Called when user is typing in an autocomplete field.
   */
  autocomplete?: (interaction: AutocompleteInteraction) => Promise<void>;

  /**
   * Button interaction handler.
   * Called when a button with matching customId prefix is clicked.
   */
  handleButton?: (interaction: ButtonInteraction) => Promise<void>;

  /**
   * Modal submission handler.
   * Called when a modal with matching customId prefix is submitted.
   */
  handleModal?: (interaction: ModalSubmitInteraction) => Promise<void>;

  /**
   * Select menu interaction handler.
   * Called when a select menu with matching customId prefix is used.
   */
  handleSelectMenu?: (interaction: StringSelectMenuInteraction) => Promise<void>;

  /**
   * Additional customId prefixes this command handles.
   * The command name is automatically registered as a prefix.
   * Use this for sub-features with different prefixes.
   */
  componentPrefixes?: string[];

  /**
   * Opt-in to Discord user-installable deployment (global scope only):
   * enables both GuildInstall + UserInstall integration types and Guild +
   * BotDM + PrivateChannel interaction contexts.
   */
  userInstallable?: boolean;
}

/**
 * All valid keys that can be exported by a command module.
 * Used by CommandHandler for runtime validation.
 */
export const VALID_COMMAND_KEYS: readonly (keyof CommandDefinition)[] = [
  'data',
  'deferralMode',
  'subcommandDeferralModes',
  'execute',
  'autocomplete',
  'handleButton',
  'handleModal',
  'handleSelectMenu',
  'componentPrefixes',
  'userInstallable',
] as const;

interface InstallableCommandBuilder {
  setIntegrationTypes: (...types: ApplicationIntegrationType[]) => unknown;
  setContexts: (...contexts: InteractionContextType[]) => unknown;
}

function isInstallableCommandBuilder(data: unknown): data is InstallableCommandBuilder {
  if (typeof data !== 'object' || data === null) {
    return false;
  }
  const record = data as Record<string, unknown>;
  return (
    typeof record.setIntegrationTypes === 'function' && typeof record.setContexts === 'function'
  );
}

/**
 * Configure a Discord command builder for both guild-installed and
 * user-installed deployment across Guild, BotDM, and PrivateChannel contexts.
 */
export function applyUserInstallable<T>(data: T): T {
  if (isInstallableCommandBuilder(data)) {
    data.setIntegrationTypes(
      ApplicationIntegrationType.GuildInstall,
      ApplicationIntegrationType.UserInstall
    );
    data.setContexts(
      InteractionContextType.Guild,
      InteractionContextType.BotDM,
      InteractionContextType.PrivateChannel
    );
  }
  return data;
}

function finalizeCommandDefinition<T extends { data: unknown; userInstallable?: boolean }>(
  definition: T
): T {
  if (definition.userInstallable === true) {
    applyUserInstallable(definition.data);
  }
  return definition;
}

/**
 * Define a command with type-safe properties.
 *
 * This is an identity function that enforces the CommandDefinition type.
 * If you pass an object with unknown properties (like a typo'd handler name),
 * TypeScript will produce a compile-time error.
 *
 * @param definition - The command definition object
 * @returns The same object, typed as CommandDefinition
 */
export function defineCommand<T extends CommandDefinition>(definition: T): T {
  return finalizeCommandDefinition(definition);
}

/**
 * Message context-menu command definition (right-click → Apps → <name>).
 *
 * Deliberately minimal next to CommandDefinition: context-menu commands have
 * no options, subcommands, autocomplete, or component surfaces of their own —
 * they receive a target message and respond. By default the dispatcher defers
 * the interaction EPHEMERAL before calling `execute`, unless `deferralMode`
 * opts into `'public'`, `'modal'`, or `'none'`.
 */
export interface ContextMenuCommandDefinition {
  /** Context-menu builder (name + type; Discord allows no description). */
  data: ContextMenuCommandBuilder;
  /**
   * Runs with the interaction deferred per `deferralMode` (ephemeral by
   * default), or un-deferred when `deferralMode` is `'modal'` or `'none'`.
   */
  execute: (interaction: MessageContextMenuCommandInteraction) => Promise<void>;
  /**
   * Controls how the dispatcher acknowledges the interaction before `execute`:
   * - `'ephemeral'` (default): deferred with `MessageFlags.Ephemeral`
   * - `'public'`: deferred publicly
   * - `'modal'`: not deferred; requires `modalPrefix` and `handleModal`
   * - `'none'`: not deferred; `execute` owns the first ack directly
   */
  deferralMode?: 'ephemeral' | 'public' | 'modal' | 'none';
  /** Handles submits of modals whose customId starts with `modalPrefix`. */
  handleModal?: (interaction: ModalSubmitInteraction) => Promise<void>;
  /** customId prefix (first `::` segment) claimed for this command's modal submits. */
  modalPrefix?: string;
  /**
   * Opt-in to Discord user-installable deployment (global scope only):
   * enables both GuildInstall + UserInstall integration types and Guild +
   * BotDM + PrivateChannel interaction contexts.
   */
  userInstallable?: boolean;
}

/**
 * All valid keys a context-menu command module may export — the runtime
 * mirror of {@link ContextMenuCommandDefinition}, kept symmetric with
 * {@link VALID_COMMAND_KEYS}.
 */
export const VALID_CONTEXT_MENU_COMMAND_KEYS: readonly (keyof ContextMenuCommandDefinition)[] = [
  'data',
  'execute',
  'deferralMode',
  'handleModal',
  'modalPrefix',
  'userInstallable',
] as const;

/**
 * Identity helper mirroring {@link defineCommand}: excess or typo'd
 * properties fail to compile instead of being silently ignored at load time.
 */
export function defineContextMenuCommand<T extends ContextMenuCommandDefinition>(definition: T): T {
  return finalizeCommandDefinition(definition);
}
