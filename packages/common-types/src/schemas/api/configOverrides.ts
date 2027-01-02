/**
 * Config Cascade Overrides Schema
 *
 * Defines the shape of JSONB config override columns used in the 5-tier config cascade:
 *   hardcoded defaults < admin < personality < channel < user-default < user+personality
 *
 * All fields are optional in the schema (partial overrides). The resolver merges
 * tiers bottom-up to produce a fully-resolved object with no undefined fields.
 */

import { z } from 'zod';
import { AI_DEFAULTS } from '../../constants/ai.js';
import { VOICE_RESPONSE_MODES, type VoiceResponseMode } from '../../constants/voice.js';
import { FOOTER_STYLES, type FooterStyle } from '../../constants/footerVocabulary.js';

// ============================================================================
// Config Overrides Schema (JSONB column shape)
// ============================================================================

/** One footer style value, validated. */
export const FooterStyleSchema = z.enum(FOOTER_STYLES);

/**
 * Schema for JSONB config override columns.
 * All fields optional — each tier only specifies the fields it wants to override.
 * `.strip()` discards unknown keys to prevent JSONB column drift.
 */
export const ConfigOverridesSchema = z
  .object({
    /** Max messages to include in conversation context (1-100) */
    maxMessages: z.number().int().min(1).max(100).optional(),
    /** Max age in seconds for context messages. Stored `null` = explicit OFF (no age
     * limit, terminal — stops cascade fall-through); key absent = inherit. On the wire,
     * clients send CONFIG_WIRE_OFF (-1) for OFF; `null` on the wire means "clear this
     * override" for every field (see NULL_TERMINAL_FIELDS below). */
    maxAge: z.number().int().min(0).nullable().optional(),
    /** Max images to process from extended context (0-20) */
    maxImages: z.number().int().min(0).max(20).optional(),
    /** Minimum similarity score for memory retrieval (0-1) */
    memoryScoreThreshold: z.number().min(0).max(1).optional(),
    /** Maximum number of memories to retrieve (0 = disabled) */
    memoryLimit: z.number().int().min(0).optional(),
    /** Fill unused context budget with history from other channels */
    crossChannelHistoryEnabled: z.boolean().optional(),
    /** Cap on the cross-channel fetch (1-100), as a TOTAL across all other channels,
     * not per channel. Stored `null` is terminal and means "follow `maxMessages`" —
     * the cross-channel pull then uses the same cap as the current channel's window;
     * key absent = inherit. This field has no OFF state, so the wire sentinel
     * CONFIG_WIRE_OFF (-1) maps to that same stored null, i.e. follow. The
     * dashboard's numeric input has no keyword for that sentinel yet, so a lower
     * tier can clear its override (inherit) but cannot yet force follow over an
     * ancestor's number. */
    crossChannelMaxMessages: z.number().int().min(1).max(100).nullable().optional(),
    /** How characters' older replies are rendered: in the current channel (turns
     * older than the verbatim window) and in the history pulled from other
     * channels (which has no verbatim window). 'both' = every turn verbatim,
     * 'summarized' = a character's older replies are replaced by that
     * character's stored memory summary (verbatim where no usable summary
     * exists), 'user-only' = older non-user turns are dropped entirely. User
     * turns are never altered in any mode. */
    sameChannelRenderMode: z.enum(['both', 'summarized', 'user-only']).optional(),
    /** How many of the most recent EXCHANGES in the current channel stay
     * verbatim regardless of `sameChannelRenderMode`. An exchange runs up to and
     * including the responding character's reply. Only consulted when
     * `sameChannelRenderMode` resolves to something other than 'both'. */
    sameChannelVerbatimExchanges: z.number().int().min(1).max(50).optional(),
    /** Share long-term memories across all personalities (migrated from Persona column) */
    shareLtmAcrossPersonalities: z.boolean().optional(),
    /** Response footer style: 'compact' (default; mode tags as emoji), 'words' (every tag
     * spelled out), 'off' (model line hidden; fallback/failure/mode notices still shown).
     * Replaces the stored legacy boolean `showModelFooter` — see normalizeLegacyConfigOverrides. */
    footerStyle: FooterStyleSchema.optional(),
    /** Voice response mode: 'always' = every response, 'voice-only' = when user sends voice, 'never' = disabled */
    voiceResponseMode: z.enum(VOICE_RESPONSE_MODES).optional(),
    /** Whether to auto-transcribe voice messages (runtime control; VOICE_ENGINE_URL remains infrastructure config) */
    voiceTranscriptionEnabled: z.boolean().optional(),
    /** Scopes in which conversation history is shared across personalities in the same channel:
     * 'always' = shared everywhere (today's behavior), 'guilds-only' = shared in guild channels
     * but isolated per-personality in DMs, 'dms-only' = the inverse, 'never' = always isolated
     * per-personality. Isolation always scopes the STORED history read; in a DM it additionally
     * drops the live-channel read, so a personality there sees only its own rows. In a guild the
     * live read still contributes, since those messages are already visible to everyone present. */
    shareHistoryAcrossPersonalities: z
      .enum(['always', 'guilds-only', 'dms-only', 'never'])
      .optional(),
  })
  .strip();

export type ConfigOverrides = z.infer<typeof ConfigOverridesSchema>;

/** The stored key `footerStyle` replaced. Read only by {@link normalizeLegacyConfigOverrides}. */
const LEGACY_SHOW_MODEL_FOOTER_KEY = 'showModelFooter';

/**
 * Map the retired `showModelFooter` boolean in a stored tier onto
 * `footerStyle`, BEFORE the value is parsed: `ConfigOverridesSchema` strips
 * unknown keys, so a stored legacy boolean would otherwise vanish at the
 * parse and silently fall through to the default.
 *
 * Per tier: `false` → `'off'`, `true` → `'compact'` (an explicit legacy
 * `true` still overrides a lower tier's `false`, as it did), absent → absent
 * (inherit). A `footerStyle` already on the tier wins over the legacy key.
 * The legacy key is always removed from the result. Non-object input is
 * returned unchanged so the caller's own validation judges it.
 *
 * Call it on every raw JSONB read of a cascade tier: the cascade resolver,
 * the gateway's tier parsers, the merge's `existing` side (so a write
 * migrates the stored row), and the transcribe route's direct read.
 */
export function normalizeLegacyConfigOverrides(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  if (!(LEGACY_SHOW_MODEL_FOOTER_KEY in record)) {
    return raw;
  }
  const { [LEGACY_SHOW_MODEL_FOOTER_KEY]: legacy, ...rest } = record;
  if (rest.footerStyle === undefined && typeof legacy === 'boolean') {
    rest.footerStyle = legacy ? 'compact' : 'off';
  }
  return rest;
}

/** The `shareHistoryAcrossPersonalities` enum values, as a standalone type. */
export type ShareHistoryAcrossPersonalitiesMode = NonNullable<
  ConfigOverrides['shareHistoryAcrossPersonalities']
>;

/** The `sameChannelRenderMode` enum values, as a standalone type. */
export type SameChannelRenderMode = NonNullable<ConfigOverrides['sameChannelRenderMode']>;

/**
 * Given the resolved `shareHistoryAcrossPersonalities` mode and whether the
 * current channel is a DM, returns true when conversation history must be
 * restricted to rows written by the given personality. This governs the STORED
 * history read in both DMs and guilds; callers additionally drop the live
 * channel read when this is true AND the channel is a DM, which is what makes
 * DM isolation complete (see `channelHistoryHydration.ts`). Colocated with the
 * enum so drift between the truth table and the enum's values is impossible.
 */
export function shouldScopeHistoryToPersonality(
  mode: ShareHistoryAcrossPersonalitiesMode,
  isDm: boolean
): boolean {
  switch (mode) {
    case 'always':
      return false;
    case 'never':
      return true;
    case 'guilds-only':
      return isDm;
    case 'dms-only':
      return !isDm;
  }
}

// ============================================================================
// OFF-sentinel wire contract
// ============================================================================

/**
 * Fields whose domain has a terminal null state expressed as stored JSON `null`
 * (absence = inherit, stored null = terminal, stopping cascade fall-through).
 * What the terminal null MEANS is per field: OFF (no age limit) for `maxAge`,
 * "follow `maxMessages`" for `crossChannelMaxMessages`.
 *
 * The wire contract keeps `null` meaning "clear this override" for EVERY field
 * (the pre-existing dashboard contract); OFF travels as CONFIG_WIRE_OFF and the
 * gateway merge maps it to stored null. Only fields in this set may store null —
 * the schema's `.nullable()` markers must match this set exactly (asserted by
 * the colocated test), so a new nullable field cannot silently skip the registry.
 *
 * Checklist when adding a cascade field (the "field #12" checklist from the
 * config-cascade-semantics design): OFF domain + registry membership, tier
 * writability (admin-only?), dashboard family + tri-state vocabulary,
 * hardcoded default, source-indicator label.
 */
export const NULL_TERMINAL_FIELDS = [
  'maxAge',
  'crossChannelMaxMessages',
] as const satisfies readonly (keyof ConfigOverrides)[];

/** Membership predicate for the registry (string-in, so wire-layer callers can pass raw keys). */
export function isNullTerminalField(key: string): key is (typeof NULL_TERMINAL_FIELDS)[number] {
  return (NULL_TERMINAL_FIELDS as readonly string[]).includes(key);
}

/**
 * Wire sentinel for "explicitly OFF" on NULL_TERMINAL_FIELDS. Chosen because the
 * dashboard duration parser already produced -1 for "off", and `null` on the wire
 * was already taken (= clear). Never stored: the gateway merge converts it to
 * stored JSON null before persistence.
 */
export const CONFIG_WIRE_OFF = -1;

// ============================================================================
// Hardcoded Defaults
// ============================================================================

/**
 * Hardcoded defaults for all config override fields.
 * These are the values used when no tier provides an override.
 * Must include every field in ConfigOverrides (fully resolved, no undefined).
 */
/**
 * NOTE: `maxAge: null` is PINNED. Legacy rows wrote "off" as key-absence (the
 * pre-sentinel write path stripped nulls), so those users actually inherit.
 * They only experience OFF because this default IS null — changing it would
 * silently flip their setting. Asserted by the colocated test.
 */
export const HARDCODED_CONFIG_DEFAULTS: {
  readonly maxMessages: 50;
  readonly maxAge: null;
  readonly maxImages: 10;
  // Memory defaults are the SAME baseline the ai-worker retrieval path falls back
  // to (`configOverrides?.memoryX ?? AI_DEFAULTS.MEMORY_X` in MemoryRetriever), so
  // both the type and value derive from AI_DEFAULTS — the two cannot silently drift.
  readonly memoryScoreThreshold: typeof AI_DEFAULTS.MEMORY_SCORE_THRESHOLD;
  readonly memoryLimit: typeof AI_DEFAULTS.MEMORY_LIMIT;
  readonly crossChannelHistoryEnabled: false;
  readonly crossChannelMaxMessages: null;
  readonly sameChannelRenderMode: 'summarized';
  readonly sameChannelVerbatimExchanges: 10;
  readonly shareLtmAcrossPersonalities: false;
  readonly footerStyle: 'compact';
  readonly voiceResponseMode: 'always';
  readonly voiceTranscriptionEnabled: true;
  readonly shareHistoryAcrossPersonalities: 'always';
} = {
  maxMessages: 50,
  maxAge: null,
  maxImages: 10,
  memoryScoreThreshold: AI_DEFAULTS.MEMORY_SCORE_THRESHOLD,
  memoryLimit: AI_DEFAULTS.MEMORY_LIMIT,
  crossChannelHistoryEnabled: false,
  crossChannelMaxMessages: null,
  sameChannelRenderMode: 'summarized',
  sameChannelVerbatimExchanges: 10,
  shareLtmAcrossPersonalities: false,
  footerStyle: 'compact',
  voiceResponseMode: 'always',
  voiceTranscriptionEnabled: true,
  shareHistoryAcrossPersonalities: 'always',
};

// ============================================================================
// Source Tracking
// ============================================================================

/**
 * Source of a resolved config override value.
 * Tracks which tier provided each field in the final resolved config.
 *
 * Cascade order (lowest → highest priority):
 *   hardcoded → admin → personality → channel → user-default → user-personality
 */
export type ConfigOverrideSource =
  'hardcoded' | 'admin' | 'personality' | 'channel' | 'user-default' | 'user-personality';

// ============================================================================
// Field tier policies
// ============================================================================

/** Cascade tiers that accept user/operator writes (every source except the hardcoded baseline). */
export const WRITABLE_CONFIG_TIERS = [
  'admin',
  'personality',
  'channel',
  'user-default',
  'user-personality',
] as const satisfies readonly Exclude<ConfigOverrideSource, 'hardcoded'>[];

/** Union of writable cascade tier names. */
export type WritableConfigTier = (typeof WRITABLE_CONFIG_TIERS)[number];

/** Per-tier value constraint for a field that is allowed at a tier with restricted values. */
export interface ConfigFieldTierValueConstraint<K extends keyof ConfigOverrides> {
  readonly isAllowed: (value: Exclude<ConfigOverrides[K], undefined>) => boolean;
  readonly reason: string;
}

/**
 * Tier writability policy for a single config cascade field.
 * `allowedTiers` lists which writable tiers may set the field; optional `valueRules`
 * restrict specific values at tiers listed in `allowedTiers`.
 */
export interface ConfigFieldTierPolicy<K extends keyof ConfigOverrides> {
  readonly allowedTiers: readonly WritableConfigTier[];
  readonly disallowedTierReason?: string;
  readonly valueRules?: Partial<Record<WritableConfigTier, ConfigFieldTierValueConstraint<K>>>;
}

/**
 * Exhaustive policy table over every field in `ConfigOverrides`.
 * Omitting any schema field fails to compile.
 */
export type ConfigFieldTierPolicyTable = {
  readonly [K in keyof ConfigOverrides]-?: ConfigFieldTierPolicy<K>;
};

const OPT_IN_DISABLE_ONLY_RULE: ConfigFieldTierValueConstraint<
  'crossChannelHistoryEnabled' | 'shareLtmAcrossPersonalities'
> = {
  isAllowed: value => value !== true,
  reason: 'Cross-channel history and shared memories can only be enabled in user settings',
};

/**
 * Single source of truth declaring which cascade levels may configure each
 * field in `ConfigOverridesSchema` and any per-level value restrictions.
 */
export const CONFIG_FIELD_TIER_POLICIES: ConfigFieldTierPolicyTable = {
  maxMessages: { allowedTiers: WRITABLE_CONFIG_TIERS },
  maxAge: { allowedTiers: WRITABLE_CONFIG_TIERS },
  maxImages: { allowedTiers: WRITABLE_CONFIG_TIERS },
  memoryScoreThreshold: { allowedTiers: WRITABLE_CONFIG_TIERS },
  memoryLimit: { allowedTiers: WRITABLE_CONFIG_TIERS },
  crossChannelHistoryEnabled: {
    allowedTiers: WRITABLE_CONFIG_TIERS,
    valueRules: {
      personality: OPT_IN_DISABLE_ONLY_RULE,
      channel: OPT_IN_DISABLE_ONLY_RULE,
    },
  },
  crossChannelMaxMessages: { allowedTiers: WRITABLE_CONFIG_TIERS },
  sameChannelRenderMode: { allowedTiers: WRITABLE_CONFIG_TIERS },
  sameChannelVerbatimExchanges: { allowedTiers: WRITABLE_CONFIG_TIERS },
  shareLtmAcrossPersonalities: {
    allowedTiers: WRITABLE_CONFIG_TIERS,
    valueRules: {
      personality: OPT_IN_DISABLE_ONLY_RULE,
      channel: OPT_IN_DISABLE_ONLY_RULE,
    },
  },
  footerStyle: { allowedTiers: WRITABLE_CONFIG_TIERS },
  voiceResponseMode: { allowedTiers: WRITABLE_CONFIG_TIERS },
  voiceTranscriptionEnabled: {
    allowedTiers: ['admin'],
    disallowedTierReason: 'Voice transcription can only be configured in admin settings',
  },
  shareHistoryAcrossPersonalities: { allowedTiers: WRITABLE_CONFIG_TIERS },
};

/**
 * Returns whether `field` is configurable at `tier` according to
 * `CONFIG_FIELD_TIER_POLICIES`. Unknown keys (including prototype keys) return false.
 */
export function isFieldAllowedAtTier(tier: ConfigOverrideSource, field: string): boolean {
  if (!Object.hasOwn(CONFIG_FIELD_TIER_POLICIES, field)) {
    return false;
  }
  if (tier === 'hardcoded') {
    return true;
  }
  return CONFIG_FIELD_TIER_POLICIES[field as keyof ConfigOverrides].allowedTiers.includes(tier);
}

/**
 * Returns a human-readable rejection reason if setting `field` to `value` is
 * disallowed at `tier`, or `null` if permitted.
 *
 * Clearing (`value === undefined`, i.e., wire `null`) and the `'hardcoded'`
 * baseline return `null` so legacy values can be cleared at any level.
 */
export function getDisallowedTierOverrideReason(
  tier: ConfigOverrideSource,
  field: string,
  value: unknown
): string | null {
  if (tier === 'hardcoded' || value === undefined) {
    return null;
  }
  if (!Object.hasOwn(CONFIG_FIELD_TIER_POLICIES, field)) {
    return null;
  }
  const policy = CONFIG_FIELD_TIER_POLICIES[field as keyof ConfigOverrides];
  if (!policy.allowedTiers.includes(tier)) {
    return (
      policy.disallowedTierReason ?? `Setting "${field}" cannot be configured at the ${tier} level`
    );
  }
  const rule = policy.valueRules?.[tier];
  if (rule !== undefined && !rule.isAllowed(value as never)) {
    return rule.reason;
  }
  return null;
}

/**
 * Returns true when setting `field` to `value` is disallowed at `tier` under
 * `CONFIG_FIELD_TIER_POLICIES`.
 */
export function isDisallowedTierOverrideValue(
  tier: ConfigOverrideSource,
  field: string,
  value: unknown
): boolean {
  return getDisallowedTierOverrideReason(tier, field, value) !== null;
}

/**
 * Pure helper that removes any disallowed tier override entries from a raw
 * JSONB record. Returns `null` if `raw` is `null` or all keys are stripped;
 * otherwise returns a shallow copy omitting disallowed entries.
 */
export function stripDisallowedTierOverrides(
  raw: Record<string, unknown> | null,
  tier: ConfigOverrideSource
): Record<string, unknown> | null {
  if (raw === null) {
    return null;
  }
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isDisallowedTierOverrideValue(tier, key, value)) {
      filtered[key] = value;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

/**
 * Fully resolved config overrides with source tracking.
 * Every field is guaranteed to have a value (no undefined).
 */
export interface ResolvedConfigOverrides {
  /** Effective values (fully resolved, never undefined) */
  maxMessages: number;
  maxAge: number | null;
  maxImages: number;
  memoryScoreThreshold: number;
  memoryLimit: number;
  crossChannelHistoryEnabled: boolean;
  crossChannelMaxMessages: number | null;
  sameChannelRenderMode: SameChannelRenderMode;
  sameChannelVerbatimExchanges: number;
  shareLtmAcrossPersonalities: boolean;
  footerStyle: FooterStyle;
  voiceResponseMode: VoiceResponseMode;
  voiceTranscriptionEnabled: boolean;
  shareHistoryAcrossPersonalities: ShareHistoryAcrossPersonalitiesMode;

  /** Per-field source tracking: which tier provided each value */
  sources: Record<keyof ConfigOverrides, ConfigOverrideSource>;

  /** Per-field parent value: what the field resolves to with the winning tier's contribution removed. */
  parentValues: Required<ConfigOverrides>;
}

// ============================================================================
// Runtime schemas for resolved + raw config-overrides API endpoints
// ============================================================================

export const ConfigOverrideSourceSchema = z.enum([
  'hardcoded',
  'admin',
  'personality',
  'channel',
  'user-default',
  'user-personality',
]);

/**
 * Runtime tuple of `ConfigOverrides` field names.
 *
 * Single source of truth for the known finite key set; `keyof ConfigOverrides`
 * is type-only and can't reach Zod at runtime. The `satisfies` clause forces
 * the compiler to verify every key in the tuple exists on `ConfigOverrides`;
 * the test in `configOverrides.test.ts` asserts the inverse (every key in
 * `ConfigOverrides` is present here). Together those make drift impossible.
 */
export const CONFIG_OVERRIDES_KEYS = [
  'maxMessages',
  'maxAge',
  'maxImages',
  'memoryScoreThreshold',
  'memoryLimit',
  'crossChannelHistoryEnabled',
  'crossChannelMaxMessages',
  'sameChannelRenderMode',
  'sameChannelVerbatimExchanges',
  'shareLtmAcrossPersonalities',
  'footerStyle',
  'voiceResponseMode',
  'voiceTranscriptionEnabled',
  'shareHistoryAcrossPersonalities',
] as const satisfies readonly (keyof ConfigOverrides)[];

const ConfigOverridesKeySchema = z.enum(CONFIG_OVERRIDES_KEYS);

/**
 * Runtime Zod schema mirroring the ResolvedConfigOverrides interface above.
 * Used as the response schema for cascade-resolution endpoints.
 *
 * Derived from `ConfigOverridesSchema.required()` so the field list and
 * validators stay in sync automatically when a new override is added —
 * `.required()` strips the per-field `.optional()` wrappers but preserves
 * nullable types (e.g., `maxAge` remains `number | null`), which matches
 * the `ResolvedConfigOverrides` interface above. The `.extend()` adds the
 * resolver-specific `sources` and `parentValues` fields.
 *
 * `sources` uses exhaustive `z.record(enum, value)` (Zod v4: this requires
 * every enum member as a key) because both emission paths —
 * `ConfigCascadeResolver.mergeTiers` and the flat `handleResolveUserDefaults`
 * handler — initialize every key to `'hardcoded'` before applying overrides.
 * The exhaustive shape gives callers tighter type inference
 * (`Record<KnownKey, Source>` rather than `Partial<...>`).
 *
 * `parentValues` reuses `ConfigOverridesSchema.required()` (same as the root
 * fields) so each field keeps its exact per-field type. It carries what the
 * field would resolve to with the winning tier's contribution removed — the
 * value one tier down from whichever tier supplied the effective value.
 */
export const ResolvedConfigOverridesSchema = ConfigOverridesSchema.required().extend({
  sources: z.record(ConfigOverridesKeySchema, ConfigOverrideSourceSchema),
  parentValues: ConfigOverridesSchema.required(),
});

/**
 * Compile-time collision guard. Proves `keyof ConfigOverrides` has empty
 * intersection with the reserved meta-keys (`sources`, `userOverrides`,
 * `parentValues`). If a future contributor adds a `ConfigOverrides` field
 * named one of these, this type assertion fails to compile, catching the
 * flat-spread collision risk at the type level rather than at runtime.
 */
type _ReservedKeysDoNotCollide =
  Extract<keyof ConfigOverrides, 'sources' | 'userOverrides' | 'parentValues'> extends never
    ? true
    : false;

const _reservedKeysCheck: _ReservedKeysDoNotCollide = true;

// Reference the check so `noUnusedLocals` keeps it. Compile-time guard only.
void _reservedKeysCheck;

/**
 * Response for GET /user/config-overrides/resolve-defaults.
 *
 * Flat shape: each `ConfigOverrides` field appears at the top level alongside
 * `sources` (per-field provenance), `parentValues` (per-field value with the
 * winning tier's contribution removed), and `userOverrides` (the raw user
 * tier stored in DB, or null if unset).
 *
 * Derived from `ConfigOverridesSchema.required().extend({ sources, parentValues, userOverrides })`
 * so callers get the strongly-typed `ConfigOverrides` fields at root
 * (`maxMessages: number | null`, `voiceResponseMode: enum`, etc.) instead of
 * the previous `.passthrough()` shape that yielded `{ [k: string]: unknown }`.
 * Field collisions with `sources` / `parentValues` / `userOverrides` are
 * prevented at compile time by the `_ReservedKeysDoNotCollide` assertion above.
 */
export const ResolveUserConfigDefaultsResponseSchema = ConfigOverridesSchema.required().extend({
  sources: z.record(ConfigOverridesKeySchema, ConfigOverrideSourceSchema),
  parentValues: ConfigOverridesSchema.required(),
  userOverrides: z.record(z.string(), z.unknown()).nullable(),
});

/** Response for GET /user/config-overrides/defaults — the raw JSONB column (or null). */
export const GetUserConfigDefaultsResponseSchema = z.object({
  configDefaults: z.record(z.string(), z.unknown()).nullable(),
});

/** Response for PATCH /user/config-overrides/defaults — merged result echoed back. */
export const UpdateConfigDefaultsResponseSchema = z.object({
  configDefaults: z.record(z.string(), z.unknown()),
});

/** Response for DELETE /user/config-overrides/defaults — bare success ack. */
export const ClearUserConfigDefaultsResponseSchema = z.object({
  success: z.literal(true),
});

/** Response for PATCH /user/config-overrides/:personalityId — merged per-personality overrides. */
export const UpdatePersonalityConfigOverridesResponseSchema = z.object({
  configOverrides: z.record(z.string(), z.unknown()),
});

/** Response for DELETE /user/config-overrides/:personalityId — bare success ack. */
export const ClearPersonalityConfigOverridesResponseSchema = z.object({
  success: z.literal(true),
});

// ============================================================================
// Channel-tier overrides (/user/channel/:channelId/config-overrides)
// ============================================================================

/** Response for GET /user/channel/:channelId/config-overrides — raw JSONB (or null if no row). */
export const GetChannelConfigOverridesResponseSchema = z.object({
  configOverrides: z.record(z.string(), z.unknown()).nullable(),
});

/**
 * Request for PATCH /user/channel/:channelId/config-overrides — partial merge.
 * Bare record (not `ConfigOverridesSchema.partial()`) because the wire format
 * accepts `null` for ANY field to clear it (dashboard "auto" buttons), not
 * just the schema's `.nullable()` fields. The gateway-side
 * `handleUpdateChannelConfigOverrides` handler runs `mergeConfigOverrides`
 * which normalizes null → undefined and validates against
 * `ConfigOverridesSchema.partial()` — that's where the real type check happens.
 * Caller-side typo protection on field names lives upstream in the dashboard
 * config layer (typed `settingId → apiField` map).
 */
export const UpdateChannelConfigOverridesRequestSchema = z.record(z.string(), z.unknown());

/** Response for PATCH /user/channel/:channelId/config-overrides — merged result echoed back. */
export const UpdateChannelConfigOverridesResponseSchema = z.object({
  configOverrides: z.record(z.string(), z.unknown()),
});

/** Response for DELETE /user/channel/:channelId/config-overrides — bare success ack. */
export const ClearChannelConfigOverridesResponseSchema = z.object({
  success: z.literal(true),
});
