import { describe, it, expect } from 'vitest';
import { VISIBLE_SYSTEM_SETTINGS_KEYS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import {
  SYSTEM_SETTINGS_DEFINITIONS,
  SYSTEM_SETTINGS_PAGES,
  isSystemSettingId,
} from './systemSettingsConfig.js';
import { embedLength } from 'discord.js';
import { buildOverviewEmbed, buildSettingsSelectMenu } from './SettingsDashboardBuilder.js';
import {
  DashboardView,
  SettingType,
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
} from './types.js';

describe('SYSTEM_SETTINGS_DEFINITIONS (registry derivation)', () => {
  it('derives one definition per visible registry key, in registry order', () => {
    expect(SYSTEM_SETTINGS_DEFINITIONS.map(d => d.id)).toEqual([...VISIBLE_SYSTEM_SETTINGS_KEYS]);
  });

  it('offers no definition or page slot for the internal switch map', () => {
    const ids = [
      ...SYSTEM_SETTINGS_DEFINITIONS.map(d => d.id),
      ...SYSTEM_SETTINGS_PAGES.flatMap(p => p.settingIds),
    ];
    expect(ids).not.toContain('characterMemorySwitches');
  });

  it('every definition is plainDisplay (non-cascading bag)', () => {
    for (const def of SYSTEM_SETTINGS_DEFINITIONS) {
      expect(def.plainDisplay, def.id).toBe(true);
    }
  });

  it('maps controls to the right SettingTypes', () => {
    const byId = new Map(SYSTEM_SETTINGS_DEFINITIONS.map(d => [d.id, d]));
    expect(byId.get('extractionEnabled')?.type).toBe(SettingType.BOOLEAN);
    expect(byId.get('extractionBatchThreshold')?.type).toBe(SettingType.NUMERIC);
    expect(byId.get('extractionProvider')?.type).toBe(SettingType.ENUM);
    expect(byId.get('fallbackTextModel')?.type).toBe(SettingType.TEXT);
    // A list control (comma-separated slugs) is its own SettingType, not TEXT
    // — TEXT's empty-input rejection would make the list unclearable.
    expect(byId.get('archiveSplitRenderPersonalities')?.type).toBe(SettingType.LIST);
    // The shared list help text must not state one entry's empty-state meaning: the two list settings disagree on it.
    expect(byId.get('recentDaysDigestPersonalities')?.helpText).not.toMatch(
      /verbatim|no character has a digest/i
    );
  });

  it('integer definitions ALWAYS carry an explicit max (the modal parser defaults an absent max to 100)', () => {
    for (const def of SYSTEM_SETTINGS_DEFINITIONS) {
      if (def.type === SettingType.NUMERIC) {
        expect(def.min, def.id).toBeDefined();
        expect(def.max, def.id).toBeDefined();
      }
    }
    // Unbounded-above budgets must accept large values, not inherit the 100 default.
    const budget = SYSTEM_SETTINGS_DEFINITIONS.find(d => d.id === 'freeTierGlobalDailyBudget');
    expect(budget?.max).toBe(Number.MAX_SAFE_INTEGER);
    // Bounded entries mirror the registry (and thus, via the parity test, the schema).
    const headroom = SYSTEM_SETTINGS_DEFINITIONS.find(d => d.id === 'zaiHeadroomPercent');
    expect(headroom?.min).toBe(1);
    expect(headroom?.max).toBe(99);
    // A registry min of 0 must survive the `?? 1` default — `??` falls through
    // on undefined only, and midnight is a legal sync hour.
    const syncHour = SYSTEM_SETTINGS_DEFINITIONS.find(d => d.id === 'nightlySyncHourUtc');
    expect(syncHour?.min).toBe(0);
    expect(syncHour?.max).toBe(23);
    expect(syncHour?.placeholder).toBe('0–23');
  });

  it('enum choices come from the registry with no reserved values', () => {
    const provider = SYSTEM_SETTINGS_DEFINITIONS.find(d => d.id === 'extractionProvider');
    expect(provider?.choices?.map(c => c.value)).toEqual(['openrouter', 'zai-coding']);
    for (const choice of provider?.choices ?? []) {
      expect(['auto', 'true', 'false']).not.toContain(choice.value);
    }
  });

  it('model definitions carry validation-rule help text', () => {
    const freeFloor = SYSTEM_SETTINGS_DEFINITIONS.find(d => d.id === 'fallbackTextModelFree');
    expect(freeFloor?.type).toBe(SettingType.TEXT);
    expect(freeFloor?.helpText).toContain('free-route models only');
    const paidFloor = SYSTEM_SETTINGS_DEFINITIONS.find(d => d.id === 'fallbackTextModel');
    expect(paidFloor?.helpText).toContain('fails closed');
  });

  it('every registry key has a bespoke emoji and every enum choice a human label (the hand-maintained maps must not silently lag the registry)', () => {
    // The ⚙️/raw-value fallbacks are graceful-degradation paths, not a licence
    // to skip the maps when adding setting #20 — this pins the maps complete.
    for (const def of SYSTEM_SETTINGS_DEFINITIONS) {
      expect(def.emoji, `missing bespoke emoji for ${def.id}`).not.toBe('⚙️');
      if (def.type === SettingType.ENUM) {
        for (const choice of def.choices ?? []) {
          expect(choice.label, `missing human label for enum value ${choice.value}`).not.toBe(
            choice.value
          );
        }
      }
    }
  });
});

describe('SYSTEM_SETTINGS_PAGES', () => {
  it('renders the topic pages in table order with their labels', () => {
    expect(SYSTEM_SETTINGS_PAGES.map(p => p.id)).toEqual([
      'sys-memory',
      'sys-models',
      'sys-limits',
      'sys-safety',
    ]);
    expect(SYSTEM_SETTINGS_PAGES.map(p => p.label)).toEqual([
      'Automatic memory work',
      'Models',
      'Limits and free use',
      'Safety and sync',
    ]);
  });

  it('places every visible registry key on exactly one topic page', () => {
    const allIds = SYSTEM_SETTINGS_PAGES.flatMap(p => p.settingIds);
    expect([...allIds].sort()).toEqual([...VISIBLE_SYSTEM_SETTINGS_KEYS].sort());
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it('holds the table counts per page (Automatic memory work holds 13)', () => {
    const counts = Object.fromEntries(SYSTEM_SETTINGS_PAGES.map(p => [p.id, p.settingIds.length]));
    expect(counts).toEqual({
      'sys-memory': 13,
      'sys-models': 6,
      'sys-limits': 10,
      'sys-safety': 4,
    });
  });

  it('builds every system page inside the Discord embed and select limits', () => {
    const config: SettingsDashboardConfig = {
      level: 'global',
      entityType: 'admin-settings',
      titlePrefix: 'Global',
      color: 0,
      settings: SYSTEM_SETTINGS_DEFINITIONS,
      pages: SYSTEM_SETTINGS_PAGES,
      scopeNote: () => 'Applies to everyone, bot-wide.',
    };
    const longList = Array.from({ length: 10 }, (_, i) => `character-slug-${i}`);
    const data = Object.fromEntries(
      SYSTEM_SETTINGS_DEFINITIONS.map(def => {
        const effectiveValue =
          def.type === SettingType.LIST ? longList : def.type === SettingType.NUMERIC ? 1 : false;
        const value = {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue,
          source: 'hardcoded' as const,
          parentValue: effectiveValue,
        };
        return [def.id, value];
      })
    );

    for (const [page] of SYSTEM_SETTINGS_PAGES.entries()) {
      const session = {
        level: 'global' as const,
        entityId: 'global',
        entityName: 'Global',
        data,
        view: DashboardView.OVERVIEW,
        page,
      } as SettingsDashboardSession;
      const embed = buildOverviewEmbed(config, session);
      const menu = buildSettingsSelectMenu(config, session).toJSON().components[0] as {
        options: { description?: string }[];
      };

      expect(embed.data.fields?.length ?? 0).toBeLessThanOrEqual(25);
      expect(embedLength(embed.data)).toBeLessThanOrEqual(6000);
      expect(menu.options.length).toBeLessThanOrEqual(25);
      for (const option of menu.options) {
        expect(option.description?.length ?? 0).toBeLessThanOrEqual(100);
      }
    }
  });
});

describe('isSystemSettingId (dispatch membership)', () => {
  it('is true exactly for visible registry keys', () => {
    expect(isSystemSettingId('extractionEnabled')).toBe(true);
    expect(isSystemSettingId('fallbackVisionModelFree')).toBe(true);
    // Cascade ids and unknowns are NOT system settings.
    expect(isSystemSettingId('maxMessages')).toBe(false);
    expect(isSystemSettingId('voiceResponseMode')).toBe(false);
    expect(isSystemSettingId('nonexistent')).toBe(false);
    // An internal key is in the registry but has no dashboard surface.
    expect(isSystemSettingId('characterMemorySwitches')).toBe(false);
  });
});
