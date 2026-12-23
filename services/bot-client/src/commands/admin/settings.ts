/**
 * Admin Settings Dashboard
 *
 * Interactive dashboard for managing global bot settings (owner only).
 * Uses button-based UI with modals for value editing.
 *
 * Settings: the admin-tier cascade settings on the shared topic pages (from
 * `buildCascadePages`), plus the owner-only System topic pages (from
 * `SYSTEM_SETTINGS_PAGES`), opening on the home page.
 *
 * Receives DeferredCommandContext (no deferReply method!)
 * because the parent command uses deferralMode: 'ephemeral'.
 */

import {
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import { type GetAdminSettingsResponse } from '@tzurot/common-types/schemas/api/adminSettings';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { nullOn404, type OwnerClient } from '@tzurot/clients';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { safeBotName } from '../../utils/dashboard/settings/settingSourceText.js';
import { invalidateAdminSettingsCache } from '../../utils/gatewayServiceCalls.js';
import {
  type SettingsData,
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
  type SettingUpdateResult,
  createSettingsDashboard,
  handleSettingsSelectMenu,
  handleSettingsButton,
  handleSettingsModal,
  isSettingsInteraction,
  VOICE_SETTINGS,
  SYSTEM_SETTINGS_DEFINITIONS,
  SYSTEM_SETTINGS_PAGES,
  isSystemSettingId,
  mapSettingToApiUpdate,
  buildClearBody,
  buildCascadeSettingsData,
  buildSystemSettingsData,
} from '../../utils/dashboard/settings/index.js';
import { buildCascadePages } from '../../utils/dashboard/settings/settingsTopicPages.js';
import { handleSystemSettingUpdate } from './settingsSystemUpdate.js';

const logger = createLogger('admin-settings');

/**
 * Entity type for custom IDs
 * Uses hyphen separator to avoid conflicts with :: delimiter
 * CommandHandler uses alias mapping to route 'admin-settings' → 'admin'
 */
const ENTITY_TYPE = 'admin-settings';

/** The shared topic pages (admin tier includes the transcription toggle). */
const CASCADE_PAGES = buildCascadePages(VOICE_SETTINGS);

/**
 * Dashboard configuration: the shared topic pages followed by the owner-only
 * System topic pages, one command, one session. System settings carry
 * `plainDisplay` on their definitions, so the mixed dashboard renders cascade
 * status only where cascade semantics exist.
 */
export const ADMIN_SETTINGS_CONFIG: SettingsDashboardConfig = {
  level: 'global',
  entityType: ENTITY_TYPE,
  titlePrefix: 'Global',
  color: DISCORD_COLORS.BLURPLE,
  settings: [...CASCADE_PAGES.settings, ...SYSTEM_SETTINGS_DEFINITIONS],
  pages: [
    ...CASCADE_PAGES.pages.map(page => ({
      ...page,
      section: 'For everyone, unless they choose otherwise',
    })),
    ...SYSTEM_SETTINGS_PAGES,
  ],
  overviewDescription: 'Change how the bot works.',
  scopeNote: () =>
    "🌐 Applies to everyone, bot-wide. Character, channel, and each user's own settings override these.",
};

/**
 * Handle /admin settings command - shows interactive dashboard
 */
export async function handleSettings(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;

  logger.debug({ userId }, 'Opening dashboard');

  try {
    // Fetch BOTH bags: the cascade defaults and the system-settings bag (the
    // dashboard hosts the defaults topic pages and the system topic pages in
    // one session).
    const { ownerClient } = clientsFor(context.interaction);
    const settings = await fetchAdminSettings(ownerClient);

    if (settings === null) {
      // Genuine 404 only — infra failures throw to the catch below.
      await context.editReply({
        content: renderSpec(CATALOG.error.notFound('Admin settings')),
      });
      return;
    }

    const system = await ownerClient.getSystemSettings();
    if (!system.ok) {
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(new Error(system.error), 'system settings', {
            operation: 'read',
            failedAction: 'open the settings dashboard',
          })
        ),
      });
      return;
    }

    // Convert API responses to one dashboard data map (keys don't collide:
    // cascade ids vs registry ids are disjoint namespaces by construction)
    const data: SettingsData = {
      ...convertToSettingsData(settings),
      ...buildSystemSettingsData(system.data.systemSettings),
    };

    // Create and display the dashboard
    // Pass the underlying interaction since createSettingsDashboard expects ChatInputCommandInteraction
    // The bot's name is user-visible free text in a description: escape it like
    // every other name that reaches a dashboard render site.
    const botName = safeBotName(context.interaction.client.user?.username, 'this bot');
    await createSettingsDashboard(context.interaction, {
      config: ADMIN_SETTINGS_CONFIG,
      data,
      entityId: 'global',
      entityName: 'Global Settings',
      userId,
      descriptionNote: `Changes here stay on **${botName}**. They don't copy to any other copy of the bot.`,
    });

    logger.info({ userId }, 'Dashboard opened');
  } catch (error) {
    logger.error({ err: error }, 'Error opening dashboard');

    // Only respond if we haven't already (createSettingsDashboard may have replied)
    if (!context.interaction.replied) {
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(error, 'admin settings', {
            operation: 'read',
            failedAction: 'open the settings dashboard',
          })
        ),
      });
    }
  }
}

/**
 * Handle select menu interactions for admin settings
 */
export async function handleAdminSettingsSelectMenu(
  interaction: StringSelectMenuInteraction
): Promise<void> {
  if (!isSettingsInteraction(interaction.customId, ENTITY_TYPE)) {
    return;
  }

  await handleSettingsSelectMenu(interaction, ADMIN_SETTINGS_CONFIG);
}

/**
 * Handle button interactions for admin settings
 */
export async function handleAdminSettingsButton(interaction: ButtonInteraction): Promise<void> {
  if (!isSettingsInteraction(interaction.customId, ENTITY_TYPE)) {
    return;
  }

  await handleSettingsButton(
    interaction,
    ADMIN_SETTINGS_CONFIG,
    dispatchSettingUpdate,
    handleSettingsReset
  );
}

/**
 * Handle modal submissions for admin settings
 */
export async function handleAdminSettingsModal(interaction: ModalSubmitInteraction): Promise<void> {
  if (!isSettingsInteraction(interaction.customId, ENTITY_TYPE)) {
    return;
  }

  await handleSettingsModal(interaction, ADMIN_SETTINGS_CONFIG, dispatchSettingUpdate);
}

/**
 * Check if a custom ID belongs to admin settings dashboard
 */
export function isAdminSettingsInteraction(customId: string): boolean {
  return isSettingsInteraction(customId, ENTITY_TYPE);
}

/**
 * Fetch AdminSettings from API gateway
 */
async function fetchAdminSettings(
  ownerClient: OwnerClient
): Promise<GetAdminSettingsResponse | null> {
  const result = await ownerClient.getAdminSettings();
  // null ONLY on a genuine 404; infra failures throw so a transient blip
  // can't read as "settings missing" (nullOn404 contract).
  return nullOn404(result);
}

/**
 * Convert API response to dashboard SettingsData format.
 * Admin is the lowest tier — no resolve endpoint needed, uses hardcoded + local.
 */
function convertToSettingsData(settings: GetAdminSettingsResponse): SettingsData {
  const defaults = settings.configDefaults ?? null;
  return buildCascadeSettingsData(null, defaults, 'admin');
}

/**
 * Route a dashboard update to the right write path by settingId membership —
 * NOT by the session's current page, which a stale message row can contradict
 * (a page-2 button clicked while the session sits on page 5). The two id
 * namespaces are disjoint by construction; a system id that somehow reached
 * the cascade handler would fail clean ("Unknown setting").
 */
async function dispatchSettingUpdate(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  session: SettingsDashboardSession,
  settingId: string,
  newValue: unknown
): Promise<SettingUpdateResult> {
  return isSystemSettingId(settingId)
    ? handleSystemSettingUpdate(interaction, session, settingId, newValue)
    : handleSettingUpdate(interaction, session, settingId, newValue);
}

/**
 * Handle CASCADE setting updates from the dashboard.
 * Uses the /admin/settings/config-defaults sub-route which accepts
 * flat Partial<ConfigOverrides> — same body shape as all other tiers.
 */
async function handleSettingUpdate(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  session: SettingsDashboardSession,
  settingId: string,
  newValue: unknown
): Promise<SettingUpdateResult> {
  // Map setting ID to API body using shared utility
  const body = mapSettingToApiUpdate(settingId, newValue);
  if (body === null) {
    return { success: false, error: 'Unknown setting' };
  }
  return patchAdminDefaults(interaction, session, body, { settingId, newValue });
}

/**
 * The batch clear behind Reset page (admin has no Reset all): the listed
 * cascade settings' null mappings merged into ONE body, so each cleared key
 * falls back to the hardcoded default. A System setting id has no cascade
 * mapping, so a set naming one writes nothing (the System pages render no
 * Reset page).
 */
async function handleSettingsReset(
  interaction: ButtonInteraction,
  session: SettingsDashboardSession,
  settingIds: string[]
): Promise<SettingUpdateResult> {
  const body = buildClearBody(settingIds);
  if (body === null) {
    return { success: false, error: 'Unknown setting' };
  }
  return patchAdminDefaults(interaction, session, body, { settingIds });
}

/**
 * The cascade write path both handlers share: PATCH config-defaults, clear the
 * service-read cache, merge the refreshed values over the session map.
 * `logFields` names what was written.
 */
async function patchAdminDefaults(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  session: SettingsDashboardSession,
  body: Record<string, unknown>,
  logFields: Record<string, unknown>
): Promise<SettingUpdateResult> {
  const userId = interaction.user.id;

  logger.debug({ ...logFields, userId }, 'Updating setting');

  try {
    // Send update to admin config-defaults sub-route (flat body shape)
    const { ownerClient } = clientsFor(interaction);
    const result = await ownerClient.updateAdminSettings(body);

    if (!result.ok) {
      logger.warn({ ...logFields, error: result.error }, 'Update failed');
      return { success: false, error: result.error };
    }

    // Clear the service-read cache so VoiceMessageProcessor (and any other
    // service-side reader) picks up the new defaults promptly instead of
    // waiting out the 60s TTL.
    invalidateAdminSettingsCache();

    // Merge the refreshed cascade values over the session map — replacing it
    // outright would drop the System-page entries from the mixed dashboard.
    const newData: SettingsData = { ...session.data, ...convertToSettingsData(result.data) };
    logger.info({ ...logFields, userId }, 'Setting updated');
    return { success: true, newData };
  } catch (error) {
    logger.error({ err: error, ...logFields }, 'Error updating setting');
    return { success: false, error: 'unexpected error, please try again' };
  }
}
