/**
 * System Settings Registry
 *
 * Registry-first: every setting is a SYSTEM_SETTINGS_REGISTRY entry carrying its
 * validator bounds (mirroring the env schema it migrates from), dashboard
 * metadata, seed source, and liveness. The registry powers schema validation,
 * the boot seed pass, write-route validation, dashboard rendering, and the
 * slash setter — one place to add setting #N+1. Design:
 * docs/proposals/backlog/admin-runtime-settings.md.
 */

import {
  AUTO_ROUTER_MODEL,
  FREE_ROUTER_MODEL,
  MODEL_DEFAULTS,
  ROUTER_ALIAS_MODELS,
  ZAI_FREE_TIER_MODEL,
} from '../../constants/ai.js';
import { MULTI_TAG } from '../../constants/message.js';
import type { SystemSettings } from './systemSettings.js';
import { SYSTEM_SETTINGS_REGISTRY_OPERATIONS } from './systemSettingsRegistryOperations.js';
import {
  SEED_SOURCE_NEW,
  type OperationsRegistryKey,
  type SystemSettingGroup,
  type SystemSettingMeta,
  type SystemSettingsRegistry,
  type VisibleSystemSettingKey,
} from './systemSettingsRegistryTypes.js';

// Re-exported for existing consumers that import these from this module.
// SystemSettingControl/SystemSettingGroup/SystemSettingLiveness/SystemSettingModelMeta are NOT
// re-exported here — nothing imports them via this path (only from
// systemSettingsRegistryTypes.js), and a pure pass-through re-export with no
// consumer trips knip's unused-export check.
export { SEED_SOURCE_NEW, type SystemSettingMeta, type SystemSettingsRegistry };

const GROUP_EXTRACTION: SystemSettingGroup = 'extraction';
const GROUP_FAIR_SHARE: SystemSettingGroup = 'free-tier-fair-share';
const GROUP_ZAI: SystemSettingGroup = 'free-tier-zai';
/** The four fallback model floors. */
const GROUP_MODELS: SystemSettingGroup = 'models';
/** Numeric/behavioral ceilings: rate limit, sticker spend, multi-character cap. */
const GROUP_LIMITS: SystemSettingGroup = 'limits';
// GROUP_OPERATIONS and GROUP_MEMORY_ARCHIVE are declared in
// systemSettingsRegistryOperations.ts, which owns every entry in both groups.

/**
 * The core registry entries. The mapped type forces one entry per REMAINING
 * schema key (everything except `OperationsRegistryKey`) — adding a schema
 * field without a registry entry somewhere (here or in the operations
 * module) is a compile error.
 */
const SYSTEM_SETTINGS_REGISTRY_CORE: {
  readonly [K in Exclude<keyof SystemSettings, OperationsRegistryKey>]: SystemSettingMeta<K>;
} = {
  extractionEnabled: {
    key: 'extractionEnabled',
    label: 'Learn facts from chats',
    description: 'Saves facts about people and events from conversations, in the background.',
    group: GROUP_EXTRACTION,
    control: 'boolean',
    liveness: 'live',
    fallback: false,
    seedSource: 'EXTRACTION_ENABLED',
  },
  rosterBlurbEnabled: {
    key: 'rosterBlurbEnabled',
    label: 'Short character introductions',
    description:
      'Writes a short introduction for each character and shows it to the other characters. Off stops writing new ones and hides the saved ones.',
    group: GROUP_EXTRACTION,
    control: 'boolean',
    liveness: 'live',
    fallback: false,
    seedSource: SEED_SOURCE_NEW,
  },
  factsInPromptEnabled: {
    key: 'factsInPromptEnabled',
    label: 'Use learned facts in replies',
    description: 'Lets characters read the saved facts when they reply.',
    group: GROUP_EXTRACTION,
    control: 'boolean',
    liveness: 'live',
    fallback: false,
    seedSource: 'FACTS_IN_PROMPT_ENABLED',
  },
  extractionBatchThreshold: {
    key: 'extractionBatchThreshold',
    label: 'Memories before learning facts',
    description:
      'How many new memories a character stores in one channel before facts are pulled from them.',
    group: GROUP_EXTRACTION,
    control: 'integer',
    liveness: 'live',
    fallback: 6,
    seedSource: 'EXTRACTION_BATCH_THRESHOLD',
    min: 1,
    max: 50,
  },
  extractionModel: {
    key: 'extractionModel',
    label: 'Model for background work',
    description:
      'Does all background work, including facts and introductions. Run `pnpm eval:extraction` before changing it: the quality check is per model.',
    group: GROUP_EXTRACTION,
    control: 'model',
    liveness: 'live',
    fallback: MODEL_DEFAULTS.FACT_EXTRACTION,
    seedSource: 'EXTRACTION_MODEL',
    model: {
      slot: 'text',
      aliasAllowlist: [],
      freeRouteOnly: false,
      catalogFailMode: 'open',
    },
  },
  extractionProvider: {
    key: 'extractionProvider',
    label: 'Provider for background work',
    description:
      'Who bills all background work. z.ai needs ZAI_CODING_API_KEY on both ai-worker and api-gateway.',
    group: GROUP_EXTRACTION,
    control: 'enum',
    liveness: 'live',
    fallback: 'openrouter',
    seedSource: 'EXTRACTION_PROVIDER',
    choices: ['openrouter', 'zai-coding'],
  },
  freeTierGlobalDailyBudget: {
    key: 'freeTierGlobalDailyBudget',
    label: 'Free requests per day',
    description:
      'For all guests together, plus anyone whose own credit ran out. z.ai guest requests are counted separately.',
    group: GROUP_FAIR_SHARE,
    control: 'integer',
    liveness: 'live',
    fallback: 1000,
    seedSource: 'FREE_TIER_GLOBAL_DAILY_BUDGET',
    min: 1,
  },
  freeTierWindowMinutes: {
    key: 'freeTierWindowMinutes',
    label: 'Free use: time window (minutes)',
    description: 'The limits per person below count requests inside this window.',
    group: GROUP_FAIR_SHARE,
    control: 'integer',
    liveness: 'live',
    fallback: 60,
    seedSource: 'FREE_TIER_WINDOW_MINUTES',
    min: 1,
    max: 1440,
  },
  freeTierMinPerWindow: {
    key: 'freeTierMinPerWindow',
    label: 'Free use: least per person',
    description: 'Everyone gets at least this many per window while the daily total lasts.',
    group: GROUP_FAIR_SHARE,
    control: 'integer',
    liveness: 'live',
    fallback: 5,
    seedSource: 'FREE_TIER_MIN_PER_WINDOW',
    min: 1,
  },
  freeTierMaxPerWindow: {
    key: 'freeTierMaxPerWindow',
    label: 'Free use: most per person',
    description: 'Nobody gets more than this per window, even when nobody else is asking.',
    group: GROUP_FAIR_SHARE,
    control: 'integer',
    liveness: 'live',
    fallback: 30,
    seedSource: 'FREE_TIER_MAX_PER_WINDOW',
    min: 1,
  },
  zaiFreeTierEnabled: {
    key: 'zaiFreeTierEnabled',
    label: 'Share z.ai with guests',
    // Interpolated, not spelled out: this string renders verbatim into the
    // /admin settings embed, so it must name whatever the piggyback constant
    // currently holds — a hand-written id drifts the moment it moves.
    description: `Lets guests use ${ZAI_FREE_TIER_MODEL} through the bot's own z.ai plan.`,
    group: GROUP_ZAI,
    control: 'boolean',
    liveness: 'live',
    fallback: false,
    seedSource: 'ZAI_FREE_TIER_ENABLED',
  },
  stickerVisionEnabled: {
    key: 'stickerVisionEnabled',
    label: 'Look at stickers',
    description: 'Describes a sticker once so characters know what it shows. The bot pays for it.',
    group: GROUP_LIMITS,
    control: 'boolean',
    liveness: 'live',
    // Defaults ON: the feature is the point, and the spend it authorizes is
    // bounded by the number of DISTINCT stickers ever seen rather than by
    // traffic — each one is described once and cached under its immutable
    // snowflake. The switch exists to stop a surprising warmup burst, not
    // because the steady state is expensive.
    fallback: true,
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
  },
  zaiHeadroomPercent: {
    key: 'zaiHeadroomPercent',
    label: 'Stop guests at this % of the z.ai plan',
    description: "Guests lose z.ai once the fuller of the plan's usage windows reaches this.",
    group: GROUP_ZAI,
    control: 'integer',
    liveness: 'live',
    fallback: 90,
    seedSource: 'ZAI_FREE_TIER_HEADROOM_PERCENT',
    min: 1,
    max: 99,
  },
  zaiGlobalDailyBudget: {
    key: 'zaiGlobalDailyBudget',
    label: 'z.ai guest requests per day',
    description: 'For all guests together.',
    group: GROUP_ZAI,
    control: 'integer',
    liveness: 'live',
    fallback: 1000,
    seedSource: 'ZAI_FREE_TIER_GLOBAL_DAILY_BUDGET',
    min: 1,
  },
  publicRateLimitPerMin: {
    key: 'publicRateLimitPerMin',
    label: 'Public API requests per minute',
    description: 'For each IP address.',
    group: GROUP_LIMITS,
    control: 'integer',
    liveness: 'live',
    fallback: 60,
    seedSource: 'PUBLIC_RATE_LIMIT_PER_MIN',
    min: 1,
  },
  multiTagMaxCharacters: {
    key: 'multiTagMaxCharacters',
    label: 'Characters per message',
    description:
      'How many characters can answer one message. Extra tagged characters are skipped, with a notice. Also caps the random pick for `/chime-in tag:`. `/random` always picks one.',
    group: GROUP_LIMITS,
    control: 'integer',
    liveness: 'live',
    // The in-code constant IS the floor here — bot-client falls back to it
    // whenever the gateway read fails or the key is absent, so registry and
    // code cannot disagree about the default.
    fallback: MULTI_TAG.MAX_TAGS,
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
    min: 1,
    // The mention parser's MAX_POTENTIAL_MENTIONS position-scan bound sits at
    // this same value — raising this ceiling past 10 makes that the binding
    // cap, so raise both together (personalityMentionParser.ts).
    max: 10,
  },
  fallbackTextModel: {
    key: 'fallbackTextModel',
    label: 'Backup text model (paid)',
    description: 'Used when every other choice has failed. Pick something dependable.',
    group: GROUP_MODELS,
    control: 'model',
    liveness: 'live',
    fallback: AUTO_ROUTER_MODEL,
    seedSource: 'DEFAULT_AI_MODEL',
    model: {
      slot: 'text',
      aliasAllowlist: ROUTER_ALIAS_MODELS,
      freeRouteOnly: false,
      catalogFailMode: 'closed',
    },
  },
  fallbackVisionModel: {
    key: 'fallbackVisionModel',
    label: 'Backup image model (paid)',
    description: 'Same, for messages with images. Must accept images.',
    group: GROUP_MODELS,
    control: 'model',
    liveness: 'live',
    fallback: AUTO_ROUTER_MODEL,
    seedSource: 'VISION_FALLBACK_MODEL',
    model: {
      slot: 'vision',
      aliasAllowlist: ROUTER_ALIAS_MODELS,
      freeRouteOnly: false,
      catalogFailMode: 'closed',
    },
  },
  fallbackTextModelFree: {
    key: 'fallbackTextModelFree',
    label: 'Backup text model (free)',
    description:
      "The last resort for free requests, when the free default preset is missing, isn't free, or has failed. Free models only.",
    group: GROUP_MODELS,
    control: 'model',
    liveness: 'live',
    fallback: FREE_ROUTER_MODEL,
    seedSource: 'FREE_ROUTER_MODEL (constant; formerly aliased as GUEST_MODE.DEFAULT_MODEL)',
    model: {
      slot: 'text',
      aliasAllowlist: [FREE_ROUTER_MODEL],
      freeRouteOnly: true,
      catalogFailMode: 'closed',
    },
  },
  fallbackVisionModelFree: {
    key: 'fallbackVisionModelFree',
    label: 'Backup image model (free)',
    description:
      'The same last resort, for messages with images. Free models only; pick one that accepts images.',
    group: GROUP_MODELS,
    control: 'model',
    liveness: 'live',
    fallback: FREE_ROUTER_MODEL,
    seedSource:
      'FREE_ROUTER_MODEL (constant; formerly aliased as MODEL_DEFAULTS.VISION_FALLBACK_FREE)',
    model: {
      slot: 'vision',
      aliasAllowlist: [FREE_ROUTER_MODEL],
      freeRouteOnly: true,
      catalogFailMode: 'closed',
    },
  },
};

/**
 * The full registry: core entries above, plus the `operations` and
 * `memory-archive` group entries split into their own module purely to stay
 * under the `max-lines` limit (see that module's header comment).
 */
export const SYSTEM_SETTINGS_REGISTRY: SystemSettingsRegistry = {
  ...SYSTEM_SETTINGS_REGISTRY_CORE,
  ...SYSTEM_SETTINGS_REGISTRY_OPERATIONS,
};

/** Every settings key, registry-derived (registry completeness is compile-checked). */
export const SYSTEM_SETTINGS_KEYS = Object.keys(
  SYSTEM_SETTINGS_REGISTRY
) as readonly (keyof SystemSettings)[];

/** The keys settings surfaces may list or accept: every non-'internal' control. */
export const VISIBLE_SYSTEM_SETTINGS_KEYS: readonly VisibleSystemSettingKey[] =
  SYSTEM_SETTINGS_KEYS.filter(
    (key): key is VisibleSystemSettingKey => SYSTEM_SETTINGS_REGISTRY[key].control !== 'internal'
  );

/**
 * The in-code floor beneath the floor: the full resolved bag served before the
 * seed pass has ever run (fresh DB, PGLite tests).
 */
export const SYSTEM_SETTINGS_FALLBACKS: SystemSettings = Object.fromEntries(
  SYSTEM_SETTINGS_KEYS.map(key => [key, SYSTEM_SETTINGS_REGISTRY[key].fallback])
) as SystemSettings;

/**
 * Build the boot-seed bag (the registry fallback set). Called once per
 * api-gateway boot by the race-safe seed pass (insert-if-absent per key — an
 * admin's explicit write is never clobbered).
 */
export function buildSystemSettingsSeed(): SystemSettings {
  // With the env vars deleted, the seed IS the fallback set:
  // existing environments already carry env-derived values in their bag (the
  // seed never clobbers present keys), and fresh environments start from the
  // registry constants. The four floors seed router aliases per owner
  // directives 7/8 — encoded in their fallback constants.
  return { ...SYSTEM_SETTINGS_FALLBACKS };
}
