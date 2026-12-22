/**
 * Settings dashboard index (hub) view: the navigation-only view that lists
 * every topic page of a paged dashboard and jumps to one through a single
 * select. No setting values render here.
 *
 * Also owns the landing decision — which view a freshly opened dashboard
 * shows — so the page-count threshold lives on one code path for every
 * settings command.
 */

import {
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import {
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
  type SettingsPage,
  DashboardView,
  buildSettingsCustomId,
} from './types.js';
import {
  buildDescriptionPreamble,
  buildOverviewMessage,
  resolveBaseTitle,
  resolveDescriptionNote,
  DISCORD_SELECT_OPTIONS_LIMIT,
} from './SettingsDashboardBuilder.js';
import { buildResetAllRow } from './settingsButtonBuilders.js';

/**
 * A paged dashboard of 2 or more pages opens on the index; a 1-page or flat
 * dashboard opens on the overview, because an index over a single page has
 * nothing to choose between.
 */
export const INDEX_LANDING_MIN_PAGES = 2;

/** The view a freshly opened dashboard lands on. Flat configs have no pages, so never the index. */
export function resolveLandingView(config: SettingsDashboardConfig): DashboardView {
  const pageCount = config.pages?.length ?? 0;
  return pageCount >= INDEX_LANDING_MIN_PAGES ? DashboardView.INDEX : DashboardView.OVERVIEW;
}

/**
 * The home page's lines: one per page, `<emoji> **<label>** · N settings`,
 * where N counts the page's resolved settings. A page whose `section` differs
 * from the previous page's opens a new group with the section in bold; the
 * first group has no blank line before its heading.
 */
function buildPageLines(config: SettingsDashboardConfig, pages: SettingsPage[]): string[] {
  const lines: string[] = [];
  let previousSection: string | undefined;
  for (const page of pages) {
    if (page.section !== undefined && page.section !== previousSection) {
      if (lines.length > 0) {
        lines.push('');
      }
      lines.push(`**${page.section}**`);
    }
    previousSection = page.section;
    const count = config.settings.filter(setting => page.settingIds.includes(setting.id)).length;
    const countText = `${count} ${count === 1 ? 'setting' : 'settings'}`;
    const prefix = page.emoji !== undefined ? `${page.emoji} ` : '';
    lines.push(`${prefix}**${page.label}** · ${countText}`);
  }
  return lines;
}

/**
 * Build the index embed: the same scope-disclosure preamble the overview
 * renders above its settings (`buildDescriptionPreamble` — required so no
 * dashboard's bot-wide/channel/character scope statement is hidden on an
 * index-landing render), then one line per page in page order, then a
 * one-line hint naming the entity being edited. The hint is dropped when the
 * preamble already names the entity (the default `overviewDescription`
 * template does; a dashboard with a custom, name-free `overviewDescription`
 * and `scopeNote` — e.g. the admin dashboard — does not, so it keeps the
 * hint) to avoid saying the entity's name twice in one embed.
 */
export function buildIndexEmbed(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): EmbedBuilder {
  const pages = config.pages ?? [];
  const { safeName, text: preamble } = buildDescriptionPreamble(config, session);
  const hint = preamble.includes(safeName)
    ? 'Open a page below.'
    : `Editing **${safeName}**. Open a page below.`;

  let description = `${preamble}\n\n${buildPageLines(config, pages).join('\n')}\n\n${hint}`;
  const note = resolveDescriptionNote(config, session);
  if (note !== undefined && note.length > 0) {
    description += `\n\n${note}`;
  }

  return new EmbedBuilder()
    .setTitle(resolveBaseTitle(config, session.botName))
    .setDescription(description)
    .setColor(config.color)
    .setTimestamp();
}

/**
 * Build the index's jump select: one option per page, labeled by the page
 * label, valued by the page's stable id (resolved back to a position at
 * click time by `handleJumpSelect`) — a position value would go stale if a
 * deploy reorders `config.pages` while the index message is still open.
 */
export function buildIndexSelectMenu(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const pages = config.pages ?? [];
  if (pages.length > DISCORD_SELECT_OPTIONS_LIMIT) {
    // Programmer error, mirroring the settings select's guard: past the cap the
    // index itself would need paging, which no dashboard needs today.
    throw new Error(
      `Settings index for "${config.entityType}" has ${pages.length} pages — ` +
        `exceeds Discord's ${DISCORD_SELECT_OPTIONS_LIMIT}-option limit`
    );
  }

  const menu = new StringSelectMenuBuilder()
    .setCustomId(buildSettingsCustomId(config.entityType, 'jump', session.entityId))
    .setPlaceholder('Open a page…')
    .addOptions(
      pages.map(page => {
        const option = new StringSelectMenuOptionBuilder().setLabel(page.label).setValue(page.id);
        return page.emoji !== undefined ? option.setEmoji(page.emoji) : option;
      })
    );

  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(menu);
}

/**
 * Build the complete index message: the jump select, then Reset all on a
 * dashboard that opts into it (rows: jump + reset = 2). No Close control: the
 * overview has none either (D18 — native dismiss plus the session TTL handle
 * teardown).
 */
export function buildIndexMessage(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] } {
  const components = [buildIndexSelectMenu(config, session)];
  const resetAllRow = buildResetAllRow(config, session);
  if (resetAllRow !== null) {
    components.push(resetAllRow);
  }
  return {
    embeds: [buildIndexEmbed(config, session)],
    components,
  };
}

/**
 * Build the message for a view a dashboard can open on: the index for an
 * INDEX session, the overview for any other view.
 */
export function buildLandingMessage(
  config: SettingsDashboardConfig,
  session: SettingsDashboardSession
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] } {
  return session.view === DashboardView.INDEX
    ? buildIndexMessage(config, session)
    : buildOverviewMessage(config, session);
}
