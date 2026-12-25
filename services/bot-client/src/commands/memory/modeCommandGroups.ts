/**
 * Slash command builder for `/memory mode` and shared timeframe/mode choices.
 *
 * Kept as the sole subcommand-group builder in this file because
 * `packages/tooling/src/codegen/command-types.ts` scans from an exported
 * builder function to EOF; placing sibling groups (`fresh`, `incognito`) in
 * their own modules keeps `codegen:command-types` exact.
 */

import type { SlashCommandSubcommandGroupBuilder } from 'discord.js';
import { SELECTOR_DESCRIPTION } from '@tzurot/common-types/constants/uxVocabulary';

/** Shared timeframe choices for `/memory mode set`, `/memory fresh enable`, and `/memory incognito enable`. */
export const MODE_TIMEFRAME_CHOICES: { name: string; value: string }[] = [
  { name: '30 minutes', value: '30m' },
  { name: '1 hour', value: '1h' },
  { name: '4 hours', value: '4h' },
  { name: 'Until manually disabled', value: 'forever' },
];

/** Exact owner-approved mode choices for `/memory mode set`. */
export const MODE_CHOICES: { name: string; value: string }[] = [
  { name: 'Normal — remembers you, and remembers this chat', value: 'normal' },
  { name: 'Fresh — blank slate; this chat is still remembered', value: 'fresh' },
  { name: "Off the record — still knows you; this chat isn't kept", value: 'offRecord' },
  { name: "Incognito — blank slate, and this chat isn't kept", value: 'incognito' },
];

export function buildModeSubcommandGroup(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('mode')
    .setDescription('Set or check privacy modes (Normal, Fresh, Off the record, Incognito)')
    .addSubcommand(subcommand =>
      subcommand
        .setName('set')
        .setDescription('Set the privacy mode for one character or all characters')
        .addStringOption(option =>
          option
            .setName('mode')
            .setDescription('Which privacy mode to set')
            .setRequired(true)
            .addChoices(...MODE_CHOICES)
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
            .setDescription('How long to keep this mode on (defaults to until turned off)')
            .setRequired(false)
            .addChoices(...MODE_TIMEFRAME_CHOICES)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('status')
        .setDescription('Check which privacy modes are currently on')
        .addStringOption(option =>
          option
            .setName('character')
            .setDescription(`${SELECTOR_DESCRIPTION.character} — omit for all active sessions`)
            .setRequired(false)
            .setAutocomplete(true)
        )
    );
}
