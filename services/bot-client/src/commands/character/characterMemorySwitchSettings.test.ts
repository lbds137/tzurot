import { describe, it, expect, vi } from 'vitest';
import {
  CHARACTER_MEMORY_SWITCH_SETTINGS,
  buildMemorySwitchData,
  isMemorySwitchId,
} from './characterMemorySwitchSettings.js';

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

const CHARACTER = { id: '765a9b5a-857f-5822-bc60-37cc8aada4ac', slug: 'aurora' };
const CONDENSED = 'characterCondensedMemories';
const RECAP = 'characterRecentDaysRecap';

/** Discord's cap on an embed field value. */
const FIELD_VALUE_MAX = 1024;

describe('buildMemorySwitchData', () => {
  it('reads an empty settings bag as automatic and default, both off', () => {
    const data = buildMemorySwitchData(CHARACTER, {});

    expect(data[CONDENSED]).toStrictEqual({
      localValue: 'automatic',
      hasLocalOverride: false,
      effectiveValue: 'automatic',
      source: 'admin',
      parentValue: 'automatic',
      decidedText: 'Off right now.',
    });
    expect(data[RECAP]).toStrictEqual({
      localValue: 'default',
      hasLocalOverride: false,
      effectiveValue: 'default',
      source: 'admin',
      parentValue: 'default',
      decidedText: 'Off right now, because recaps are off for the whole bot.',
    });
  });

  it('words a list entry as the bot list, not as a choice made on this page', () => {
    const data = buildMemorySwitchData(CHARACTER, {
      recentDaysDigestEnabled: true,
      archiveSplitRenderPersonalities: ['aurora'],
      recentDaysDigestPersonalities: ['aurora'],
    });

    expect(data[CONDENSED]).toMatchObject({
      effectiveValue: 'automatic',
      hasLocalOverride: false,
      decidedText: "On right now, from the bot's list.",
    });
    expect(data[RECAP]).toMatchObject({
      effectiveValue: 'default',
      hasLocalOverride: false,
      decidedText: "On right now, because this character is on the bot's recap list.",
    });
  });

  it('shows an explicit choice over the list', () => {
    const data = buildMemorySwitchData(CHARACTER, {
      recentDaysDigestEnabled: true,
      characterMemorySwitches: { [CHARACTER.id]: { condensed: 'off', recap: 'on' } },
      archiveSplitRenderPersonalities: ['aurora'],
    });

    expect(data[CONDENSED]).toMatchObject({
      effectiveValue: 'off',
      hasLocalOverride: true,
      decidedText: 'Set on this page.',
    });
    expect(data[RECAP]).toMatchObject({
      effectiveValue: 'on',
      hasLocalOverride: true,
      decidedText: 'Set on this page.',
    });
  });
});

describe('recap wording by master switch and source', () => {
  const OFF_FOR_ALL = 'Off right now, because recaps are off for the whole bot.';

  it.each([
    [
      'master on, everyone on',
      { recentDaysDigestEnabled: true, recentDaysDigestForEveryone: true },
      "On right now, from the bot's setting for everyone.",
    ],
    [
      'master on, everyone on, also listed',
      {
        recentDaysDigestEnabled: true,
        recentDaysDigestForEveryone: true,
        recentDaysDigestPersonalities: ['aurora'],
      },
      "On right now, from the bot's setting for everyone.",
    ],
    [
      'master on, everyone key missing',
      { recentDaysDigestEnabled: true },
      "Off right now, from the bot's setting for everyone.",
    ],
    [
      'master off, everyone on',
      { recentDaysDigestEnabled: false, recentDaysDigestForEveryone: true },
      OFF_FOR_ALL,
    ],
    [
      'master off, listed',
      { recentDaysDigestEnabled: false, recentDaysDigestPersonalities: ['aurora'] },
      OFF_FOR_ALL,
    ],
    ['master off, default', { recentDaysDigestEnabled: false }, OFF_FOR_ALL],
    ['master key missing', { recentDaysDigestForEveryone: true }, OFF_FOR_ALL],
  ])('%s', (_name, settings, decidedText) => {
    const data = buildMemorySwitchData(CHARACTER, settings);

    expect(data[RECAP]).toMatchObject({
      effectiveValue: 'default',
      hasLocalOverride: false,
      decidedText,
    });
  });

  it.each([
    [true, 'on' as const, 'Set on this page.'],
    [true, 'off' as const, 'Set on this page.'],
    [false, 'on' as const, 'Set on this page. Recaps are off for the whole bot right now.'],
    [false, 'off' as const, 'Set on this page.'],
  ])('master %s, explicit %s', (master, recap, decidedText) => {
    const data = buildMemorySwitchData(CHARACTER, {
      recentDaysDigestEnabled: master,
      characterMemorySwitches: { [CHARACTER.id]: { recap } },
    });

    expect(data[RECAP]).toMatchObject({
      effectiveValue: recap,
      hasLocalOverride: true,
      decidedText,
    });
  });
});

describe('memory switch definitions', () => {
  it('keeps each "What each choice does" field within the embed field cap', () => {
    for (const setting of CHARACTER_MEMORY_SWITCH_SETTINGS) {
      const field = (setting.choices ?? [])
        .map(choice => `${choice.emoji} **${choice.label}**: ${choice.description}`)
        .join('\n');
      expect(field.length).toBeGreaterThan(0);
      expect(field.length).toBeLessThanOrEqual(FIELD_VALUE_MAX);
    }
  });

  it('claims exactly the two switch ids', () => {
    expect(CHARACTER_MEMORY_SWITCH_SETTINGS.map(s => s.id)).toStrictEqual([CONDENSED, RECAP]);
    expect(isMemorySwitchId(CONDENSED)).toBe(true);
    expect(isMemorySwitchId(RECAP)).toBe(true);
    expect(isMemorySwitchId('maxMessages')).toBe(false);
  });
});
