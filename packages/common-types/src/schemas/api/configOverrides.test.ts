/**
 * ConfigOverrides Schema Tests
 */

import { describe, it, expect } from 'vitest';
import { AI_DEFAULTS } from '../../constants/ai.js';
import {
  ConfigOverridesSchema,
  ConfigOverrideSourceSchema,
  FooterStyleSchema,
  HARDCODED_CONFIG_DEFAULTS,
  type ConfigOverrides,
  ResolvedConfigOverridesSchema,
  ResolveUserConfigDefaultsResponseSchema,
  GetUserConfigDefaultsResponseSchema,
  UpdateConfigDefaultsResponseSchema,
  ClearUserConfigDefaultsResponseSchema,
  UpdatePersonalityConfigOverridesResponseSchema,
  ClearPersonalityConfigOverridesResponseSchema,
  GetChannelConfigOverridesResponseSchema,
  UpdateChannelConfigOverridesRequestSchema,
  UpdateChannelConfigOverridesResponseSchema,
  ClearChannelConfigOverridesResponseSchema,
  CONFIG_OVERRIDES_KEYS,
  NULL_TERMINAL_FIELDS,
  isNullTerminalField,
  CONFIG_WIRE_OFF,
  WRITABLE_CONFIG_TIERS,
  CONFIG_FIELD_TIER_POLICIES,
  isFieldAllowedAtTier,
  getDisallowedTierOverrideReason,
  isDisallowedTierOverrideValue,
  stripDisallowedTierOverrides,
  shouldScopeHistoryToPersonality,
  normalizeLegacyConfigOverrides,
  type ConfigFieldTierPolicyTable,
  type ConfigOverrideSource,
  type ShareHistoryAcrossPersonalitiesMode,
} from './configOverrides.js';

describe('ConfigOverridesSchema', () => {
  describe('valid inputs', () => {
    it('should accept an empty object (all optional)', () => {
      const result = ConfigOverridesSchema.safeParse({});
      expect(result.success).toBe(true);
      expect(result.data).toEqual({});
    });

    it('should accept a single field override', () => {
      const result = ConfigOverridesSchema.safeParse({ maxMessages: 25 });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ maxMessages: 25 });
    });

    it('should accept all fields at once', () => {
      const full: ConfigOverrides = {
        maxMessages: 75,
        maxAge: 86400,
        maxImages: 5,
        memoryScoreThreshold: 0.8,
        memoryLimit: 10,
        crossChannelHistoryEnabled: true,
        footerStyle: 'off',
      };
      const result = ConfigOverridesSchema.safeParse(full);
      expect(result.success).toBe(true);
      expect(result.data).toEqual(full);
    });

    it('should accept every footerStyle value', () => {
      for (const footerStyle of ['compact', 'words', 'off']) {
        expect(ConfigOverridesSchema.safeParse({ footerStyle }).success).toBe(true);
      }
    });

    it('should accept voiceResponseMode enum values', () => {
      expect(ConfigOverridesSchema.safeParse({ voiceResponseMode: 'always' }).success).toBe(true);
      expect(ConfigOverridesSchema.safeParse({ voiceResponseMode: 'voice-only' }).success).toBe(
        true
      );
      expect(ConfigOverridesSchema.safeParse({ voiceResponseMode: 'never' }).success).toBe(true);
    });

    it('should accept voiceTranscriptionEnabled as boolean', () => {
      expect(ConfigOverridesSchema.safeParse({ voiceTranscriptionEnabled: true }).success).toBe(
        true
      );
      expect(ConfigOverridesSchema.safeParse({ voiceTranscriptionEnabled: false }).success).toBe(
        true
      );
    });

    it('should accept shareHistoryAcrossPersonalities enum values', () => {
      for (const mode of ['always', 'guilds-only', 'dms-only', 'never']) {
        expect(
          ConfigOverridesSchema.safeParse({ shareHistoryAcrossPersonalities: mode }).success
        ).toBe(true);
      }
    });

    it('should accept maxAge as null (no limit)', () => {
      const result = ConfigOverridesSchema.safeParse({ maxAge: null });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ maxAge: null });
    });

    it('should accept maxAge as 0 (disabled)', () => {
      const result = ConfigOverridesSchema.safeParse({ maxAge: 0 });
      expect(result.success).toBe(true);
    });

    it('should accept boundary values', () => {
      const result = ConfigOverridesSchema.safeParse({
        maxMessages: 1,
        maxImages: 0,
        memoryScoreThreshold: 0,
        memoryLimit: 0,
      });
      expect(result.success).toBe(true);
    });

    it('should accept upper boundary values', () => {
      const result = ConfigOverridesSchema.safeParse({
        maxMessages: 100,
        maxImages: 20,
        memoryScoreThreshold: 1,
      });
      expect(result.success).toBe(true);
    });
  });

  describe('invalid inputs', () => {
    it('should reject maxMessages below minimum', () => {
      const result = ConfigOverridesSchema.safeParse({ maxMessages: 0 });
      expect(result.success).toBe(false);
    });

    it('should reject maxMessages above maximum', () => {
      const result = ConfigOverridesSchema.safeParse({ maxMessages: 101 });
      expect(result.success).toBe(false);
    });

    it('should reject non-integer maxMessages', () => {
      const result = ConfigOverridesSchema.safeParse({ maxMessages: 25.5 });
      expect(result.success).toBe(false);
    });

    it('should reject negative maxAge', () => {
      const result = ConfigOverridesSchema.safeParse({ maxAge: -1 });
      expect(result.success).toBe(false);
    });

    it('should reject maxImages above maximum', () => {
      const result = ConfigOverridesSchema.safeParse({ maxImages: 21 });
      expect(result.success).toBe(false);
    });

    it('should reject negative maxImages', () => {
      const result = ConfigOverridesSchema.safeParse({ maxImages: -1 });
      expect(result.success).toBe(false);
    });

    it('should reject memoryScoreThreshold below 0', () => {
      const result = ConfigOverridesSchema.safeParse({ memoryScoreThreshold: -0.1 });
      expect(result.success).toBe(false);
    });

    it('should reject memoryScoreThreshold above 1', () => {
      const result = ConfigOverridesSchema.safeParse({ memoryScoreThreshold: 1.1 });
      expect(result.success).toBe(false);
    });

    it('should reject negative memoryLimit', () => {
      const result = ConfigOverridesSchema.safeParse({ memoryLimit: -1 });
      expect(result.success).toBe(false);
    });

    it('should reject non-boolean crossChannelHistoryEnabled', () => {
      const result = ConfigOverridesSchema.safeParse({ crossChannelHistoryEnabled: 'yes' });
      expect(result.success).toBe(false);
    });

    it('should reject an unknown footerStyle', () => {
      const result = ConfigOverridesSchema.safeParse({ footerStyle: 'emoji' });
      expect(result.success).toBe(false);
    });

    it('should reject invalid voiceResponseMode value', () => {
      const result = ConfigOverridesSchema.safeParse({ voiceResponseMode: 'sometimes' });
      expect(result.success).toBe(false);
    });

    it('should reject non-boolean voiceTranscriptionEnabled', () => {
      const result = ConfigOverridesSchema.safeParse({ voiceTranscriptionEnabled: 'yes' });
      expect(result.success).toBe(false);
    });

    it('should reject invalid shareHistoryAcrossPersonalities value', () => {
      const result = ConfigOverridesSchema.safeParse({
        shareHistoryAcrossPersonalities: 'sometimes',
      });
      expect(result.success).toBe(false);
    });

    it('should reject invalid sameChannelRenderMode value', () => {
      const result = ConfigOverridesSchema.safeParse({ sameChannelRenderMode: 'nope' });
      expect(result.success).toBe(false);
    });

    it('should reject crossChannelMaxMessages below minimum', () => {
      const result = ConfigOverridesSchema.safeParse({ crossChannelMaxMessages: 0 });
      expect(result.success).toBe(false);
    });

    it('should reject crossChannelMaxMessages above maximum', () => {
      const result = ConfigOverridesSchema.safeParse({ crossChannelMaxMessages: 101 });
      expect(result.success).toBe(false);
    });

    it('should accept crossChannelMaxMessages as null (follow maxMessages)', () => {
      const result = ConfigOverridesSchema.safeParse({ crossChannelMaxMessages: null });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ crossChannelMaxMessages: null });
    });
  });

  describe('sameChannelRenderMode + crossChannelMaxMessages (C5 canary)', () => {
    it('carries both fields through the strip-unknown-keys schema unchanged', () => {
      // ConfigOverridesSchema is `.strip()`, so an unregistered key would be
      // silently deleted. This pins that both fields are actually registered
      // in the schema shape, not just present in the TypeScript type.
      const result = ConfigOverridesSchema.parse({
        sameChannelRenderMode: 'user-only',
        crossChannelMaxMessages: 20,
      });
      expect(result).toEqual({
        sameChannelRenderMode: 'user-only',
        crossChannelMaxMessages: 20,
      });
    });
  });

  describe('retired crossChannelRenderMode key', () => {
    it('parses a stored object that still holds the key, and drops it', () => {
      const result = ConfigOverridesSchema.safeParse({
        crossChannelRenderMode: 'user-only',
        maxMessages: 50,
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ maxMessages: 50 });
      expect(result.data).not.toHaveProperty('crossChannelRenderMode');
    });
  });

  describe('unknown key handling', () => {
    it('should strip unknown keys from input', () => {
      const result = ConfigOverridesSchema.safeParse({
        maxMessages: 50,
        unknownField: 'should be stripped',
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ maxMessages: 50 });
      expect(result.data).not.toHaveProperty('unknownField');
    });

    it('should strip llm-related fields (not part of config overrides)', () => {
      const result = ConfigOverridesSchema.safeParse({
        model: 'openai/gpt-4o',
        provider: 'openrouter',
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({});
      expect(result.data).not.toHaveProperty('model');
    });
  });
});

describe('FooterStyleSchema', () => {
  it('parses each style value and preserves it', () => {
    for (const style of ['compact', 'words', 'off'] as const) {
      const result = FooterStyleSchema.safeParse(style);
      expect(result.success, style).toBe(true);
      expect(result.success && result.data, style).toBe(style);
    }
  });

  it.each(['verbose', true, false, null])('rejects %p', value => {
    expect(FooterStyleSchema.safeParse(value).success).toBe(false);
  });

  it('an object without footerStyle parses, and the same shape with a bad value fails', () => {
    // Seam on the containing schema (`footerStyle: FooterStyleSchema.optional()`):
    // the minimal object ConfigOverridesSchema accepts is `{}` (every field is
    // optional and unknown keys strip), so absence parses and a present-but-
    // invalid footerStyle must fail the whole override, not just the field.
    expect(ConfigOverridesSchema.safeParse({}).success).toBe(true);
    expect(ConfigOverridesSchema.safeParse({ footerStyle: 'verbose' }).success).toBe(false);
  });
});

describe('HARDCODED_CONFIG_DEFAULTS', () => {
  it('should have all required fields defined', () => {
    expect(HARDCODED_CONFIG_DEFAULTS.maxMessages).toBe(50);
    expect(HARDCODED_CONFIG_DEFAULTS.maxAge).toBeNull();
    expect(HARDCODED_CONFIG_DEFAULTS.maxImages).toBe(10);
    expect(HARDCODED_CONFIG_DEFAULTS.memoryScoreThreshold).toBe(0.5);
    expect(HARDCODED_CONFIG_DEFAULTS.memoryLimit).toBe(20);
    expect(HARDCODED_CONFIG_DEFAULTS.crossChannelHistoryEnabled).toBe(false);
    expect(HARDCODED_CONFIG_DEFAULTS.crossChannelMaxMessages).toBeNull();
    expect(HARDCODED_CONFIG_DEFAULTS.sameChannelRenderMode).toBe('summarized');
    expect(HARDCODED_CONFIG_DEFAULTS.footerStyle).toBe('compact');
    expect(HARDCODED_CONFIG_DEFAULTS.voiceResponseMode).toBe('always');
    expect(HARDCODED_CONFIG_DEFAULTS.voiceTranscriptionEnabled).toBe(true);
    expect(HARDCODED_CONFIG_DEFAULTS.shareHistoryAcrossPersonalities).toBe('always');
  });

  it('should tie the memory defaults to AI_DEFAULTS (single source of truth)', () => {
    // The cascade baseline and the ai-worker retrieval fallback must agree, or a
    // request with no override would retrieve memories differently depending on
    // which path resolved it. The type-level `typeof AI_DEFAULTS.*` derivation on
    // HARDCODED_CONFIG_DEFAULTS makes drift a compile error; this asserts the tie
    // at runtime too so the intent is visible where the values are read.
    expect(HARDCODED_CONFIG_DEFAULTS.memoryScoreThreshold).toBe(AI_DEFAULTS.MEMORY_SCORE_THRESHOLD);
    expect(HARDCODED_CONFIG_DEFAULTS.memoryLimit).toBe(AI_DEFAULTS.MEMORY_LIMIT);
  });

  it('should pass schema validation', () => {
    // Defaults should be valid ConfigOverrides (minus the null maxAge which is valid)
    const result = ConfigOverridesSchema.safeParse({
      maxMessages: HARDCODED_CONFIG_DEFAULTS.maxMessages,
      maxAge: HARDCODED_CONFIG_DEFAULTS.maxAge,
      maxImages: HARDCODED_CONFIG_DEFAULTS.maxImages,
      memoryScoreThreshold: HARDCODED_CONFIG_DEFAULTS.memoryScoreThreshold,
      memoryLimit: HARDCODED_CONFIG_DEFAULTS.memoryLimit,
      crossChannelHistoryEnabled: HARDCODED_CONFIG_DEFAULTS.crossChannelHistoryEnabled,
    });
    expect(result.success).toBe(true);
  });
});

describe('CONFIG_OVERRIDES_KEYS', () => {
  it('lists every key in the ConfigOverrides schema (no drift)', () => {
    const schemaKeys = Object.keys(ConfigOverridesSchema.shape).sort();
    const tupleKeys = [...CONFIG_OVERRIDES_KEYS].sort();
    expect(tupleKeys).toEqual(schemaKeys);
  });

  it('produces an exhaustive key set (every HARDCODED_CONFIG_DEFAULTS key present)', () => {
    const defaultKeys = Object.keys(HARDCODED_CONFIG_DEFAULTS).sort();
    const tupleKeys = [...CONFIG_OVERRIDES_KEYS].sort();
    expect(tupleKeys).toEqual(defaultKeys);
  });
});

describe('Config-Overrides Response Schemas', () => {
  const fullyResolved = {
    ...HARDCODED_CONFIG_DEFAULTS,
    sources: Object.fromEntries(
      Object.keys(HARDCODED_CONFIG_DEFAULTS).map(k => [k, 'hardcoded' as const])
    ),
    parentValues: { ...HARDCODED_CONFIG_DEFAULTS },
  };

  describe('ResolvedConfigOverridesSchema', () => {
    it('accepts the hardcoded baseline (all sources = hardcoded)', () => {
      expect(ResolvedConfigOverridesSchema.safeParse(fullyResolved).success).toBe(true);
    });

    it('rejects unknown source label', () => {
      const bad = { ...fullyResolved, sources: { maxMessages: 'bogus' } };
      expect(ResolvedConfigOverridesSchema.safeParse(bad).success).toBe(false);
    });

    it('rejects a payload missing parentValues', () => {
      const { parentValues: _omit, ...withoutParentValues } = fullyResolved;
      expect(ResolvedConfigOverridesSchema.safeParse(withoutParentValues).success).toBe(false);
    });

    it('survives the Zod parse: parentValues field values pass through unchanged', () => {
      // A response key not declared in the wire schema is stripped by
      // safeParse before any caller sees it — so parsing a sentinel-bearing
      // payload and reading it back off `result.data` is the only way to
      // prove the field actually reaches the caller.
      const sentinelParentValues = {
        ...HARDCODED_CONFIG_DEFAULTS,
        maxMessages: 77,
      };
      const payload = { ...fullyResolved, parentValues: sentinelParentValues };
      const result = ResolvedConfigOverridesSchema.safeParse(payload);
      expect(result.success).toBe(true);
      expect(result.data?.parentValues).toEqual(sentinelParentValues);
    });
  });

  describe('ResolveUserConfigDefaultsResponseSchema', () => {
    // Helper: emits the same exhaustive sources map the handler produces
    // (every ConfigOverrides field present, defaulting to 'hardcoded').
    const allHardcodedSources = Object.fromEntries(
      Object.keys(HARDCODED_CONFIG_DEFAULTS).map(k => [k, 'hardcoded' as const])
    );

    it('accepts flat shape with exhaustive sources + parentValues + userOverrides', () => {
      const data = {
        ...HARDCODED_CONFIG_DEFAULTS,
        sources: { ...allHardcodedSources, maxMessages: 'user-default' as const },
        parentValues: { ...HARDCODED_CONFIG_DEFAULTS },
        userOverrides: { maxMessages: 75 },
      };
      expect(ResolveUserConfigDefaultsResponseSchema.safeParse(data).success).toBe(true);
    });

    it('accepts null userOverrides with exhaustive sources + parentValues + all ConfigOverrides fields', () => {
      const data = {
        ...HARDCODED_CONFIG_DEFAULTS,
        sources: allHardcodedSources,
        parentValues: { ...HARDCODED_CONFIG_DEFAULTS },
        userOverrides: null,
      };
      expect(ResolveUserConfigDefaultsResponseSchema.safeParse(data).success).toBe(true);
    });

    it('rejects partial sources (Zod v4 record requires exhaustive keys)', () => {
      const data = {
        ...HARDCODED_CONFIG_DEFAULTS,
        sources: { maxMessages: 'hardcoded' as const },
        parentValues: { ...HARDCODED_CONFIG_DEFAULTS },
        userOverrides: null,
      };
      expect(ResolveUserConfigDefaultsResponseSchema.safeParse(data).success).toBe(false);
    });

    it('rejects responses missing ConfigOverrides fields (now strongly-typed at root)', () => {
      const data = {
        // Missing maxMessages, maxAge, etc. — schema now derived from
        // ConfigOverridesSchema.required() so these are mandatory.
        sources: allHardcodedSources,
        parentValues: { ...HARDCODED_CONFIG_DEFAULTS },
        userOverrides: null,
      };
      expect(ResolveUserConfigDefaultsResponseSchema.safeParse(data).success).toBe(false);
    });

    it('rejects a payload missing parentValues', () => {
      const data = {
        ...HARDCODED_CONFIG_DEFAULTS,
        sources: allHardcodedSources,
        userOverrides: null,
      };
      expect(ResolveUserConfigDefaultsResponseSchema.safeParse(data).success).toBe(false);
    });

    it('survives the Zod parse: parentValues field values pass through unchanged', () => {
      const sentinelParentValues = {
        ...HARDCODED_CONFIG_DEFAULTS,
        maxMessages: 88,
      };
      const data = {
        ...HARDCODED_CONFIG_DEFAULTS,
        sources: allHardcodedSources,
        parentValues: sentinelParentValues,
        userOverrides: null,
      };
      const result = ResolveUserConfigDefaultsResponseSchema.safeParse(data);
      expect(result.success).toBe(true);
      expect(result.data?.parentValues).toEqual(sentinelParentValues);
    });
  });

  describe('GetUserConfigDefaultsResponseSchema', () => {
    it('accepts populated configDefaults', () => {
      const data = { configDefaults: { maxMessages: 30 } };
      expect(GetUserConfigDefaultsResponseSchema.safeParse(data).success).toBe(true);
    });

    it('accepts null configDefaults', () => {
      expect(GetUserConfigDefaultsResponseSchema.safeParse({ configDefaults: null }).success).toBe(
        true
      );
    });
  });

  describe('UpdateConfigDefaultsResponseSchema', () => {
    it('accepts merged configDefaults', () => {
      const data = { configDefaults: { maxMessages: 30, crossChannelHistoryEnabled: true } };
      expect(UpdateConfigDefaultsResponseSchema.safeParse(data).success).toBe(true);
    });

    it('rejects null configDefaults (PATCH always returns merged object)', () => {
      expect(UpdateConfigDefaultsResponseSchema.safeParse({ configDefaults: null }).success).toBe(
        false
      );
    });
  });

  describe('ClearUserConfigDefaultsResponseSchema', () => {
    it('accepts { success: true }', () => {
      expect(ClearUserConfigDefaultsResponseSchema.safeParse({ success: true }).success).toBe(true);
    });

    it('rejects success=false', () => {
      expect(ClearUserConfigDefaultsResponseSchema.safeParse({ success: false }).success).toBe(
        false
      );
    });
  });

  describe('UpdatePersonalityConfigOverridesResponseSchema', () => {
    it('accepts merged configOverrides', () => {
      const data = { configOverrides: { maxMessages: 30 } };
      expect(UpdatePersonalityConfigOverridesResponseSchema.safeParse(data).success).toBe(true);
    });
  });

  describe('ClearPersonalityConfigOverridesResponseSchema', () => {
    it('accepts { success: true }', () => {
      expect(
        ClearPersonalityConfigOverridesResponseSchema.safeParse({ success: true }).success
      ).toBe(true);
    });
  });

  describe('GetChannelConfigOverridesResponseSchema', () => {
    it('accepts populated configOverrides', () => {
      const data = { configOverrides: { maxMessages: 30 } };
      expect(GetChannelConfigOverridesResponseSchema.safeParse(data).success).toBe(true);
    });

    it('accepts null configOverrides (no row yet)', () => {
      expect(
        GetChannelConfigOverridesResponseSchema.safeParse({ configOverrides: null }).success
      ).toBe(true);
    });

    it('rejects missing configOverrides field', () => {
      expect(GetChannelConfigOverridesResponseSchema.safeParse({}).success).toBe(false);
    });
  });

  describe('UpdateChannelConfigOverridesRequestSchema', () => {
    it('accepts a partial overrides record', () => {
      const data = { maxMessages: 50, crossChannelHistoryEnabled: true };
      expect(UpdateChannelConfigOverridesRequestSchema.safeParse(data).success).toBe(true);
    });

    it('accepts an empty object (no-op patch)', () => {
      expect(UpdateChannelConfigOverridesRequestSchema.safeParse({}).success).toBe(true);
    });

    it('accepts null field values (used to clear individual settings)', () => {
      expect(UpdateChannelConfigOverridesRequestSchema.safeParse({ maxAge: null }).success).toBe(
        true
      );
    });
  });

  describe('UpdateChannelConfigOverridesResponseSchema', () => {
    it('accepts merged configOverrides', () => {
      const data = { configOverrides: { maxMessages: 30, crossChannelHistoryEnabled: true } };
      expect(UpdateChannelConfigOverridesResponseSchema.safeParse(data).success).toBe(true);
    });

    it('rejects null configOverrides (PATCH always returns merged object)', () => {
      expect(
        UpdateChannelConfigOverridesResponseSchema.safeParse({ configOverrides: null }).success
      ).toBe(false);
    });
  });

  describe('ClearChannelConfigOverridesResponseSchema', () => {
    it('accepts { success: true }', () => {
      expect(ClearChannelConfigOverridesResponseSchema.safeParse({ success: true }).success).toBe(
        true
      );
    });

    it('rejects success=false', () => {
      expect(ClearChannelConfigOverridesResponseSchema.safeParse({ success: false }).success).toBe(
        false
      );
    });
  });
});

describe('NULL_TERMINAL_FIELDS registry', () => {
  it('matches the schema nullable set exactly — every field accepts null iff registered', () => {
    for (const key of CONFIG_OVERRIDES_KEYS) {
      const accepts = ConfigOverridesSchema.safeParse({ [key]: null }).success;
      expect(accepts, `${key}: nullable-in-schema must equal registry membership`).toBe(
        isNullTerminalField(key)
      );
    }
  });

  it('registers crossChannelMaxMessages as a null-terminal field', () => {
    expect(NULL_TERMINAL_FIELDS).toContain('crossChannelMaxMessages');
    expect(isNullTerminalField('crossChannelMaxMessages')).toBe(true);
  });

  it('pins the hardcoded maxAge default to null forever', () => {
    // Legacy rows wrote "off" as key-absence (pre-sentinel write path stripped
    // nulls), so those users actually inherit — they experience OFF only
    // because this default is null. Changing it would silently flip their
    // setting. See the comment on HARDCODED_CONFIG_DEFAULTS.
    expect(HARDCODED_CONFIG_DEFAULTS.maxAge).toBeNull();
  });

  it('CONFIG_WIRE_OFF is not a legal stored value anywhere', () => {
    for (const key of NULL_TERMINAL_FIELDS) {
      expect(ConfigOverridesSchema.safeParse({ [key]: CONFIG_WIRE_OFF }).success).toBe(false);
    }
  });
});

describe('shouldScopeHistoryToPersonality', () => {
  // The complete lattice: all 4 modes × both scopes (DM / guild).
  const cases: Array<[ShareHistoryAcrossPersonalitiesMode, boolean, boolean]> = [
    ['always', true, false],
    ['always', false, false],
    ['guilds-only', true, true],
    ['guilds-only', false, false],
    ['dms-only', true, false],
    ['dms-only', false, true],
    ['never', true, true],
    ['never', false, true],
  ];

  it.each(cases)('mode=%s isDm=%s -> scoped=%s', (mode, isDm, expected) => {
    expect(shouldScopeHistoryToPersonality(mode, isDm)).toBe(expected);
  });
});

describe('ConfigOverrideSourceSchema', () => {
  it.each(['hardcoded', 'admin', 'personality', 'channel', 'user-default', 'user-personality'])(
    'accepts cascade source %s',
    source => {
      expect(ConfigOverrideSourceSchema.parse(source)).toBe(source);
    }
  );

  it.each(['tts-derived', 'admin-default', ''])('rejects unknown source %j', source => {
    expect(ConfigOverrideSourceSchema.safeParse(source).success).toBe(false);
  });
});

describe('normalizeLegacyConfigOverrides', () => {
  it('maps a stored legacy false to off and drops the legacy key', () => {
    expect(normalizeLegacyConfigOverrides({ showModelFooter: false, maxMessages: 5 })).toEqual({
      footerStyle: 'off',
      maxMessages: 5,
    });
  });

  it('maps a stored legacy true to compact, so it still overrides a lower tier', () => {
    expect(normalizeLegacyConfigOverrides({ showModelFooter: true })).toEqual({
      footerStyle: 'compact',
    });
  });

  it('lets an explicit footerStyle win over the legacy key', () => {
    expect(
      normalizeLegacyConfigOverrides({ showModelFooter: false, footerStyle: 'words' })
    ).toEqual({ footerStyle: 'words' });
  });

  it('leaves a tier with no legacy key untouched (inherit stays inherit)', () => {
    const tier = { maxMessages: 5 };
    expect(normalizeLegacyConfigOverrides(tier)).toBe(tier);
  });

  it('drops a non-boolean legacy value without inventing a style', () => {
    expect(normalizeLegacyConfigOverrides({ showModelFooter: 'yes' })).toEqual({});
  });

  it('returns non-object input unchanged', () => {
    expect(normalizeLegacyConfigOverrides(null)).toBeNull();
    expect(normalizeLegacyConfigOverrides([1])).toEqual([1]);
  });

  it('survives the strip: the normalized legacy false parses to off', () => {
    const parsed = ConfigOverridesSchema.parse(
      normalizeLegacyConfigOverrides({ showModelFooter: false })
    );
    expect(parsed.footerStyle).toBe('off');
  });
});

describe('CONFIG_FIELD_TIER_POLICIES', () => {
  const ALL_TIERS: readonly ConfigOverrideSource[] = ['hardcoded', ...WRITABLE_CONFIG_TIERS];

  it('declares an entry for every field in CONFIG_OVERRIDES_KEYS with no extras', () => {
    expect(Object.keys(CONFIG_FIELD_TIER_POLICIES).sort()).toEqual(
      [...CONFIG_OVERRIDES_KEYS].sort()
    );
  });

  it('requires every ConfigOverrides field at compile time', () => {
    // @ts-expect-error -- omitting maxMessages from ConfigFieldTierPolicyTable must fail to compile
    const incompletePolicyTable: ConfigFieldTierPolicyTable = {
      maxAge: { allowedTiers: WRITABLE_CONFIG_TIERS },
      maxImages: { allowedTiers: WRITABLE_CONFIG_TIERS },
      memoryScoreThreshold: { allowedTiers: WRITABLE_CONFIG_TIERS },
      memoryLimit: { allowedTiers: WRITABLE_CONFIG_TIERS },
      crossChannelHistoryEnabled: { allowedTiers: WRITABLE_CONFIG_TIERS },
      crossChannelMaxMessages: { allowedTiers: WRITABLE_CONFIG_TIERS },
      sameChannelRenderMode: { allowedTiers: WRITABLE_CONFIG_TIERS },
      sameChannelVerbatimExchanges: { allowedTiers: WRITABLE_CONFIG_TIERS },
      shareLtmAcrossPersonalities: { allowedTiers: WRITABLE_CONFIG_TIERS },
      footerStyle: { allowedTiers: WRITABLE_CONFIG_TIERS },
      voiceResponseMode: { allowedTiers: WRITABLE_CONFIG_TIERS },
      voiceTranscriptionEnabled: { allowedTiers: ['admin'] },
      shareHistoryAcrossPersonalities: { allowedTiers: WRITABLE_CONFIG_TIERS },
    };
    expect(incompletePolicyTable).toBeDefined();
  });

  describe('exhaustive field x tier policy matrix', () => {
    const OPT_IN_FIELDS = new Set(['crossChannelHistoryEnabled', 'shareLtmAcrossPersonalities']);
    const OPT_IN_DISALLOWED_TIERS = new Set<ConfigOverrideSource>(['personality', 'channel']);
    const OPT_IN_REASON =
      'Cross-channel history and shared memories can only be enabled in user settings';
    const VOICE_TRANSCRIPTION_REASON =
      'Voice transcription can only be configured in admin settings';

    it('matches expected field availability across every field and every tier', () => {
      for (const field of CONFIG_OVERRIDES_KEYS) {
        for (const tier of ALL_TIERS) {
          const expectedAllowed =
            field === 'voiceTranscriptionEnabled' ? tier === 'hardcoded' || tier === 'admin' : true;
          expect(isFieldAllowedAtTier(tier, field), `${tier}.${field}`).toBe(expectedAllowed);
        }
      }
    });

    it('enforces tier and value rules across every field, tier, and representative value', () => {
      const sampleValues: readonly unknown[] = [true, false, null, undefined, 'always', 10];

      for (const field of CONFIG_OVERRIDES_KEYS) {
        for (const tier of ALL_TIERS) {
          for (const value of sampleValues) {
            let expectedReason: string | null = null;

            if (tier !== 'hardcoded' && value !== undefined) {
              if (field === 'voiceTranscriptionEnabled' && tier !== 'admin') {
                expectedReason = VOICE_TRANSCRIPTION_REASON;
              } else if (
                OPT_IN_FIELDS.has(field) &&
                OPT_IN_DISALLOWED_TIERS.has(tier) &&
                value === true
              ) {
                expectedReason = OPT_IN_REASON;
              }
            }

            const label = `${tier}.${field}=${String(value)}`;
            expect(getDisallowedTierOverrideReason(tier, field, value), label).toBe(expectedReason);
            expect(isDisallowedTierOverrideValue(tier, field, value), label).toBe(
              expectedReason !== null
            );
          }
        }
      }
    });

    it('allows clearing (undefined) for every field at every tier', () => {
      for (const field of CONFIG_OVERRIDES_KEYS) {
        for (const tier of ALL_TIERS) {
          expect(
            getDisallowedTierOverrideReason(tier, field, undefined),
            `${tier}.${field}`
          ).toBeNull();
          expect(isDisallowedTierOverrideValue(tier, field, undefined), `${tier}.${field}`).toBe(
            false
          );
        }
      }
    });

    it('does not treat prototype or unknown keys as allowed fields', () => {
      for (const key of ['toString', 'constructor', '__proto__', 'unknownField']) {
        expect(isFieldAllowedAtTier('admin', key), key).toBe(false);
        expect(isFieldAllowedAtTier('hardcoded', key), key).toBe(false);
        expect(getDisallowedTierOverrideReason('admin', key, true), key).toBeNull();
        expect(isDisallowedTierOverrideValue('admin', key, true), key).toBe(false);
      }
    });
  });

  describe('stripDisallowedTierOverrides', () => {
    it('returns null for null input', () => {
      expect(stripDisallowedTierOverrides(null, 'personality')).toBeNull();
      expect(stripDisallowedTierOverrides(null, 'channel')).toBeNull();
      expect(stripDisallowedTierOverrides(null, 'user-default')).toBeNull();
    });

    it('returns null when every key is disallowed at personality or channel tier', () => {
      expect(
        stripDisallowedTierOverrides({ crossChannelHistoryEnabled: true }, 'personality')
      ).toBeNull();
      expect(
        stripDisallowedTierOverrides(
          { crossChannelHistoryEnabled: true, shareLtmAcrossPersonalities: true },
          'channel'
        )
      ).toBeNull();
    });

    it('strips voiceTranscriptionEnabled at every non-admin writable tier and keeps it at admin', () => {
      for (const tier of ['personality', 'channel', 'user-default', 'user-personality'] as const) {
        expect(
          stripDisallowedTierOverrides({ voiceTranscriptionEnabled: false }, tier),
          tier
        ).toBeNull();
        expect(
          stripDisallowedTierOverrides({ voiceTranscriptionEnabled: true, maxMessages: 20 }, tier),
          tier
        ).toEqual({ maxMessages: 20 });
      }
      expect(stripDisallowedTierOverrides({ voiceTranscriptionEnabled: false }, 'admin')).toEqual({
        voiceTranscriptionEnabled: false,
      });
      expect(
        stripDisallowedTierOverrides({ voiceTranscriptionEnabled: false }, 'hardcoded')
      ).toEqual({ voiceTranscriptionEnabled: false });
    });

    it('omits disallowed entries without mutating input and keeps allowed entries', () => {
      const input = {
        crossChannelHistoryEnabled: true,
        shareLtmAcrossPersonalities: false,
        shareHistoryAcrossPersonalities: 'never',
        voiceTranscriptionEnabled: false,
        maxMessages: 25,
      };
      const result = stripDisallowedTierOverrides(input, 'channel');

      expect(result).toEqual({
        shareLtmAcrossPersonalities: false,
        shareHistoryAcrossPersonalities: 'never',
        maxMessages: 25,
      });
      expect(result).not.toBe(input);
      expect(input.crossChannelHistoryEnabled).toBe(true);
      expect(input.voiceTranscriptionEnabled).toBe(false);
    });

    it('preserves true opt-in entries at admin and user tiers (shallow copy)', () => {
      const input = {
        crossChannelHistoryEnabled: true,
        shareLtmAcrossPersonalities: true,
      };
      for (const tier of ['hardcoded', 'admin', 'user-default', 'user-personality'] as const) {
        const result = stripDisallowedTierOverrides(input, tier);
        expect(result, tier).toEqual(input);
        expect(result, tier).not.toBe(input);
      }
    });
  });
});
