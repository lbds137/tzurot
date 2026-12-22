/**
 * Settings Dashboard Module
 *
 * Provides interactive settings dashboards with button-based UIs.
 * Used by /admin settings, /channel context, and /character settings.
 */

// Types
export {
  type SettingsData,
  type SettingsDashboardSession,
  type SettingsDashboardConfig,
  type SettingUpdateHandler,
  type SettingUpdateResult,
  type SettingsResetHandler,
  isSettingsInteraction,
} from './types.js';

// Configuration — the two voice setting subsets are the only configuration
// exported here. Each dashboard builds its topic pages from settingsTopicPages.ts
// directly (buildCascadePages), so that builder is not re-exported.
export { VOICE_SETTINGS, VOICE_CASCADE_SETTINGS } from './settingsConfig.js';

// System-settings pages (registry-derived; owner-only System page group)
export {
  SYSTEM_SETTINGS_DEFINITIONS,
  SYSTEM_SETTINGS_PAGES,
  isSystemSettingId,
} from './systemSettingsConfig.js';

// Shared update logic
export { mapSettingToApiUpdate, buildClearBody } from './settingsUpdate.js';

// Shared data builder
export {
  buildCascadeSettingsData,
  buildFallbackSettingsData,
  buildSystemSettingsData,
  convertResolveDefaultsResponse,
} from './settingsDataBuilder.js';

// Dashboard Handler
export {
  createSettingsDashboard,
  handleSettingsSelectMenu,
  handleSettingsButton,
} from './SettingsDashboardHandler.js';
export { handleSettingsModal } from './settingsModalSubmit.js';

// Command Handler Factory — builds the 4-handler bundle (select/button/modal/guard)
// for entity-ID-based settings dashboards (character/overrides, character/settings,
// channel/settings). Collapses the ~19-line router pattern previously duplicated
// across each consumer.
export { createSettingsCommandHandlers } from './createSettingsCommandHandlers.js';
