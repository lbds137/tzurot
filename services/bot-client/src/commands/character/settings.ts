/**
 * Character Settings Dashboard (Creator/Owner Only)
 *
 * Interactive dashboard for managing personality-level config defaults.
 * Shows effective values from the 3-tier cascade (hardcoded → admin → personality)
 * with source indicators. Only the personality creator can edit these defaults.
 *
 * Settings: the non-admin cascade settings on the shared topic pages (from
 * `buildCascadePages`).
 */

import { type EnvConfig } from '@tzurot/common-types/config/config';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import { characterSettingsOptions } from '@tzurot/common-types/generated/commandOptions';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { asIsAdmin, isBotOwner, type IsAdmin } from '@tzurot/common-types/utils/ownerMiddleware';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import {
  type SettingsDashboardConfig,
  type SettingUpdateHandler,
  type SettingsResetHandler,
  createSettingsCommandHandlers,
  VOICE_CASCADE_SETTINGS,
} from '../../utils/dashboard/settings/index.js';
import { buildCascadePages } from '../../utils/dashboard/settings/settingsTopicPages.js';
import { VOICE_ENABLED_DESCRIPTION_NOTE } from '../../utils/dashboard/settings/settingsConfig.js';
import {
  createSettingsResetHandler,
  createSettingsUpdateHandler,
  type SettingUpdateConfig,
} from '../../utils/dashboard/settings/settingsUpdateFactory.js';
import { openCharacterCascadeDashboard } from './characterDashboardShared.js';
import {
  CHARACTER_MEMORY_SWITCH_PAGE,
  CHARACTER_MEMORY_SWITCH_SETTINGS,
  createMemorySwitchUpdateHandler,
  isMemorySwitchId,
  loadMemorySwitchData,
} from './characterMemorySwitchSettings.js';

const logger = createLogger('character-settings');

/**
 * Entity type for custom IDs
 * Uses hyphen separator to avoid conflicts with :: delimiter
 * CommandHandler uses alias mapping to route 'character-settings' → 'character'
 */
const ENTITY_TYPE = 'character-settings';

/** The shared topic pages; a non-admin tier's Voice page is the cascade subset. */
const CASCADE_PAGES = buildCascadePages(VOICE_CASCADE_SETTINGS, { tier: 'personality' });

/**
 * Dashboard configuration for character settings
 */
export const CHARACTER_SETTINGS_CONFIG: SettingsDashboardConfig = {
  level: 'personality',
  entityType: ENTITY_TYPE,
  titlePrefix: 'Character',
  color: DISCORD_COLORS.BLURPLE,
  settings: CASCADE_PAGES.settings,
  pages: CASCADE_PAGES.pages,
  resetAll: true,
  overviewDescription: "This character's defaults.",
  scopeNote: name =>
    `🎭 Applies to everyone talking to **${name}**. Channel settings and each user's own settings override these.`,
  descriptionNote: VOICE_ENABLED_DESCRIPTION_NOTE,
};

/** The bot owner's view: the same dashboard with the Memory switches page last. */
const OWNER_SETTINGS_CONFIG: SettingsDashboardConfig = {
  ...CHARACTER_SETTINGS_CONFIG,
  settings: [...CASCADE_PAGES.settings, ...CHARACTER_MEMORY_SWITCH_SETTINGS],
  pages: [...CASCADE_PAGES.pages, CHARACTER_MEMORY_SWITCH_PAGE],
  overviewDescription:
    "This character's defaults. On a character someone else made, you can only change the Memory switches page.",
};

/** The dashboard this viewer gets; only the bot owner's carries the memory switches. */
export function getCharacterSettingsConfig(isAdmin: IsAdmin): SettingsDashboardConfig {
  return isAdmin ? OWNER_SETTINGS_CONFIG : CHARACTER_SETTINGS_CONFIG;
}

const configForUser = (userId: string): SettingsDashboardConfig =>
  getCharacterSettingsConfig(asIsAdmin(isBotOwner(userId)));

/**
 * Handle /character settings command - shows interactive dashboard
 */
export async function handleSettings(
  context: DeferredCommandContext,
  _config: EnvConfig
): Promise<void> {
  const options = characterSettingsOptions(context.interaction);

  const userId = context.user.id;
  const isOwner = isBotOwner(userId);

  await openCharacterCascadeDashboard(context, options.character(), {
    dashboardConfig: getCharacterSettingsConfig(asIsAdmin(isOwner)),
    // The switch read uses the owner route, so it only happens for the owner
    loadExtraData: isOwner ? loadMemorySwitchData : undefined,
    sourceTier: 'personality',
    // 3-tier cascade (hardcoded → admin → personality) — the creator view.
    resolveCascade: (uc, id) => uc.resolvePersonalityCascade(id),
    noun: 'settings',
    logger,
  });
}

/** Config for the character settings update handler (3-tier cascade, creator-only) */
const CHARACTER_SETTINGS_UPDATE_CONFIG: SettingUpdateConfig = {
  patchFn: (uc, id, body) => uc.updatePersonalityConfigDefaults(id, body),
  resolveFn: (uc, id) => uc.resolvePersonalityCascade(id),
  sourceTier: 'personality',
  logContext: '[Character Settings]',
};

/** Memory switches save through their own route; every other setting is a cascade write. */
function createUpdateHandler(personalityId: string): SettingUpdateHandler {
  const saveCascade = createSettingsUpdateHandler(personalityId, CHARACTER_SETTINGS_UPDATE_CONFIG);
  const saveSwitch = createMemorySwitchUpdateHandler(personalityId);
  return (interaction, session, settingId, newValue) =>
    (isMemorySwitchId(settingId) ? saveSwitch : saveCascade)(
      interaction,
      session,
      settingId,
      newValue
    );
}

function createResetHandler(personalityId: string): SettingsResetHandler {
  return createSettingsResetHandler(personalityId, CHARACTER_SETTINGS_UPDATE_CONFIG);
}

// Interaction routers — generated by the shared factory so the 19-line
// guard/parse/forward pattern lives in exactly one place. See
// services/bot-client/src/utils/dashboard/settings/createSettingsCommandHandlers.ts
const characterSettingsHandlers = createSettingsCommandHandlers({
  entityType: ENTITY_TYPE,
  settingsConfig: configForUser,
  createUpdateHandler,
  createResetHandler,
});

export const handleCharacterSettingsSelectMenu = characterSettingsHandlers.handleSelectMenu;
export const handleCharacterSettingsButton = characterSettingsHandlers.handleButton;
export const handleCharacterSettingsModal = characterSettingsHandlers.handleModal;
export const isCharacterSettingsInteraction = characterSettingsHandlers.isInteraction;
