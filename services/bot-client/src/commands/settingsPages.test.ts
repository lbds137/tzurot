/**
 * Real-config checks for the topic-page layout of every settings dashboard:
 * each setting sits on exactly one page, the page ids match the page table,
 * every rendered page fits Discord's limits, the home page counts match the
 * resolved settings, and no retired page id survives.
 */

import { describe, it, expect } from 'vitest';
import type { APIStringSelectComponent } from 'discord.js';
import {
  DashboardView,
  getPageSettings,
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
} from '../utils/dashboard/settings/types.js';
import { buildOverviewMessage } from '../utils/dashboard/settings/SettingsDashboardBuilder.js';
import {
  buildIndexEmbed,
  buildIndexMessage,
} from '../utils/dashboard/settings/settingsIndexView.js';
import { ADMIN_SETTINGS_CONFIG } from './admin/settings.js';
import { CHANNEL_SETTINGS_CONFIG } from './channel/settings.js';
import { CHARACTER_SETTINGS_CONFIG } from './character/settings.js';
import { CHARACTER_OVERRIDES_CONFIG } from './character/overrides.js';
import { USER_DEFAULTS_CONFIG } from './settings/defaults/edit.js';
import { DISABLE_ONLY_SENTENCE } from '../utils/dashboard/settings/settingsConfig.js';

const FOUR_SHARED_PAGES = ['history', 'ltm', 'voice', 'display'];
const ADMIN_PAGES = [...FOUR_SHARED_PAGES, 'sys-memory', 'sys-models', 'sys-limits', 'sys-safety'];

const DASHBOARDS: { name: string; config: SettingsDashboardConfig; pageIds: string[] }[] = [
  { name: 'admin', config: ADMIN_SETTINGS_CONFIG, pageIds: ADMIN_PAGES },
  { name: 'channel', config: CHANNEL_SETTINGS_CONFIG, pageIds: FOUR_SHARED_PAGES },
  { name: 'character settings', config: CHARACTER_SETTINGS_CONFIG, pageIds: FOUR_SHARED_PAGES },
  { name: 'character overrides', config: CHARACTER_OVERRIDES_CONFIG, pageIds: FOUR_SHARED_PAGES },
  { name: 'user defaults', config: USER_DEFAULTS_CONFIG, pageIds: FOUR_SHARED_PAGES },
];

const MAX_BOT_NAME = 'B'.repeat(32);
const MAX_ENTITY_NAME = 'E'.repeat(100);
const UUID_ENTITY_ID = '123e4567-e89b-12d3-a456-426614174000';

function sessionFor(
  config: SettingsDashboardConfig,
  overrides: Partial<SettingsDashboardSession> = {}
): SettingsDashboardSession {
  return {
    level: config.level,
    entityId: 'global',
    entityName: MAX_ENTITY_NAME,
    botName: MAX_BOT_NAME,
    userId: 'user-123',
    messageId: 'msg-123',
    channelId: 'channel-123',
    lastActivityAt: new Date(),
    view: DashboardView.OVERVIEW,
    page: 0,
    data: {},
    ...overrides,
  };
}

/** Characters Discord counts toward its 6,000-character embed total. */
function embedCharacters(embed: { toJSON: () => unknown }): number {
  const json = embed.toJSON() as {
    title?: string;
    description?: string;
    footer?: { text: string };
    author?: { name: string };
    fields?: { name: string; value: string }[];
  };
  let total =
    (json.title?.length ?? 0) +
    (json.description?.length ?? 0) +
    (json.footer?.text.length ?? 0) +
    (json.author?.name.length ?? 0);
  for (const field of json.fields ?? []) {
    total += field.name.length + field.value.length;
  }
  return total;
}

/** Every custom_id in a rendered message, at any depth. */
function collectCustomIds(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) {
      collectCustomIds(child, out);
    }
  } else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'custom_id' && typeof value === 'string') {
        out.push(value);
      } else {
        collectCustomIds(value, out);
      }
    }
  }
  return out;
}

function selectOptionCount(components: { toJSON: () => unknown }[]): number {
  const row = components[0].toJSON() as { components: unknown[] };
  return (row.components[0] as APIStringSelectComponent).options.length;
}

describe.each(DASHBOARDS)('$name dashboard topic pages', ({ config, pageIds }) => {
  const pages = config.pages ?? [];

  it('places every configured setting on exactly one page', () => {
    for (const setting of config.settings) {
      const hits = pages.filter(page => page.settingIds.includes(setting.id)).length;
      expect(hits, `setting ${setting.id}`).toBe(1);
    }
  });

  it('references only settings the dashboard defines', () => {
    const known = new Set(config.settings.map(setting => setting.id));
    for (const page of pages) {
      for (const id of page.settingIds) {
        expect(known.has(id), `page ${page.id} references ${id}`).toBe(true);
      }
    }
  });

  it('lists its page ids in the page table order', () => {
    expect(pages.map(page => page.id)).toEqual(pageIds);
  });

  it('renders every page within the Discord field, option and character limits', () => {
    pages.forEach((_page, index) => {
      const message = buildOverviewMessage(config, sessionFor(config, { page: index }));
      const embed = message.embeds[0];
      expect(embed.toJSON().fields?.length ?? 0).toBeLessThanOrEqual(25);
      expect(selectOptionCount(message.components)).toBeLessThanOrEqual(25);
      expect(embedCharacters(embed)).toBeLessThanOrEqual(6000);
    });
  });

  it('keeps every custom id within 100 characters for a UUID entity', () => {
    const session = sessionFor(config, { entityId: UUID_ENTITY_ID });
    const index = buildIndexMessage(config, { ...session, view: DashboardView.INDEX });
    const ids = collectCustomIds(index.components.map(row => row.toJSON()));
    pages.forEach((_page, pageIndex) => {
      const overview = buildOverviewMessage(
        config,
        sessionFor(config, { entityId: UUID_ENTITY_ID, page: pageIndex })
      );
      ids.push(...collectCustomIds(overview.components.map(row => row.toJSON())));
    });
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id.length, id).toBeLessThanOrEqual(100);
    }
  });

  it('renders one home-page line per page with its resolved setting count', () => {
    const description = buildIndexEmbed(
      config,
      sessionFor(config, { view: DashboardView.INDEX })
    ).toJSON().description;
    const lines = (description ?? '').split('\n');
    pages.forEach((page, index) => {
      const count = getPageSettings(config, index).length;
      const noun = count === 1 ? 'setting' : 'settings';
      const line = `**${page.label}** · ${count} ${noun}`;
      expect(
        lines.some(text => text.includes(line)),
        line
      ).toBe(true);
    });
  });

  it('uses no retired page or setting id', () => {
    const ids = [
      ...pages.map(page => page.id),
      ...pages.flatMap(page => page.settingIds),
      ...config.settings.map(setting => setting.id),
    ];
    for (const id of ids) {
      expect(id === 'memory' || id === 'context-display' || id.startsWith('system-'), id).toBe(
        false
      );
    }
  });
});

describe('admin home page', () => {
  it('shows the section headings for the shared and the system topic pages', () => {
    const description =
      buildIndexEmbed(
        ADMIN_SETTINGS_CONFIG,
        sessionFor(ADMIN_SETTINGS_CONFIG, { view: DashboardView.INDEX })
      ).toJSON().description ?? '';
    expect(description).toContain('**For everyone, unless they choose otherwise**');
    expect(description).toContain('**Running the bot**');
  });
});

describe('disable-only settings on the user-tier dashboards', () => {
  it('gives every disable-only setting the shared disable-only sentence', () => {
    const disableOnly = [
      ...CHANNEL_SETTINGS_CONFIG.settings,
      ...CHARACTER_SETTINGS_CONFIG.settings,
    ].filter(s => s.disableOnly === true);
    expect(disableOnly.length).toBeGreaterThan(0);
    for (const setting of disableOnly) {
      expect(setting.helpText).toContain(DISABLE_ONLY_SENTENCE);
    }
  });
});
