/**
 * The owner-only Memory switches page on `/character settings`: two per-character
 * choices (condensed memories, recent-days recap), stored by the gateway in the
 * system settings bag and written through the owner route.
 *
 * The state shown comes from the shared resolvers, so the page words what the
 * pipeline does. Only the two switch ids ever enter the dashboard's data map.
 */

import type { ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { z } from 'zod';
import {
  type SystemSettings,
  UpdateCharacterMemorySwitchesRequestSchema,
} from '@tzurot/common-types/schemas/api/systemSettings';
import { SYSTEM_SETTINGS_FALLBACKS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import {
  type CondensedMemoriesResolution,
  type MemorySwitchCharacter,
  type RecentDaysRecapResolution,
  resolveCondensedMemories,
  resolveRecentDaysRecap,
} from '@tzurot/common-types/utils/characterMemorySwitches';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';
import { clientsFor } from '../../utils/gatewayClients.js';
import {
  type SettingDefinition,
  type SettingsData,
  type SettingsPage,
  type SettingUpdateHandler,
  type SettingValue,
  SettingType,
} from '../../utils/dashboard/settings/types.js';

const logger = createLogger('character-memory-switches');

const CONDENSED_ID = 'characterCondensedMemories';
const RECAP_ID = 'characterRecentDaysRecap';

/** Shown in place of a value when the page's state could not be read. */
const COULD_NOT_LOAD = "Couldn't load these. Run the command again.";

/** Shown when a session predates the field the save needs. */
const OUT_OF_DATE = 'This menu is out of date. Run the command again.';

export const CHARACTER_MEMORY_SWITCH_SETTINGS: SettingDefinition[] = [
  {
    id: CONDENSED_ID,
    label: 'Condensed memories',
    emoji: '🗜️',
    description:
      'Whether this character reads its older memories as short summaries instead of full text.',
    type: SettingType.ENUM,
    plainDisplay: true,
    missingDisplay: COULD_NOT_LOAD,
    choices: [
      {
        value: 'automatic',
        label: 'Automatic',
        emoji: '🔄',
        description:
          "The bot can turn this on by itself once enough of this character's memories have summaries.",
      },
      {
        value: 'on',
        label: 'Always on',
        emoji: '✅',
        description:
          "Uses summaries now. A memory with no summary yet shows the user's message and up to 700 characters of the reply. If summary writing is on, the bot also writes the missing summary, which uses a little of its model budget.",
      },
      { value: 'off', label: 'Always off', emoji: '❌', description: 'Always uses the full text.' },
    ],
  },
  {
    id: RECAP_ID,
    label: 'Recent-days recap',
    emoji: '📅',
    description: 'Whether this character gets a short recap of the last few days.',
    type: SettingType.ENUM,
    plainDisplay: true,
    missingDisplay: COULD_NOT_LOAD,
    choices: [
      {
        value: 'default',
        label: 'Use the default',
        emoji: '🔄',
        description: "Follows the bot's setting for everyone.",
      },
      {
        value: 'on',
        label: 'On',
        emoji: '✅',
        description: 'This character always gets the recap.',
      },
      {
        value: 'off',
        label: 'Off',
        emoji: '❌',
        description: 'This character never gets the recap.',
      },
    ],
  },
];

export const CHARACTER_MEMORY_SWITCH_PAGE: SettingsPage = {
  id: 'memory-switches',
  label: 'Memory switches',
  emoji: '🔀',
  note: "Only you can see this page. It changes how this character's memories are shown to it, for everyone who talks to it.",
  settingIds: [CONDENSED_ID, RECAP_ID],
};

/** Is this a setting of the Memory switches page? */
export function isMemorySwitchId(settingId: string): boolean {
  return settingId === CONDENSED_ID || settingId === RECAP_ID;
}

/** A plain-mode value whose stored, effective and shown value are all the CHOICE. */
function choiceValue(choice: string, explicit: boolean, decidedText: string): SettingValue<string> {
  return {
    localValue: choice,
    hasLocalOverride: explicit,
    effectiveValue: choice,
    source: 'admin',
    parentValue: choice,
    decidedText,
  };
}

function condensedValue(resolution: CondensedMemoriesResolution): SettingValue<string> {
  const { enabled, source } = resolution;
  if (source === 'explicit') {
    return choiceValue(enabled ? 'on' : 'off', true, 'Set on this page.');
  }
  return choiceValue(
    'automatic',
    false,
    enabled ? "On right now, from the bot's list." : 'Off right now.'
  );
}

/** `recapsOn` is the bot-wide master switch, which sits above every per-character source. */
function recapValue(
  resolution: RecentDaysRecapResolution,
  recapsOn: boolean
): SettingValue<string> {
  const { enabled, source } = resolution;
  if (source === 'explicit') {
    const note =
      !recapsOn && enabled
        ? 'Set on this page. Recaps are off for the whole bot right now.'
        : 'Set on this page.';
    return choiceValue(enabled ? 'on' : 'off', true, note);
  }
  if (!recapsOn) {
    return choiceValue(
      'default',
      false,
      'Off right now, because recaps are off for the whole bot.'
    );
  }
  switch (source) {
    case 'everyone':
      return choiceValue('default', false, "On right now, from the bot's setting for everyone.");
    case 'legacy-list':
      return choiceValue(
        'default',
        false,
        "On right now, because this character is on the bot's recap list."
      );
    case 'default':
      return choiceValue('default', false, "Off right now, from the bot's setting for everyone.");
  }
}

/** The dashboard data for the two switches, read from the stored settings bag. */
export function buildMemorySwitchData(
  character: MemorySwitchCharacter,
  systemSettings: Partial<SystemSettings>
): SettingsData {
  // The stored bag is partial: a key that was never written reads as empty.
  const settings = {
    characterMemorySwitches: systemSettings.characterMemorySwitches ?? {},
    archiveSplitRenderPersonalities: systemSettings.archiveSplitRenderPersonalities ?? [],
    recentDaysDigestPersonalities: systemSettings.recentDaysDigestPersonalities ?? [],
    recentDaysDigestForEveryone:
      systemSettings.recentDaysDigestForEveryone ??
      SYSTEM_SETTINGS_FALLBACKS.recentDaysDigestForEveryone,
  };
  const recapsOn =
    systemSettings.recentDaysDigestEnabled ?? SYSTEM_SETTINGS_FALLBACKS.recentDaysDigestEnabled;
  return {
    [CONDENSED_ID]: condensedValue(resolveCondensedMemories(character, settings)),
    [RECAP_ID]: recapValue(resolveRecentDaysRecap(character, settings), recapsOn),
  };
}

/**
 * The switch values for a dashboard being opened. A failed read yields no
 * values (the page then says it couldn't load) rather than failing the open.
 */
export async function loadMemorySwitchData(
  interaction: Parameters<typeof clientsFor>[0],
  character: MemorySwitchCharacter
): Promise<SettingsData> {
  try {
    const { ownerClient } = clientsFor(interaction);
    const result = await ownerClient.getSystemSettings();
    if (!result.ok) {
      logger.warn(
        { error: result.error, personalityId: character.id },
        'Memory switch read failed'
      );
      return {};
    }
    return buildMemorySwitchData(character, result.data.systemSettings);
  } catch (error) {
    logger.warn({ err: error, personalityId: character.id }, 'Memory switch read failed');
    return {};
  }
}

type SwitchChange = Pick<
  z.input<typeof UpdateCharacterMemorySwitchesRequestSchema>,
  'condensed' | 'recap'
>;

/** The one-key change for a switch press, or null when the value is not a choice of that setting. */
function toSwitchChange(settingId: string, value: unknown): SwitchChange | null {
  const { condensed, recap } = UpdateCharacterMemorySwitchesRequestSchema.shape;
  if (settingId === CONDENSED_ID) {
    const parsed = condensed.safeParse(value);
    return parsed.success && parsed.data !== undefined ? { condensed: parsed.data } : null;
  }
  if (settingId === RECAP_ID) {
    const parsed = recap.safeParse(value);
    return parsed.success && parsed.data !== undefined ? { recap: parsed.data } : null;
  }
  return null;
}

/** The save handler for the two switches of one character. */
export function createMemorySwitchUpdateHandler(personalityId: string): SettingUpdateHandler {
  return async (
    interaction: ButtonInteraction | ModalSubmitInteraction,
    session,
    settingId,
    newValue
  ) => {
    // The gateway route is the real gate; this stops a forged press before it gets there.
    if (!isBotOwner(interaction.user.id)) {
      return { success: false, error: 'Unknown setting' };
    }
    const change = toSwitchChange(settingId, newValue);
    if (change === null) {
      return { success: false, error: 'Unknown setting' };
    }
    const slug = session.entitySlug;
    if (slug === undefined) {
      return { success: false, error: OUT_OF_DATE };
    }

    try {
      const { ownerClient } = clientsFor(interaction);
      const result = await ownerClient.updateCharacterMemorySwitches({ personalityId, ...change });
      if (!result.ok) {
        logger.warn({ error: result.error, personalityId, settingId }, 'Memory switch save failed');
        return { success: false, error: result.error };
      }
      logger.info({ personalityId, settingId, userId: interaction.user.id }, 'Memory switch saved');
      return {
        success: true,
        newData: {
          ...session.data,
          ...buildMemorySwitchData({ id: personalityId, slug }, result.data.systemSettings),
        },
      };
    } catch (error) {
      logger.error({ err: error, personalityId, settingId }, 'Memory switch save threw');
      return { success: false, error: 'unexpected error, please try again' };
    }
  };
}
