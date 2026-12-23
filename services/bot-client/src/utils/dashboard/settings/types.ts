/**
 * Settings Dashboard Types
 *
 * Type definitions for the interactive settings dashboard pattern.
 * Used by /admin settings, /channel context, /character settings, and /settings defaults commands.
 */

import type { ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { ConfigOverrideSource } from '@tzurot/common-types/schemas/api/configOverrides';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { compactEntityId, expandEntityId } from './settingsEntityIdCodec.js';

/**
 * Setting type determines the UI pattern used
 */
export enum SettingType {
  /** Boolean with use-the-default/on/off - uses 3 buttons */
  TRI_STATE = 'tri_state',
  /** Numeric value with optional use-the-default - uses modal */
  NUMERIC = 'numeric',
  /** Duration string with optional use-the-default/off - uses modal */
  DURATION = 'duration',
  /** Enum with predefined choices - uses buttons like tri-state */
  ENUM = 'enum',
  /** Two-state boolean (On/Off, no default/inherit) - system settings, uses 2 buttons */
  BOOLEAN = 'boolean',
  /** Free-text string (model ids etc.) - uses modal, validated server-side */
  TEXT = 'text',
  /**
   * Comma-separated slug list - uses modal, parsed to a string[]. An empty
   * list is a meaningful value ("no slugs") rather than "unset" — unlike
   * TEXT, empty modal input is accepted and clears the list.
   */
  LIST = 'list',
}

/**
 * Source of a resolved setting value.
 * 1:1 alias for ConfigOverrideSource — preserves full cascade tier information.
 */
export type SettingSource = ConfigOverrideSource;

/** Common fields shared by all setting types */
interface BaseSettingFields {
  /** Unique setting ID */
  id: string;
  /** Display label */
  label: string;
  /** Emoji for the setting */
  emoji: string;
  /** Description shown in drill-down view */
  description: string;
  /** For numeric: min value */
  min?: number;
  /** For numeric: max value */
  max?: number;
  /** For numeric/duration/text: placeholder hint */
  placeholder?: string;
  /** For NUMERIC: what to display when the resolved value is null (a terminal
   * null whose meaning is field-specific, e.g. "follow another setting"). */
  nullDisplay?: string;
  /** Help text for the modal */
  helpText?: string;
  /** For text: modal input max length (defaults per type in SettingsModalFactory) */
  maxLength?: number;
  /**
   * Render this setting without cascade semantics (no override/inherit status,
   * no parent value, no use-the-default affordances). Intrinsic to settings from a
   * NON-CASCADING bag (system settings) — the property rides the definition so
   * a mixed dashboard can host both universes.
   */
  plainDisplay?: boolean;
  /**
   * For ENUM settings whose value can fail to load: shown in place of the value
   * when the session has none for this setting, and the drill-down then renders
   * no set buttons.
   */
  missingDisplay?: string;
  /**
   * For TRI_STATE settings at tiers where enabling is disallowed: omits the
   * Enable button (rendering Use the default and Disable only) and rejects `:true` button
   * interactions before invoking the update handler.
   */
  disableOnly?: boolean;
}

/** Enum setting — choices is required */
interface EnumSettingDefinition extends BaseSettingFields {
  type: SettingType.ENUM;
  choices: {
    value: string;
    label: string;
    emoji: string;
    /**
     * What this choice does for the reader. The drill-down prints one line per
     * choice that has one; a choice without it prints no line.
     */
    description?: string;
  }[];
}

/** Non-enum setting — choices must not be provided */
interface StandardSettingDefinition extends BaseSettingFields {
  type:
    | SettingType.TRI_STATE
    | SettingType.NUMERIC
    | SettingType.DURATION
    | SettingType.BOOLEAN
    | SettingType.TEXT
    | SettingType.LIST;
  choices?: never;
}

/**
 * A single setting definition.
 * Discriminated union: ENUM settings require choices; other types forbid them.
 */
export type SettingDefinition = EnumSettingDefinition | StandardSettingDefinition;

/**
 * Current value of a setting with source tracking
 */
export interface SettingValue<T = unknown> {
  /** The local value at this level (null = auto/inherit) */
  localValue: T | null;
  /** True when this tier stores an override for the field — distinguishes a
   * stored null (explicit OFF on null-terminal fields) from "not set here". */
  hasLocalOverride: boolean;
  /** The effective/resolved value after inheritance */
  effectiveValue: T;
  /** Where the effective value came from */
  source: SettingSource;
  /** What this field would resolve to if THIS tier's override were removed. */
  parentValue: T;
  /** For a plain setting: the line saying why the value is what it is, shown
   * where a cascade setting shows its status. Absent = no line. */
  decidedText?: string;
}

/**
 * All settings values for the dashboard — a keyed map so one dashboard can
 * carry settings from any universe (cascade config overrides, system settings).
 * The cascade data builders keep key-completeness internally by constructing
 * over `CONFIG_FIELDS` as `Record<keyof ConfigOverrides, …>`; the dashboard
 * machinery reads dynamically and never relied on closed keys.
 */
export type SettingsData = Record<string, SettingValue<unknown>>;

/**
 * Dashboard level determines which entity we're editing.
 * - 'global': Admin settings (bot owner)
 * - 'channel': Channel-level overrides (moderators)
 * - 'personality': The character's own settings, edited by its creator
 * - 'user-default': User's global defaults (any user)
 * - 'user-personality': One user's overrides for one character
 */
export type DashboardLevel =
  'global' | 'channel' | 'personality' | 'user-default' | 'user-personality';

/**
 * Dashboard view state
 */
export enum DashboardView {
  /** Overview showing all settings (the current topic page on paged configs) */
  OVERVIEW = 'overview',
  /** Drill-down view for a specific setting */
  SETTING = 'setting',
  /**
   * Index (hub) of a paged dashboard: every page by label plus a jump select.
   * Navigation only — no setting values render here.
   */
  INDEX = 'index',
}

/**
 * Dashboard session state
 */
export interface SettingsDashboardSession {
  /** Dashboard level */
  level: DashboardLevel;
  /**
   * Entity ID (channel ID, personality UUID, user ID, or 'global') — the
   * canonical value, never the compacted customId segment
   */
  entityId: string;
  /** Display name for the entity */
  entityName: string;
  /**
   * The character's slug, set when a character dashboard opens. Absent on other
   * dashboards and on sessions written before the field existed.
   */
  entitySlug?: string;
  /** Current settings data */
  data: SettingsData;
  /** Current view */
  view: DashboardView;
  /** If in setting view, which setting */
  activeSetting?: string;
  /**
   * Current topic page (paged configs only). Readers clamp via
   * `clampPage(config, session.page)` — pre-page sessions rehydrate without the
   * field (degrade to page 0), and a shrunk page list after a deploy must not
   * point past the end of the list.
   */
  page?: number;
  /**
   * The last modal input rejected by validation, kept so the Try-again button
   * can re-open the modal prefilled (design-system D15: never lose typed
   * input to a validation error). Cleared on the next successful update.
   */
  lastRejectedInput?: { settingId: string; value: string };
  /**
   * Per-invocation note set when the dashboard opens (e.g. channel settings
   * in a channel with no activated character, or the open-time Model preset
   * line). The interaction routers re-render with the BASE config, so a note
   * carried only on an open-time config copy would vanish on the first
   * interaction; every render combines this with `config.descriptionNote`.
   */
  descriptionNote?: string;
  /**
   * The bot's username when the dashboard opened. Rides the session for the
   * same reason `descriptionNote` does: re-renders read it back. Absent on
   * sessions written before the field existed, so readers need a fallback.
   */
  botName?: string;
  /** User ID who owns this session */
  userId: string;
  /** Message ID of the dashboard */
  messageId: string;
  /** Channel ID where dashboard is displayed */
  channelId: string;
  /** Timestamp of last activity */
  lastActivityAt: Date;
}

/**
 * One topic page of a paged dashboard. Pages reference SUBSETS of the
 * config's authoritative flat `settings` list by id — a single source of
 * setting definitions, so page composition can never drift from the
 * definitions themselves.
 */
export interface SettingsPage {
  /**
   * Stable page id — never shown as visible text, but IS the index jump
   * select's option value, resolved back to a page position at click time
   * by `handleJumpSelect`.
   */
  id: string;
  /** Page label — rendered in the overview title, and as the page's line on the home page */
  label: string;
  /**
   * Emoji shown before the label on the home page and in the overview title.
   * A page without one renders its label alone.
   */
  emoji?: string;
  /**
   * Heading the home page prints above this page when it starts a new group
   * (the previous page's section differs). Only set on admin pages; a
   * dashboard whose pages carry no section prints no headings.
   */
  section?: string;
  /**
   * A paragraph the overview prints under its description while this page is
   * open. It states the page's scope: on this page it replaces the config's
   * `scopeNote` and `descriptionNote`.
   */
  note?: string;
  /** Ids of the settings shown on this page (must exist in config.settings) */
  settingIds: string[];
}

/**
 * Configuration for a settings dashboard
 */
export interface SettingsDashboardConfig {
  /** Dashboard level */
  level: DashboardLevel;
  /** Entity type for custom IDs */
  entityType: string;
  /** Title prefix (e.g., "Global", "Channel", "Personality") */
  titlePrefix: string;
  /** Color for the embed */
  color: number;
  /** Available settings — the authoritative flat list (pages reference subsets) */
  settings: SettingDefinition[];
  /**
   * Topic pages. When present, the overview shows the home page (one line per
   * topic) until a topic is opened; a topic page has a Back button to the home
   * page and no Close button (native dismiss suffices on ephemeral dashboards).
   * When absent, the dashboard renders flat, with no pages and no home page.
   */
  pages?: SettingsPage[];
  /**
   * How value status renders: 'cascade' (default) shows override/inherit
   * status + parent values; 'plain' shows just the value — for non-cascading
   * bags (system settings) where override semantics would be false.
   */
  statusDisplay?: 'cascade' | 'plain';
  /**
   * Overview embed description. Defaults to the legacy extended-context copy
   * when absent (flat cascade dashboards).
   */
  overviewDescription?: string;
  /** Optional note appended to the overview embed description */
  descriptionNote?: string;
  /**
   * States who this tier's settings affect and which tier overrides them.
   * Rendered on its own line in the overview embed. Required so a new
   * dashboard cannot omit the scope statement. A page with its own `note`
   * replaces it on that page. Receives the session's `entityName`; configs that
   * don't need it ignore the parameter.
   */
  scopeNote: (entityName: string) => string;
  /**
   * Opt-in Reset all on the home page: one confirmed save returns every
   * default-capable setting this dashboard shows to the default. Only dashboards whose
   * scope holds the user's own overrides opt in (the admin hub does not).
   * Reset page needs no opt-in: every page whose settings are all
   * default-capable renders it (`settingsResetScope.isResettablePage`).
   */
  resetAll?: boolean;
  /**
   * Read a scope-less 'reset' / 'reset-confirm' customId as Reset all. Set
   * only on the dashboard whose messages rendered the pre-scope, whole-
   * dashboard reset button, so such a message still resolves; on every other
   * dashboard a scope-less reset gets the out-of-date notice.
   */
  legacyBareResetMeansAll?: boolean;
}

/**
 * Result of updating a setting
 */
export interface SettingUpdateResult {
  success: boolean;
  error?: string;
  newData?: SettingsData;
}

/**
 * Handler for setting updates
 */
export type SettingUpdateHandler = (
  interaction: ButtonInteraction | ModalSubmitInteraction,
  session: SettingsDashboardSession,
  settingId: string,
  newValue: unknown
) => Promise<SettingUpdateResult>;

/**
 * Batch clear behind Reset page and Reset all: returns every listed setting to
 * the default at this dashboard's tier in ONE write, then returns the FRESH dashboard
 * data for the re-render — same result contract as SettingUpdateHandler. Each
 * dashboard builds it from the same write path as its SettingUpdateHandler, so
 * the path's guards and side effects run once for the whole set.
 */
export type SettingsResetHandler = (
  interaction: ButtonInteraction,
  session: SettingsDashboardSession,
  settingIds: string[]
) => Promise<SettingUpdateResult>;

/**
 * Does this setting render plain (no cascade semantics)? True when the
 * DEFINITION declares it (a non-cascading setting stays plain on a mixed
 * dashboard) or the whole config does.
 */
export function isPlainSetting(
  config: SettingsDashboardConfig,
  setting: SettingDefinition
): boolean {
  return setting.plainDisplay === true || config.statusDisplay === 'plain';
}

/**
 * Clamp a session page index against the config's page list. Handles the two
 * stale-session shapes: a pre-page session (undefined → 0) and a page index
 * beyond a SHRUNK page list after a deploy (would point past the last page).
 */
export function clampPage(config: SettingsDashboardConfig, page: number | undefined): number {
  const pageCount = config.pages?.length ?? 0;
  if (pageCount === 0) {
    return 0;
  }
  return Math.min(Math.max(page ?? 0, 0), pageCount - 1);
}

/**
 * The settings visible on the given page — or the full flat list for an
 * unpaged config. Page entries reference the authoritative `config.settings`
 * by id; ids that no longer resolve are skipped (stale page composition after
 * a definition rename degrades to a shorter page, not a crash).
 */
export function getPageSettings(
  config: SettingsDashboardConfig,
  page: number
): SettingDefinition[] {
  if (config.pages === undefined || config.pages.length === 0) {
    return config.settings;
  }
  const currentPage = config.pages[clampPage(config, page)];
  return currentPage.settingIds
    .map(id => config.settings.find(setting => setting.id === id))
    .filter((setting): setting is SettingDefinition => setting !== undefined);
}

/**
 * Custom ID delimiter for settings dashboard
 */
const SETTINGS_CUSTOM_ID_DELIMITER = '::';

/**
 * Build a custom ID for settings dashboard interactions. A lowercase UUID
 * entityId is compacted (`compactEntityId`) so the id fits Discord's 100-char
 * customId cap; `parseSettingsCustomId` restores the canonical UUID. Throws
 * when the joined id still exceeds `DISCORD_LIMITS.CUSTOM_ID_MAX_LENGTH`.
 */
export function buildSettingsCustomId(
  entityType: string,
  action: string,
  entityId: string,
  extra?: string
): string {
  const parts = [entityType, action, compactEntityId(entityId)];
  if (extra !== undefined) {
    parts.push(extra);
  }
  const customId = parts.join(SETTINGS_CUSTOM_ID_DELIMITER);
  // Discord rejects a custom id over the cap at send time; failing here names the action.
  if (customId.length > DISCORD_LIMITS.CUSTOM_ID_MAX_LENGTH) {
    throw new Error(
      `customId for ${entityType}${SETTINGS_CUSTOM_ID_DELIMITER}${action} is ${customId.length} chars (max ${DISCORD_LIMITS.CUSTOM_ID_MAX_LENGTH})`
    );
  }
  return customId;
}

/**
 * Parse a settings dashboard custom ID
 *
 * Format: {entityType}::{action}::{entitySegment}[::{extra}]
 * Example: 'admin-settings::select::global' or 'admin-settings::set::global::enabled:true'
 *
 * The entity segment is the entityId as `buildSettingsCustomId` wrote it: a
 * UUID entity appears compacted (`~` + 22 base64url chars), anything else
 * raw. For any id the builder wrote, the returned `entityId` is the canonical
 * value: the compacted form expands to the lowercase dashed UUID, a raw segment
 * (including a raw UUID from a message rendered before compaction) passes
 * through unchanged — so session lookups keyed by the canonical id still hit
 * (settingsEntityIdCodec.test.ts round-trips each producer's shape). A
 * malformed `~` segment also passes through raw, and its session lookup misses.
 *
 * Note: entityType should NOT contain '::' delimiter to ensure correct parsing.
 * Use hyphens for compound types (e.g., 'admin-settings' not 'admin::settings').
 */
export function parseSettingsCustomId(customId: string): {
  entityType: string;
  action: string;
  entityId: string;
  extra?: string;
} | null {
  const parts = customId.split(SETTINGS_CUSTOM_ID_DELIMITER);
  if (parts.length < 3) {
    return null;
  }

  // Use destructuring with rest to preserve extra segments
  const [entityType, action, entitySegment, ...rest] = parts;

  return {
    entityType,
    action,
    entityId: expandEntityId(entitySegment),
    // Re-join extra segments in case they contain the delimiter
    extra: rest.length > 0 ? rest.join(SETTINGS_CUSTOM_ID_DELIMITER) : undefined,
  };
}

/**
 * Check if a custom ID belongs to a settings dashboard
 */
export function isSettingsInteraction(customId: string, entityType: string): boolean {
  return customId.startsWith(`${entityType}${SETTINGS_CUSTOM_ID_DELIMITER}`);
}
