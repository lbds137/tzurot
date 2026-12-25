import { describe, it, expect } from 'vitest';
import { SlashCommandBuilder } from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import {
  MODE_CHOICES,
  MODE_TIMEFRAME_CHOICES,
  buildModeSubcommandGroup,
} from './modeCommandGroups.js';

interface OptionJson {
  name: string;
  description: string;
  required?: boolean;
  autocomplete?: boolean;
  choices?: { name: string; value: string }[];
  options?: OptionJson[];
}

describe('modeCommandGroups', () => {
  it('defines the four exact owner-approved mode choices within Discord limits', () => {
    expect(MODE_CHOICES).toEqual([
      { name: 'Normal — remembers you, and remembers this chat', value: 'normal' },
      { name: 'Fresh — blank slate; this chat is still remembered', value: 'fresh' },
      { name: "Off the record — still knows you; this chat isn't kept", value: 'offRecord' },
      { name: "Incognito — blank slate, and this chat isn't kept", value: 'incognito' },
    ]);
    for (const choice of MODE_CHOICES) {
      expect(choice.name.length).toBeLessThanOrEqual(DISCORD_LIMITS.AUTOCOMPLETE_CHOICE_MAX_LENGTH);
    }
  });

  it('defines the four timeframe choices within Discord limits', () => {
    expect(MODE_TIMEFRAME_CHOICES.map(c => c.value)).toEqual(['30m', '1h', '4h', 'forever']);
    for (const choice of MODE_TIMEFRAME_CHOICES) {
      expect(choice.name.length).toBeLessThanOrEqual(DISCORD_LIMITS.AUTOCOMPLETE_CHOICE_MAX_LENGTH);
    }
  });

  it('builds /memory mode with set and status subcommands and descriptions <= 100 chars', () => {
    const json = new SlashCommandBuilder()
      .setName('memory')
      .setDescription('Manage your long-term memories')
      .addSubcommandGroup(buildModeSubcommandGroup)
      .toJSON();

    const modeGroup = (json.options as OptionJson[] | undefined)?.find(o => o.name === 'mode');
    expect(modeGroup).toBeDefined();
    expect(modeGroup!.description.length).toBeLessThanOrEqual(100);

    const setSub = modeGroup!.options?.find(o => o.name === 'set');
    const statusSub = modeGroup!.options?.find(o => o.name === 'status');
    expect(setSub).toBeDefined();
    expect(statusSub).toBeDefined();
    expect(setSub!.description.length).toBeLessThanOrEqual(100);
    expect(statusSub!.description.length).toBeLessThanOrEqual(100);

    const setOptions = setSub!.options ?? [];
    expect(setOptions.map(o => ({ name: o.name, required: o.required }))).toEqual([
      { name: 'mode', required: true },
      { name: 'character', required: true },
      { name: 'timeframe', required: false },
    ]);
    expect(setOptions.find(o => o.name === 'character')?.autocomplete).toBe(true);

    const statusOptions = statusSub!.options ?? [];
    expect(statusOptions.map(o => ({ name: o.name, required: o.required }))).toEqual([
      { name: 'character', required: false },
    ]);
    expect(statusOptions[0]?.autocomplete).toBe(true);

    for (const opt of [...setOptions, ...statusOptions]) {
      expect(opt.description.length).toBeLessThanOrEqual(100);
    }
  });
});
