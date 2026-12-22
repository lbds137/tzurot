/**
 * Settings dashboard button-row builders — the per-setting-type control rows
 * (tri-state / boolean / enum / edit), the navigation rows (back /
 * pagination) and the reset rows (Reset page on an overview page, Reset all
 * on the index hub). Extracted from SettingsDashboardBuilder to keep it within the
 * max-lines budget; the Builder's message assemblers compose these.
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import {
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
  type SettingValue,
  type SettingDefinition,
  buildSettingsCustomId,
  clampPage,
  isPlainSetting,
} from './types.js';
import {
  type ResetScope,
  isResettablePage,
  locallySetIds,
  resetScopeExtra,
} from './settingsResetScope.js';

/** Label for the button that reverts a setting to its default (inherit) value. */
const USE_DEFAULT_LABEL = 'Use the default';

/**
 * Build tri-state buttons for boolean settings (Use the default/On/Off)
 */
export function buildTriStateButtons(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  setting: SettingDefinition
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const value = session.data[setting.id] as SettingValue<boolean> | undefined;
  const localValue = value?.localValue ?? null;

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();

  // Use-the-default button (inherit from parent)
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildSettingsCustomId(config.entityType, 'set', session.entityId, `${setting.id}:auto`)
      )
      .setLabel(USE_DEFAULT_LABEL)
      .setEmoji('🔄')
      .setStyle(localValue === null ? ButtonStyle.Primary : ButtonStyle.Secondary)
  );

  // Enable button (omitted when tier restricts setting to disable/auto only)
  if (setting.disableOnly !== true) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildSettingsCustomId(config.entityType, 'set', session.entityId, `${setting.id}:true`)
        )
        .setLabel('Enable')
        .setEmoji('✅')
        .setStyle(localValue === true ? ButtonStyle.Success : ButtonStyle.Secondary)
    );
  }

  // Disable button
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildSettingsCustomId(config.entityType, 'set', session.entityId, `${setting.id}:false`)
      )
      .setLabel('Disable')
      .setEmoji('❌')
      .setStyle(localValue === false ? ButtonStyle.Danger : ButtonStyle.Secondary)
  );

  return row;
}

/**
 * Build two-state buttons for BOOLEAN settings (On/Off — no default: these are
 * non-cascading values with no inherit tier).
 */
export function buildBooleanButtons(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  setting: SettingDefinition
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const value = session.data[setting.id] as SettingValue<boolean> | undefined;
  const current = value?.effectiveValue;

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildSettingsCustomId(config.entityType, 'set', session.entityId, `${setting.id}:true`)
      )
      .setLabel('Enable')
      .setEmoji('✅')
      .setStyle(current === true ? ButtonStyle.Success : ButtonStyle.Secondary)
  );

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildSettingsCustomId(config.entityType, 'set', session.entityId, `${setting.id}:false`)
      )
      .setLabel('Disable')
      .setEmoji('❌')
      .setStyle(current === false ? ButtonStyle.Danger : ButtonStyle.Secondary)
  );

  return row;
}

/**
 * Build the page-navigation row for paged configs: ◀ Prev / disabled `N/M`
 * indicator / Next ▶ / Index. All Secondary (navigation per the button
 * vocabulary). The indicator carries no page label: the embed title and
 * footer already name the page, and a long label crowds a four-button row on
 * a phone. Four DISTINCT customIds — Discord rejects duplicate customIds
 * within one message, so the disabled indicator carries `noop`.
 */
export function buildPaginationRow(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const page = clampPage(config, session.page);
  const pageCount = config.pages?.length ?? 1;

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(buildSettingsCustomId(config.entityType, 'page', session.entityId, 'prev'))
      .setLabel('Prev')
      .setEmoji('◀️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 0)
  );

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(buildSettingsCustomId(config.entityType, 'page', session.entityId, 'noop'))
      .setLabel(`${page + 1}/${pageCount}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true)
  );

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(buildSettingsCustomId(config.entityType, 'page', session.entityId, 'next'))
      .setLabel('Next')
      .setEmoji('▶️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pageCount - 1)
  );

  // One level up: the page index (never disabled — every page can reach it)
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(buildSettingsCustomId(config.entityType, 'index', session.entityId))
      .setLabel('Index')
      .setEmoji('🗂️')
      .setStyle(ButtonStyle.Secondary)
  );

  return row;
}

/**
 * One Danger reset button on its own row (destructive last, per the standard
 * button order). Disabled when nothing in the scope is set at this tier — the
 * press would clear nothing.
 */
function buildResetRow(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  scope: ResetScope,
  label: string
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildSettingsCustomId(config.entityType, 'reset', session.entityId, resetScopeExtra(scope))
      )
      .setLabel(label)
      .setEmoji('♻️')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(locallySetIds(config, session, scope).length === 0)
  );
}

/**
 * The overview's Reset page row, for the session's current page — or null
 * when the dashboard is flat or the page holds a setting with no default (the
 * admin System pages).
 */
export function buildResetPageRow(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): ActionRowBuilder<MessageActionRowComponentBuilder> | null {
  const pageIndex = clampPage(config, session.page);
  const page = config.pages?.[pageIndex];
  if (page === undefined || !isResettablePage(config, page)) {
    return null;
  }
  return buildResetRow(config, session, { kind: 'page', page, pageIndex }, 'Reset page');
}

/** The index hub's Reset all row — or null on a dashboard without Reset all (admin). */
export function buildResetAllRow(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): ActionRowBuilder<MessageActionRowComponentBuilder> | null {
  if (config.resetAll !== true) {
    return null;
  }
  return buildResetRow(config, session, { kind: 'all' }, 'Reset all');
}

/** Discord limits action rows to 5 buttons */
const DISCORD_MAX_BUTTONS_PER_ROW = 5;

/** Values reserved by handleSetButton's switch — mapped to non-string types */
const RESERVED_ENUM_VALUES = ['auto', 'true', 'false'] as const;

/**
 * Build enum buttons for enum settings (Use the default + one per choice)
 */
export function buildEnumButtons(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  setting: SettingDefinition
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const choices = setting.choices ?? [];
  // Plain settings (non-cascading bags) have no inherit tier — no use-the-default button.
  const includeAuto = !isPlainSetting(config, setting);
  const totalButtons = (includeAuto ? 1 : 0) + choices.length;
  if (totalButtons > DISCORD_MAX_BUTTONS_PER_ROW) {
    throw new Error(
      `ENUM setting "${setting.id}" has ${choices.length} choices — ` +
        `exceeds Discord's ${DISCORD_MAX_BUTTONS_PER_ROW}-button row limit`
    );
  }

  for (const choice of choices) {
    if ((RESERVED_ENUM_VALUES as readonly string[]).includes(choice.value)) {
      throw new Error(
        `ENUM setting "${setting.id}" has reserved choice value "${choice.value}" — ` +
          `"auto", "true", and "false" are reserved by the settings handler`
      );
    }
  }

  // Cast required: dynamic key lookup can't narrow the generic type param.
  // Same pattern as buildTriStateButtons. Safe because ENUM settings use string values.
  const value = session.data[setting.id] as SettingValue<string> | undefined;
  const localValue = value?.localValue ?? null;

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();

  // Use-the-default button (inherit from parent) — cascade mode only
  if (includeAuto) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildSettingsCustomId(config.entityType, 'set', session.entityId, `${setting.id}:auto`)
        )
        .setLabel(USE_DEFAULT_LABEL)
        .setEmoji('🔄')
        .setStyle(localValue === null ? ButtonStyle.Primary : ButtonStyle.Secondary)
    );
  }

  // One button per choice
  for (const choice of choices) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildSettingsCustomId(
            config.entityType,
            'set',
            session.entityId,
            `${setting.id}:${choice.value}`
          )
        )
        .setLabel(choice.label)
        .setEmoji(choice.emoji)
        .setStyle(localValue === choice.value ? ButtonStyle.Success : ButtonStyle.Secondary)
    );
  }

  return row;
}

/**
 * Build edit/reset buttons for numeric and duration settings
 */
export function buildEditButtons(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession,
  setting: SettingDefinition
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const value = session.data[setting.id];
  // Presence, not value: a stored null (explicit OFF) IS an override — the
  // Reset-to-default button must stay enabled for it.
  const hasOverride = value?.hasLocalOverride === true;

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();

  // Edit value button
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(buildSettingsCustomId(config.entityType, 'edit', session.entityId, setting.id))
      .setLabel('Edit Value')
      .setEmoji('✏️')
      .setStyle(ButtonStyle.Primary)
  );

  // Reset to default button — cascade mode only. A non-cascading bag has no
  // default to reset to; rendering it there would be a first-class broken
  // button (null is rejected by the system write path by design).
  if (!isPlainSetting(config, setting)) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildSettingsCustomId(config.entityType, 'set', session.entityId, `${setting.id}:auto`)
        )
        .setLabel(USE_DEFAULT_LABEL)
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!hasOverride)
    );
  }

  return row;
}

/**
 * Build back button row
 */
export function buildBackButton(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(buildSettingsCustomId(config.entityType, 'back', session.entityId))
      .setLabel('Back to Overview')
      .setEmoji('⬅️')
      .setStyle(ButtonStyle.Secondary)
  );

  return row;
}
