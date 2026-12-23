/**
 * Settings Dashboard Builder
 *
 * Builds embeds and components for the settings dashboard.
 * Supports both overview (all settings) and drill-down (single setting) views.
 */

import {
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  escapeMarkdown,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import { Duration } from '@tzurot/common-types/utils/Duration';
import { truncateForDescription } from '../../browse/truncation.js';
import { describeWhoDecided, safeBotName } from './settingSourceText.js';
import {
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
  type SettingValue,
  type SettingDefinition,
  SettingType,
  buildSettingsCustomId,
  clampPage,
  getPageSettings,
  isPlainSetting,
} from './types.js';
import {
  buildTriStateButtons,
  buildEnumButtons,
  buildEditButtons,
  buildBackButton,
  buildBooleanButtons,
  buildHomeRow,
  buildResetPageRow,
} from './settingsButtonBuilders.js';

/**
 * Format a slug-list value for display. `(none)` for an empty list is the
 * meaningful-empty-value case (distinguished from the em-dash rendered for a
 * session with no entry at all for this setting). Falls back to
 * `String(value)` for a non-array (a stale session could hold anything)
 * rather than crashing mid-render.
 *
 * No backticks/code formatting around the joined slugs: `display` is also
 * reused as a select-menu option description (`.setDescription`), which is
 * not the markdown surface the overview embed field is — formatting
 * characters there risk showing up literally rather than rendering. (Not
 * verified against a live Discord client.)
 */
function formatListValue(value: unknown): string {
  if (!Array.isArray(value)) {
    return String(value);
  }
  return value.length === 0 ? '(none)' : value.join(', ');
}

/**
 * Format a setting value for display.
 *
 * In 'plain' mode (non-cascading bags — override/inherit semantics would be
 * false) `status` is the value's `decidedText`, else null. A missing value
 * renders the definition's `missingDisplay`, else a placeholder (a session
 * written by pre-deploy code can lack keys added since; render it for the
 * 15-min TTL window instead of crashing mid-render), with no status.
 */
function formatSettingValue(
  config: SettingsDashboardConfig,
  setting: SettingDefinition,
  value: SettingValue<unknown> | undefined,
  botName: string | undefined
): { display: string; status: string | null } {
  if (value === undefined) {
    return { display: setting.missingDisplay ?? '—', status: null };
  }
  const { hasLocalOverride, effectiveValue, source } = value;

  let display: string;
  let status: string | null;

  switch (setting.type) {
    case SettingType.TRI_STATE:
    case SettingType.BOOLEAN: {
      const boolValue = effectiveValue as boolean;
      display = boolValue ? '✅ Enabled' : '❌ Disabled';
      break;
    }
    case SettingType.NUMERIC: {
      const numericValue = effectiveValue as number | null;
      display = numericValue === null ? (setting.nullDisplay ?? 'Not set') : String(numericValue);
      break;
    }
    case SettingType.DURATION: {
      const durationValue = effectiveValue as number | null;
      if (durationValue === null) {
        display = 'Off (no limit)';
      } else {
        display = Duration.fromSeconds(durationValue).toHuman();
      }
      break;
    }
    case SettingType.ENUM: {
      const choice = setting.choices?.find(c => c.value === effectiveValue);
      display = choice !== undefined ? `${choice.emoji} ${choice.label}` : String(effectiveValue);
      break;
    }
    case SettingType.LIST: {
      display = formatListValue(effectiveValue);
      break;
    }
    default:
      display = String(effectiveValue);
  }

  if (isPlainSetting(config, setting)) {
    status = value.decidedText ?? null;
  } else {
    status = describeWhoDecided({ level: config.level, source, hasLocalOverride, botName });
  }

  return { display, status };
}

/**
 * Resolve the topic-page chrome (title + footer) for the overview embed. Flat
 * configs get the bare base title. A topic page's title leads with its emoji
 * and label, then the base title; the footer is the same on every view.
 */
function resolvePageChrome(
  config: SettingsDashboardConfig,
  page: number,
  botName: string | undefined
): { title: string; footerText: string } {
  const footerText = 'Use the menu below to edit settings';
  const currentPage = config.pages?.[page];
  if (currentPage === undefined) {
    return { title: resolveBaseTitle(config, botName), footerText };
  }
  const heading =
    currentPage.emoji !== undefined
      ? `${currentPage.emoji} ${currentPage.label}`
      : currentPage.label;
  return {
    title: `${heading} · ${resolveBaseTitle(config, botName)}`,
    footerText,
  };
}

/**
 * Base title shared by the overview and the home page. A topic page's title ends
 * with it: `<emoji> <label> · <base>`. The global dashboard names the bot it belongs to when the
 * session knows the bot's name; otherwise it keeps the config's title prefix.
 */
export function resolveBaseTitle(
  config: SettingsDashboardConfig,
  botName: string | undefined
): string {
  if (config.level === 'global' && botName !== undefined && botName.length > 0) {
    return `${safeBotName(botName, config.titlePrefix)} settings`;
  }
  return `${config.titlePrefix} Settings`;
}

/**
 * Compose the description lines every dashboard view renders above its own
 * content: the escaped entity name, the base description (custom or the
 * default naming the entity), and the required `scopeNote` statement. Shared
 * by the overview (which appends its "select a setting" instruction after
 * this) and the index (which appends its page list and hint instead).
 *
 * The scope rule: a view states its scope with `scopeNote`, except a page that
 * carries its own `note`, which states its own scope. There (`ownScope`) the
 * note replaces `scopeNote` and the config-level `descriptionNote`.
 */
export function buildDescriptionPreamble(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  ownScope = false
): { safeName: string; text: string } {
  // Entity names are user-chosen free text (a character name has no markdown
  // restriction in its schema) and reach this render site raw — escape once here so masked-link
  // markdown can't turn a name into a clickable link inside the bot's own
  // dashboard. Same escape form as the reset-confirmation embed.
  const safeName = escapeMarkdown(session.entityName, { maskedLink: true });
  const baseDescription =
    config.overviewDescription ?? `Configure the settings for **${safeName}**.`;
  const text = ownScope ? baseDescription : `${baseDescription}\n${config.scopeNote(safeName)}`;
  return { safeName, text };
}

/**
 * The note appended to the overview and index descriptions: the session's
 * open-time note and the config's static one, COMBINED when both exist (a
 * session note is per-invocation context, a config note is standing guidance
 * — neither should mask the other). The routers re-render with the base
 * config, so a per-invocation note has to ride the session to survive past
 * the opening render. On a page that states its own scope (`ownScope`), only
 * the session note remains.
 */
export function resolveDescriptionNote(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  ownScope = false
): string | undefined {
  const configNote = ownScope ? undefined : config.descriptionNote;
  const notes = [session.descriptionNote, configNote].filter(
    (n): n is string => n !== undefined && n.length > 0
  );
  if (notes.length === 0) {
    return undefined;
  }
  return notes.join('\n\n');
}

/**
 * Build the overview embed showing all settings
 */
export function buildOverviewEmbed(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): EmbedBuilder {
  const page = clampPage(config, session.page);
  const { title, footerText } = resolvePageChrome(config, page, session.botName);
  const pageNote = config.pages?.[page]?.note;
  const ownScope = pageNote !== undefined;

  const { text: preamble } = buildDescriptionPreamble(config, session, ownScope);
  let description = `${preamble}\nSelect a setting below to modify it.`;
  const note = resolveDescriptionNote(config, session, ownScope);
  if (note !== undefined && note.length > 0) {
    description += `\n\n${note}`;
  }
  if (pageNote !== undefined) {
    description += `\n\n${pageNote}`;
  }

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(config.color)
    .setTimestamp();

  // Add each visible setting as a field (current page only for paged configs)
  for (const setting of getPageSettings(config, page)) {
    const value = session.data[setting.id];
    const { display, status } = formatSettingValue(config, setting, value, session.botName);

    embed.addFields({
      name: `${setting.emoji} ${setting.label}`,
      value: status === null ? `**${display}**` : `**${display}**\n${status}`,
      inline: true,
    });
  }

  // Add footer with hint (+ page indicator on paged configs)
  embed.setFooter({ text: footerText });

  return embed;
}

/**
 * Format a value for the drill-down's "If you use the default" field, per setting type.
 * The caller passes the PARENT value — what this tier's field would resolve
 * to with this tier's own override removed — not the effective value; the two
 * differ whenever this tier's override is the one currently winning.
 */
function formatInheritedDisplay(setting: SettingDefinition, parentValue: unknown): string {
  switch (setting.type) {
    case SettingType.TRI_STATE:
      return (parentValue as boolean) ? '✅ Enabled' : '❌ Disabled';
    case SettingType.DURATION: {
      const durationValue = parentValue as number | null;
      return durationValue === null ? 'Off' : Duration.fromSeconds(durationValue).toHuman();
    }
    case SettingType.ENUM: {
      const choice = setting.choices?.find(c => c.value === parentValue);
      return choice !== undefined ? `${choice.emoji} ${choice.label}` : String(parentValue);
    }
    case SettingType.LIST:
      // Unreachable for the current plain-mode list setting (LIST settings
      // are plainDisplay: true, so buildSettingEmbed never renders the
      // "If you use the default" field for them) — present so a future cascading list setting renders
      // correctly instead of falling through to String([...]).
      return formatListValue(parentValue);
    case SettingType.NUMERIC: {
      const numericParentValue = parentValue as number | null;
      return numericParentValue === null
        ? (setting.nullDisplay ?? 'Not set')
        : String(numericParentValue);
    }
    default:
      return String(parentValue);
  }
}

/**
 * One `<emoji> **<label>**: <description>` line per enum choice that carries a
 * description, joined for the drill-down field. Null when no choice has one.
 */
function buildChoiceLines(setting: SettingDefinition): string | null {
  const lines = (setting.choices ?? [])
    .filter(choice => choice.description !== undefined)
    .map(choice => `${choice.emoji} **${choice.label}**: ${choice.description}`);
  return lines.length === 0 ? null : lines.join('\n');
}

/**
 * Build the drill-down embed for a specific setting
 */
export function buildSettingEmbed(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  setting: SettingDefinition
): EmbedBuilder {
  const value = session.data[setting.id];
  const { display, status } = formatSettingValue(config, setting, value, session.botName);

  const embed = new EmbedBuilder()
    .setTitle(`${setting.emoji} ${setting.label}`)
    .setDescription(setting.description)
    .setColor(config.color)
    .setTimestamp();

  // Current value
  embed.addFields({
    name: 'Current Value',
    value: `**${display}**`,
    inline: true,
  });

  // Status (override or inherited) — omitted entirely in plain mode, where
  // cascade semantics don't apply (and for missing stale-session values)
  if (status !== null) {
    embed.addFields({
      name: 'Who decided',
      value: status,
      inline: true,
    });
  }

  // Show inherited value if this level has an override (cascade mode only —
  // the plain adapter's hasLocalOverride shape would render a nonsense
  // "If you use the default: <same value>" for a non-cascading bag)
  if (
    !isPlainSetting(config, setting) &&
    value !== undefined &&
    value.hasLocalOverride &&
    value.source !== 'hardcoded'
  ) {
    embed.addFields({
      name: 'If you use the default',
      value: formatInheritedDisplay(setting, value.parentValue),
      inline: true,
    });
  }

  // One line per choice that has a description, so the reader learns what each
  // option does before picking it
  const choiceLines = buildChoiceLines(setting);
  if (choiceLines !== null) {
    embed.addFields({
      name: 'What each choice does',
      value: choiceLines,
      inline: false,
    });
  }

  // Add help text if available
  if (setting.helpText !== undefined && setting.helpText.length > 0) {
    embed.addFields({
      name: 'Help',
      value: setting.helpText,
      inline: false,
    });
  }

  embed.setFooter({
    text: `Editing: ${session.entityName}`,
  });

  return embed;
}

/** Discord's hard cap on select-menu options (settings select and index jump select) */
export const DISCORD_SELECT_OPTIONS_LIMIT = 25;

/**
 * Build the settings select menu for overview — scoped to the current page on
 * paged configs (§3.3: "the section select scopes to the current page").
 */
export function buildSettingsSelectMenu(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(buildSettingsCustomId(config.entityType, 'select', session.entityId))
    .setPlaceholder('Select a setting to edit...');

  const visibleSettings = getPageSettings(config, clampPage(config, session.page));
  if (visibleSettings.length > DISCORD_SELECT_OPTIONS_LIMIT) {
    // Programmer error: a page (or flat config) grew past Discord's cap — the
    // fix is page composition, not silent truncation (mirrors the browse guard).
    throw new Error(
      `Settings select for "${config.entityType}" has ${visibleSettings.length} options — ` +
        `exceeds Discord's ${DISCORD_SELECT_OPTIONS_LIMIT}-option limit; split into pages`
    );
  }

  for (const setting of visibleSettings) {
    const value = session.data[setting.id];
    const { display } = formatSettingValue(config, setting, value, session.botName);

    const option = new StringSelectMenuOptionBuilder()
      .setLabel(setting.label)
      .setValue(setting.id)
      // Discord caps a select-option description at 100 chars — an unbounded
      // display (a max-length TEXT model id, or several max-length LIST
      // slugs) can overflow it and throw at build time, bricking the whole
      // overview render. Truncate the full "Current: …" string for every
      // setting type, not just LIST.
      .setDescription(truncateForDescription(`Current: ${display}`))
      .setEmoji(setting.emoji);

    menu.addOptions(option);
  }

  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(menu);
}

/**
 * Build complete dashboard message for overview view
 */
export function buildOverviewMessage(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] } {
  const embed = buildOverviewEmbed(config, session);
  const selectMenu = buildSettingsSelectMenu(config, session);

  // No Close row (D18 complete): ephemeral dashboards need no explicit
  // Close — native dismiss suffices and the Redis session TTL handles
  // teardown. The 'close' action stays routable for pre-removal messages.
  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [selectMenu];
  if (config.pages !== undefined && config.pages.length > 0) {
    components.push(buildHomeRow(config, session));
  }
  // Reset page, below the home row (null on a flat config and on a page
  // with a setting that has no default). Rows: select + home + reset = 3.
  const resetRow = buildResetPageRow(config, session);
  if (resetRow !== null) {
    components.push(resetRow);
  }

  return {
    embeds: [embed],
    components,
  };
}

/**
 * Build complete dashboard message for setting view
 */
export function buildSettingMessage(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  setting: SettingDefinition
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] } {
  const embed = buildSettingEmbed(config, session, setting);
  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];

  // Add appropriate controls based on setting type. BOOLEAN gets an explicit
  // branch — falling through to the modal edit buttons would render a text
  // editor for a two-state flag.
  if (setting.type === SettingType.TRI_STATE) {
    components.push(buildTriStateButtons(config, session, setting));
  } else if (setting.type === SettingType.BOOLEAN) {
    components.push(buildBooleanButtons(config, session, setting));
  } else if (setting.type === SettingType.ENUM) {
    // A value that failed to load has nothing to highlight or change from
    if (setting.missingDisplay === undefined || session.data[setting.id] !== undefined) {
      components.push(buildEnumButtons(config, session, setting));
    }
  } else {
    components.push(buildEditButtons(config, session, setting));
  }

  // Always add back button
  components.push(buildBackButton(config, session));

  return {
    embeds: [embed],
    components,
  };
}

/**
 * Get a setting definition by ID — scoped to THIS dashboard's config. The old
 * global ALL_SETTINGS lookup let a forged/stale customId address a setting the
 * dashboard deliberately excludes (e.g. the admin-only voice toggle via the
 * user-defaults entityType); config-scoping makes exclusion real.
 */
export function getSettingById(
  config: SettingsDashboardConfig,
  settingId: string
): SettingDefinition | undefined {
  return config.settings.find(s => s.id === settingId);
}
