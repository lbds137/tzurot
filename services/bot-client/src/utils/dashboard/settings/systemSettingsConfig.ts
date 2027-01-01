/**
 * System-settings dashboard definitions — DERIVED from SYSTEM_SETTINGS_REGISTRY
 * (labels, descriptions, choices, bounds all come from the registry).
 * A new registry key must also be placed on a page in `SYSTEM_PAGE_OF`; typecheck
 * fails until it is.
 *
 * These render as the four owner-only System topic pages inside `/admin settings`,
 * in plain display mode — the bag is non-cascading, so no default/inherit
 * affordances exist anywhere on these pages.
 */

import {
  SYSTEM_SETTINGS_REGISTRY,
  VISIBLE_SYSTEM_SETTINGS_KEYS,
  type SystemSettingMeta,
} from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import type { VisibleSystemSettingKey } from '@tzurot/common-types/schemas/api/systemSettingsRegistryTypes';
import { ENTITY_EMOJI } from '@tzurot/common-types/constants/uxVocabulary';
import { SettingType, type SettingDefinition, type SettingsPage } from './types.js';

/** The four System topic pages (admin dashboard only). */
export type SystemPageId = 'sys-memory' | 'sys-models' | 'sys-limits' | 'sys-safety';

const SYS_MEMORY: SystemPageId = 'sys-memory';
const SYS_MODELS: SystemPageId = 'sys-models';
const SYS_LIMITS: SystemPageId = 'sys-limits';
const SYS_SAFETY: SystemPageId = 'sys-safety';

/**
 * Which System page each setting sits on. Keys are inserted in page order, so
 * a page's settings list in table order. The `satisfies` makes a new registry
 * key fail typecheck until it is placed on a page.
 */
const SYSTEM_PAGE_OF = {
  extractionEnabled: SYS_MEMORY,
  rosterBlurbEnabled: SYS_MEMORY,
  factsInPromptEnabled: SYS_MEMORY,
  extractionBatchThreshold: SYS_MEMORY,
  archiveSplitRenderPersonalities: SYS_MEMORY,
  archiveSummaryEnqueueEnabled: SYS_MEMORY,
  archiveSummaryModelEnabled: SYS_MEMORY,
  archiveSummaryDailyCap: SYS_MEMORY,
  archivePromotionEnabled: SYS_MEMORY,
  archivePromotionOptOutPersonalities: SYS_MEMORY,
  recentDaysDigestEnabled: SYS_MEMORY,
  recentDaysDigestForEveryone: SYS_MEMORY,
  recentDaysDigestPersonalities: SYS_MEMORY,
  extractionModel: SYS_MODELS,
  extractionProvider: SYS_MODELS,
  fallbackTextModel: SYS_MODELS,
  fallbackVisionModel: SYS_MODELS,
  fallbackTextModelFree: SYS_MODELS,
  fallbackVisionModelFree: SYS_MODELS,
  freeTierGlobalDailyBudget: SYS_LIMITS,
  freeTierWindowMinutes: SYS_LIMITS,
  freeTierMinPerWindow: SYS_LIMITS,
  freeTierMaxPerWindow: SYS_LIMITS,
  zaiFreeTierEnabled: SYS_LIMITS,
  zaiHeadroomPercent: SYS_LIMITS,
  zaiGlobalDailyBudget: SYS_LIMITS,
  publicRateLimitPerMin: SYS_LIMITS,
  multiTagMaxCharacters: SYS_LIMITS,
  stickerVisionEnabled: SYS_LIMITS,
  emojiVisionEnabled: SYS_LIMITS,
  nightlySyncEnabled: SYS_SAFETY,
  nightlySyncHourUtc: SYS_SAFETY,
  realMessagesEnabled: SYS_SAFETY,
  headerSpoofNeutralizeEnabled: SYS_SAFETY,
} satisfies Record<VisibleSystemSettingKey, SystemPageId>;

/** Page order, emoji and label for the System pages. */
const SYSTEM_PAGE_META: { id: SystemPageId; emoji: string; label: string }[] = [
  { id: 'sys-memory', emoji: '🛠️', label: 'Automatic memory work' },
  { id: 'sys-models', emoji: ENTITY_EMOJI.model, label: 'Models' },
  { id: 'sys-limits', emoji: '🎟️', label: 'Limits and free use' },
  { id: 'sys-safety', emoji: '🔒', label: 'Safety and sync' },
];

/** Overview-field emoji per setting (display polish only). */
const SYSTEM_SETTING_EMOJI: Record<string, string> = {
  extractionEnabled: '🧠',
  factsInPromptEnabled: '📋',
  rosterBlurbEnabled: '🪪',
  extractionBatchThreshold: '📦',
  extractionModel: '🤖',
  extractionProvider: '🔀',
  freeTierGlobalDailyBudget: '🥧',
  freeTierWindowMinutes: '⏱️',
  freeTierMinPerWindow: '⬇️',
  freeTierMaxPerWindow: '⬆️',
  zaiFreeTierEnabled: '🎟️',
  zaiHeadroomPercent: '🌡️',
  zaiGlobalDailyBudget: '📊',
  publicRateLimitPerMin: '🚦',
  multiTagMaxCharacters: '👥',
  fallbackTextModel: '🛟',
  fallbackVisionModel: '👁️',
  fallbackTextModelFree: '🆓',
  fallbackVisionModelFree: '🖼️',
  stickerVisionEnabled: '🏷️',
  emojiVisionEnabled: '😀',
  nightlySyncEnabled: '🌙',
  nightlySyncHourUtc: '🕒',
  realMessagesEnabled: '💬',
  headerSpoofNeutralizeEnabled: '🛡️',
  archiveSplitRenderPersonalities: '🧩',
  archiveSummaryEnqueueEnabled: '📥',
  archiveSummaryModelEnabled: '✍️',
  archiveSummaryDailyCap: '🧾',
  archivePromotionEnabled: '🎚️',
  archivePromotionOptOutPersonalities: '🚫',
  recentDaysDigestEnabled: '📆',
  recentDaysDigestForEveryone: '🌐',
  recentDaysDigestPersonalities: '🗂️',
};

/** Human labels for enum choice values (fall back to the raw value). */
const ENUM_CHOICE_LABELS: Record<string, string> = {
  openrouter: 'OpenRouter',
  'zai-coding': 'z.ai Coding',
};

/** Model-field help text derived from the entry's validation rules. */
function modelHelpText(meta: SystemSettingMeta): string {
  const rules: string[] = [];
  if (meta.model?.freeRouteOnly === true) {
    rules.push('free-route models only (billing firewall)');
  }
  rules.push(
    meta.model?.catalogFailMode === 'closed'
      ? 'must be catalog-verifiable (fails closed when the catalog is unavailable)'
      : 'catalog-checked (warns when the catalog is unavailable)'
  );
  if (meta.model !== undefined && meta.model.aliasAllowlist.length > 0) {
    rules.push(`router aliases accepted: ${meta.model.aliasAllowlist.join(', ')}`);
  }
  return `Validated on save: ${rules.join('; ')}.`;
}

/** Map one registry entry to a dashboard setting definition. */
function toSettingDefinition(meta: SystemSettingMeta): SettingDefinition {
  const base = {
    id: meta.key,
    label: meta.label,
    emoji: SYSTEM_SETTING_EMOJI[meta.key] ?? '⚙️',
    description: meta.description,
    // Non-cascading bag: no override/inherit status, no default affordances —
    // rides the DEFINITION so the mixed admin dashboard renders these plain
    // while its cascade pages keep full status display.
    plainDisplay: true,
  };

  switch (meta.control) {
    case 'boolean':
      return { ...base, type: SettingType.BOOLEAN };
    case 'integer':
      return {
        ...base,
        type: SettingType.NUMERIC,
        min: meta.min ?? 1,
        // Always explicit: the modal parser defaults an absent max to 100,
        // which would wrongly reject large budget values.
        max: meta.max ?? Number.MAX_SAFE_INTEGER,
        placeholder:
          meta.max !== undefined ? `${meta.min ?? 1}–${meta.max}` : `min ${meta.min ?? 1}`,
      };
    case 'enum':
      return {
        ...base,
        type: SettingType.ENUM,
        choices: (meta.choices ?? []).map(value => ({
          value,
          label: ENUM_CHOICE_LABELS[value] ?? value,
          emoji: '🔧',
        })),
      };
    case 'model':
      return {
        ...base,
        type: SettingType.TEXT,
        placeholder: 'provider/model-id',
        helpText: modelHelpText(meta),
      };
    case 'list':
      return {
        ...base,
        type: SettingType.LIST,
        placeholder: 'slug-one, slug-two',
        helpText:
          'Comma-separated list of personality slugs. What an empty list means is stated in the description above — it differs per setting.',
      };
    case 'internal':
      // Unreachable: definitions derive from the visible keys only.
      throw new Error(`Setting ${meta.key} is internal and has no dashboard definition`);
  }
}

/** Every visible system setting as a dashboard definition, in registry order. */
export const SYSTEM_SETTINGS_DEFINITIONS: SettingDefinition[] = VISIBLE_SYSTEM_SETTINGS_KEYS.map(
  key => toSettingDefinition(SYSTEM_SETTINGS_REGISTRY[key])
);

/**
 * The four System topic pages, in fixed order. Each carries the settings the
 * per-key map places on it, in that map's order. Every page sits under the
 * "Running the bot" section on the admin home page.
 */
export const SYSTEM_SETTINGS_PAGES: SettingsPage[] = SYSTEM_PAGE_META.map(page => ({
  id: page.id,
  label: page.label,
  emoji: page.emoji,
  section: 'Running the bot',
  settingIds: (Object.keys(SYSTEM_PAGE_OF) as VisibleSystemSettingKey[]).filter(
    key => SYSTEM_PAGE_OF[key] === page.id
  ),
}));

/** Dispatch membership: is this settingId a visible system setting? Internal keys are not. */
export function isSystemSettingId(settingId: string): settingId is VisibleSystemSettingKey {
  return (VISIBLE_SYSTEM_SETTINGS_KEYS as readonly string[]).includes(settingId);
}
