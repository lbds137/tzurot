/**
 * Tests for the response footer builder: the design matrix (one case per
 * scenario row, both styles), the words-style budget, and the round trip
 * through `stripBotFooters` that guards against a stale strip pattern.
 */

import { describe, it, expect } from 'vitest';
import {
  buildFooterLines,
  footerFailureReason,
  footerHasModeTag,
  footerModelName,
  visibleFooterLength,
  type FooterInput,
} from './footerLines.js';
import {
  FOOTER_FALLBACK_REASON,
  FOOTER_FAILURE_ONLY_REASON,
  FOOTER_STYLES,
  MAX_PRESET_NOTICES_PER_REPLY,
  PRESET_NOTICE_KINDS,
  type FooterModeTag,
  type FooterStyle,
  type ModeEndedFooterNotice,
  type ModeEndedTransition,
  type PresetNotice,
} from './footerVocabulary.js';
import { ApiErrorCategory, GUEST_MODE_CATEGORY, QUOTA_FALLBACK_CATEGORIES } from './error.js';
import { AIProvider, AUTO_ROUTER_MODEL, FREE_ROUTER_MODEL } from './ai.js';
import { stripBotFooters } from '../utils/discord.js';

/** Footer lines with every link reduced to its label — what a reader sees. */
function visible(input: FooterInput): string[] {
  return buildFooterLines(input).map(line => line.replace(/\[([^\]]*)\]\(<[^>]*>\)/g, '$1'));
}

const HAIKU = 'anthropic/claude-haiku-4.5';
const GEMMA_FREE = 'google/gemma-3-27b:free';
const GUEST_ROUTER: FooterInput = {
  modelUsed: 'openrouter/free',
  routedModel: GEMMA_FREE,
  providerUsed: AIProvider.OpenRouter,
  isGuestMode: true,
  quotaFallback: { fromModel: 'anthropic/claude-sonnet-4.5', category: GUEST_MODE_CATEGORY },
};
const ALL_MODES = { freshModeEnabled: true, incognitoModeActive: true, isAutoResponse: true };

describe('buildFooterLines — design matrix', () => {
  it('row 1: BYOK normal', () => {
    for (const style of ['compact', 'words'] as const) {
      expect(visible({ style, modelUsed: HAIKU, providerUsed: AIProvider.OpenRouter })).toEqual([
        HAIKU,
      ]);
    }
  });

  it('row 1: the link keeps the full model id and renders as a bare masked link', () => {
    expect(buildFooterLines({ modelUsed: HAIKU, providerUsed: AIProvider.OpenRouter })).toEqual([
      '[anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)',
    ]);
  });

  it('row 2: BYOK z.ai', () => {
    expect(visible({ modelUsed: 'glm-5.2', providerUsed: AIProvider.ZaiCoding })).toEqual([
      'glm-5.2 · via z.ai',
    ]);
  });

  it('row 3: BYOK auto router names the routed model', () => {
    expect(
      visible({
        modelUsed: 'openrouter/auto',
        routedModel: 'anthropic/claude-sonnet-4.5',
        providerUsed: AIProvider.OpenRouter,
      })
    ).toEqual(['anthropic/claude-sonnet-4.5 · auto router']);
  });

  it('row 3 sibling: the free alias with no routedModel renders the exact alias slug (deliberate pin)', () => {
    // Deliberate pin: the alias-unknown fallback names the alias itself verbatim
    // (`openrouter/free`), alongside the free tag.
    expect(
      buildFooterLines({ modelUsed: FREE_ROUTER_MODEL, providerUsed: AIProvider.OpenRouter })
    ).toEqual(['[openrouter/free](<https://openrouter.ai/openrouter/free>) · 🆓']);
  });

  it('row 3 sibling: the auto alias with no routedModel renders the exact alias slug (deliberate pin)', () => {
    // Deliberate pin: the alias-unknown fallback names the alias itself verbatim
    // (`openrouter/auto`); no router tag renders because the served model is unknown.
    expect(
      buildFooterLines({ modelUsed: AUTO_ROUTER_MODEL, providerUsed: AIProvider.OpenRouter })
    ).toEqual(['[openrouter/auto](<https://openrouter.ai/openrouter/auto>)']);
  });

  it('row 4: guest free model', () => {
    const input: FooterInput = { modelUsed: 'meta-llama/llama-3.3-70b:free', isGuestMode: true };
    expect(visible({ ...input, style: 'words' })).toEqual(['meta-llama/llama-3.3-70b:free · free']);
    expect(visible({ ...input, style: 'compact' })).toEqual(['meta-llama/llama-3.3-70b:free · 🆓']);
  });

  it('row 5 (ask 2): a guest free-router turn names the routed model despite the guest substitution', () => {
    for (const style of ['compact', 'words'] as const) {
      const lines = visible({ ...GUEST_ROUTER, style });
      expect(lines).toEqual(['google/gemma-3-27b:free · free router']);
      expect(lines[0]).toHaveLength(37);
    }
  });

  it('row 6: piggyback admitted', () => {
    const input: FooterInput = {
      modelUsed: 'glm-5.3-flash',
      providerUsed: AIProvider.ZaiCoding,
      isGuestMode: true,
    };
    expect(visible({ ...input, style: 'words' })).toEqual(['glm-5.3-flash · via z.ai · free']);
    expect(visible({ ...input, style: 'compact' })).toEqual(['glm-5.3-flash · via z.ai · 🆓']);
  });

  it('row 7 (ask 3): piggyback denied names the unavailable model on line 2', () => {
    const lines = visible({
      ...GUEST_ROUTER,
      piggybackSkipped: true,
      piggybackModel: 'z-ai/glm-5.3-flash',
    });
    expect(lines).toEqual([
      'google/gemma-3-27b:free · free router',
      'Fallback: z-ai/glm-5.3-flash unavailable',
    ]);
    expect(lines.map(line => line.length)).toEqual([37, 40]);
  });

  it('row 7 sibling: a piggyback model that sanitizes to nothing renders no Fallback line', () => {
    // `()` strips to nothing, so there is no name to give the notice — it is
    // skipped entirely rather than reading `unknown unavailable`.
    const lines = visible({ ...GUEST_ROUTER, piggybackSkipped: true, piggybackModel: '()' });
    expect(lines).toEqual(['google/gemma-3-27b:free · free router']);
  });

  it('row 8: fallback for lack of credit', () => {
    const lines = visible({
      ...GUEST_ROUTER,
      quotaFallback: { fromModel: HAIKU, category: 'credit_exhaustion' },
    });
    expect(lines).toEqual(['google/gemma-3-27b:free · free router', 'Fallback: out of credit']);
  });

  it('row 9: a route swap names the route it left', () => {
    expect(
      visible({
        modelUsed: 'z-ai/glm-5.2',
        providerUsed: AIProvider.OpenRouter,
        fallbackFromProvider: AIProvider.ZaiCoding,
        quotaFallback: { fromModel: 'glm-5.2', category: 'rate_limit' },
      })
    ).toEqual(['z-ai/glm-5.2', 'Fallback: z.ai rate limited']);
  });

  it('row 10: failed on one route carries the reference id', () => {
    expect(
      visible({
        modelUsed: HAIKU,
        failure: { category: ApiErrorCategory.CREDIT_EXHAUSTION, referenceId: 'a1b2c3' },
      })
    ).toEqual([HAIKU, 'Failed: out of credit · ref a1b2c3']);
  });

  it('row 11: both routes failed (missing fallback category falls back to both routes)', () => {
    const lines = visible({
      modelUsed: 'glm-5.2',
      providerUsed: AIProvider.ZaiCoding,
      fallbackProviderAttempted: AIProvider.OpenRouter,
      failure: { category: ApiErrorCategory.SERVER_ERROR, referenceId: 'a1b2c3' },
    });
    expect(lines[1]).toBe('Failed: provider error, both routes · ref a1b2c3');
    expect(lines[1]).toHaveLength(48);
  });

  describe('Failed line multi-attempt wording table', () => {
    it('two different routes with different reason phrases names each route and its own reason', () => {
      const lines = visible({
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: ApiErrorCategory.CREDIT_EXHAUSTION,
        failure: { category: ApiErrorCategory.RATE_LIMIT, referenceId: 'a1b2c3' },
      });
      expect(lines[1]).toBe('Failed: z.ai rate limited, OpenRouter out of credit · ref a1b2c3');
    });

    it('two different routes with the same category collapses into one phrase on both routes', () => {
      const lines = visible({
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: ApiErrorCategory.RATE_LIMIT,
        failure: { category: ApiErrorCategory.RATE_LIMIT },
      });
      expect(lines[1]).toBe('Failed: rate limited on z.ai and OpenRouter');
    });

    it('two different routes with DIFFERENT categories that share a rendered phrase uses "on ... and ..."', () => {
      // server_error and routing_exhausted both render 'provider error'.
      const providerErrorLines = visible({
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: ApiErrorCategory.ROUTING_EXHAUSTED,
        failure: { category: ApiErrorCategory.SERVER_ERROR, referenceId: 'r1' },
      });
      expect(providerErrorLines[1]).toBe('Failed: provider error on z.ai and OpenRouter · ref r1');

      // authentication and key_invalid both render 'key rejected'.
      const keyRejectedLines = visible({
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: 'key_invalid',
        failure: { category: ApiErrorCategory.AUTHENTICATION },
      });
      expect(keyRejectedLines[1]).toBe('Failed: key rejected on z.ai and OpenRouter');
    });

    it('same known route twice (two models) renders ", both models" with the first reason and needs no category', () => {
      const withoutCategory = visible({
        modelUsed: HAIKU,
        providerUsed: AIProvider.OpenRouter,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        failure: { category: ApiErrorCategory.RATE_LIMIT, referenceId: 'r2' },
      });
      expect(withoutCategory[1]).toBe('Failed: rate limited, both models · ref r2');

      // Even when a differing fallback category is present, same-route stays ", both models".
      const withDifferentCategory = visible({
        modelUsed: HAIKU,
        providerUsed: AIProvider.OpenRouter,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: ApiErrorCategory.CREDIT_EXHAUSTION,
        failure: { category: ApiErrorCategory.RATE_LIMIT },
      });
      expect(withDifferentCategory[1]).toBe('Failed: rate limited, both models');
    });

    it('missing or unknown route falls back to ", both routes" even when fallback category is set or equal', () => {
      expect(
        visible({
          modelUsed: HAIKU,
          fallbackProviderAttempted: AIProvider.OpenRouter,
          fallbackFailureCategory: ApiErrorCategory.CREDIT_EXHAUSTION,
          failure: { category: ApiErrorCategory.RATE_LIMIT },
        })[1]
      ).toBe('Failed: rate limited, both routes');

      expect(
        visible({
          modelUsed: HAIKU,
          providerUsed: 'unknown-provider',
          fallbackProviderAttempted: 'unknown-provider',
          fallbackFailureCategory: ApiErrorCategory.CREDIT_EXHAUSTION,
          failure: { category: ApiErrorCategory.RATE_LIMIT },
        })[1]
      ).toBe('Failed: rate limited, both routes');

      expect(
        visible({
          modelUsed: HAIKU,
          providerUsed: AIProvider.ZaiCoding,
          fallbackProviderAttempted: 'unknown-provider',
          fallbackFailureCategory: ApiErrorCategory.CREDIT_EXHAUSTION,
          failure: { category: ApiErrorCategory.RATE_LIMIT },
        })[1]
      ).toBe('Failed: rate limited, both routes');
    });

    it('an unrecognised fallbackFailureCategory renders as "unknown error" through footerFailureReason', () => {
      const lines = visible({
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: 'unrecognised_future_category',
        failure: { category: ApiErrorCategory.RATE_LIMIT },
      });
      expect(lines[1]).toBe('Failed: z.ai rate limited, OpenRouter unknown error');
    });

    it('no second attempt recorded renders the plain single-route failure line', () => {
      const lines = visible({
        modelUsed: HAIKU,
        providerUsed: AIProvider.OpenRouter,
        failure: { category: ApiErrorCategory.RATE_LIMIT },
      });
      expect(lines[1]).toBe('Failed: rate limited');
    });
  });

  it('a failure hides the same turn’s swap notice — Failed wins the one notice slot', () => {
    // buildNoticeLine returns on `failure` before reading the swap fields, so
    // a turn that swapped and then failed renders only the Failed line; this
    // pins that precedence as deliberate.
    expect(
      visible({
        modelUsed: HAIKU,
        quotaFallback: { fromModel: 'glm-5.2', category: 'rate_limit' },
        failure: { category: ApiErrorCategory.SERVER_ERROR, referenceId: 'a1b2c3' },
      })
    ).toEqual([HAIKU, 'Failed: provider error · ref a1b2c3']);
  });

  it('row 12: all modes on — the row that decides the default', () => {
    const input: FooterInput = { modelUsed: HAIKU, ...ALL_MODES };
    const words = visible({ ...input, style: 'words' });
    const compact = visible({ ...input, style: 'compact' });
    expect(words).toEqual(['anthropic/claude-haiku-4.5 · fresh · incognito · auto-reply']);
    expect(words[0]).toHaveLength(59);
    expect(compact).toEqual(['anthropic/claude-haiku-4.5 · 🌱 👻 📍']);
  });

  it('row 13: guest router plus all modes — words drops auto-reply to fit its budget', () => {
    const input: FooterInput = { ...GUEST_ROUTER, ...ALL_MODES };
    const words = visible({ ...input, style: 'words' });
    expect(words).toEqual(['google/gemma-3-27b:free · free router · fresh · incognito']);
    expect(words[0]).toHaveLength(57);
    expect(visible({ ...input, style: 'compact' })).toEqual([
      'google/gemma-3-27b:free · free router · 🌱 👻 📍',
    ]);
  });

  it('row 14: late reply', () => {
    const input: FooterInput = { modelUsed: HAIKU, isLateReply: true };
    expect(visible({ ...input, style: 'words' })).toEqual(['anthropic/claude-haiku-4.5 · late']);
    expect(visible({ ...input, style: 'compact' })).toEqual(['anthropic/claude-haiku-4.5 · ⏰']);
  });

  it('row 15: model hidden keeps the modes on a Mode line', () => {
    const modes = { freshModeEnabled: true, incognitoModeActive: true };
    expect(visible({ style: 'off', modelUsed: HAIKU, ...modes })).toEqual(['Mode: 🌱 👻']);
    expect(visible({ style: 'words', ...modes })).toEqual(['Mode: fresh · incognito']);
  });

  it('row 16: model hidden keeps the fallback notice', () => {
    expect(
      visible({
        style: 'off',
        modelUsed: HAIKU,
        quotaFallback: { fromModel: 'x/y', category: 'credit_exhaustion' },
      })
    ).toEqual(['Fallback: out of credit']);
  });

  it('off keeps the free tag on a non-guest :free serve', () => {
    // The free tag keys off the SERVED model even when the model line is
    // hidden: demotion disclosure rides the footer, so `off` must not lose it.
    expect(visible({ style: 'off', modelUsed: GEMMA_FREE })).toEqual(['Mode: 🆓']);
  });

  it('off keeps the free tag on a non-guest free-router turn whose routed id is not free-suffixed', () => {
    // The free route tag cannot render when the model line is hidden, so the
    // free alias under the CONFIGURED model carries the disclosure instead.
    expect(
      visible({
        style: 'off',
        modelUsed: FREE_ROUTER_MODEL,
        routedModel: 'vendor/model-x',
        providerUsed: AIProvider.OpenRouter,
      })
    ).toEqual(['Mode: 🆓']);
  });

  it('off keeps the late tag on the Mode line', () => {
    expect(visible({ style: 'off', modelUsed: HAIKU, isLateReply: true })).toEqual(['Mode: ⏰']);
  });

  it('off with a failure keeps the Failed line and its reference id', () => {
    expect(
      visible({
        style: 'off',
        modelUsed: HAIKU,
        failure: { category: ApiErrorCategory.TIMEOUT, referenceId: 'r9' },
      })
    ).toEqual(['Failed: timed out · ref r9']);
  });

  it('off with nothing to say renders nothing', () => {
    expect(buildFooterLines({ style: 'off', modelUsed: HAIKU })).toEqual([]);
  });

  it('the guest substitution renders no fallback line', () => {
    expect(visible(GUEST_ROUTER)).toHaveLength(1);
  });

  it('a guest_mode swap on a left z.ai route renders no route-left notice', () => {
    // Defense-in-depth, not a confirmed-bug fix: the demotion announce
    // replaces the guest_mode announce on provider-key events
    // (postRouteLlmAuth.ts demotionAnnounce docstring), so this combination is
    // LIKELY unreachable end-to-end. The gate on the route-left arm exists to
    // make the "guest_mode renders none" composition claim structural.
    expect(
      visible({
        modelUsed: 'z-ai/glm-5.2',
        providerUsed: AIProvider.OpenRouter,
        fallbackFromProvider: AIProvider.ZaiCoding,
        quotaFallback: { fromModel: 'x', category: GUEST_MODE_CATEGORY },
      })
    ).toEqual(['z-ai/glm-5.2']);
  });

  it('a guest_mode swap with an unknown served provider renders no route-left notice either', () => {
    expect(
      visible({
        modelUsed: 'z-ai/glm-5.2',
        fallbackFromProvider: AIProvider.ZaiCoding,
        quotaFallback: { fromModel: 'x', category: GUEST_MODE_CATEGORY },
      })
    ).toEqual(['z-ai/glm-5.2']);
  });

  it('the default style is compact', () => {
    expect(visible({ modelUsed: HAIKU, freshModeEnabled: true })).toEqual([
      'anthropic/claude-haiku-4.5 · 🌱',
    ]);
  });

  it('compact keeps a 60+ char slug untruncated alongside all compact emoji tags on one line', () => {
    const longSlug = 'openrouter-vendor-example/very-long-model-name-with-version-2026:free';
    expect(longSlug.length).toBeGreaterThan(60);

    const lines = buildFooterLines({
      style: 'compact',
      modelUsed: longSlug,
      providerUsed: AIProvider.OpenRouter,
      freshModeEnabled: true,
      incognitoModeActive: true,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`[${longSlug}]`);
    expect(
      visible({
        style: 'compact',
        modelUsed: longSlug,
        providerUsed: AIProvider.OpenRouter,
        freshModeEnabled: true,
        incognitoModeActive: true,
      })
    ).toEqual([`${longSlug} · 🆓 🌱 👻`]);
  });
});

describe('footerModelName', () => {
  it('keeps vendor prefix, :free suffix, and full length without truncating', () => {
    const long = 'vendor/an-extremely-long-model-name-that-overflows';
    expect(footerModelName(long)).toBe(long);
    expect(footerModelName('z-ai/glm-5.3-flash')).toBe('z-ai/glm-5.3-flash');
    expect(footerModelName('google/gemma-3-27b:free')).toBe('google/gemma-3-27b:free');
    expect(footerModelName('glm-5.3-flash')).toBe('glm-5.3-flash');
  });

  it('keeps a trailing-slash id and falls back to unknown when sanitization empties the id', () => {
    expect(footerModelName('trailing/')).toBe('trailing/');
    expect(footerModelName('[]()')).toBe('unknown');
  });

  it('sanitizes a link-shaped id', () => {
    expect(footerModelName('[Free Nitro](http://evil.example)')).toBe(
      'Free Nitrohttp:evil.example'
    );
  });
});

describe('footerFailureReason', () => {
  it('names every ApiErrorCategory with a non-empty reason', () => {
    for (const category of Object.values(ApiErrorCategory)) {
      expect(footerFailureReason(category).length, category).toBeGreaterThan(0);
    }
  });

  it('uses the owner reason map for the decided vocabulary', () => {
    expect(footerFailureReason('quota_exceeded')).toBe('usage limit reached');
    expect(footerFailureReason('rate_limit')).toBe('rate limited');
    expect(footerFailureReason('credit_exhaustion')).toBe('out of credit');
  });

  it('an Object.prototype key is not a category', () => {
    expect(footerFailureReason('constructor')).toBe('unknown error');
  });

  it('resolves every ApiErrorCategory from a decided table, so the unknown fallback is unreachable', () => {
    // The `?? FOOTER_FAILURE_ONLY_REASON.unknown` fallback only fires for a
    // category in NEITHER table. Every enum value must map to at least one
    // decided entry (note: ApiErrorCategory.UNKNOWN's own decided wording IS
    // FOOTER_FAILURE_ONLY_REASON.unknown — that is the table, not the fallback).
    const swap = FOOTER_FALLBACK_REASON as Record<string, string | null | undefined>;
    const only = FOOTER_FAILURE_ONLY_REASON as Record<string, string | undefined>;
    for (const category of Object.values(ApiErrorCategory)) {
      const decided = swap[category] !== undefined || only[category] !== undefined;
      expect(decided, category).toBe(true);
    }
  });
});

describe('fitWordsLine drop order (words budget)', () => {
  const LONG_NAME = 'a'.repeat(50); // head `<name>` alone is 50 ≤ 60
  const OVERFLOWING = {
    style: 'words',
    modelUsed: LONG_NAME,
    providerUsed: AIProvider.ZaiCoding,
    isLateReply: true,
    isAutoResponse: true,
  } satisfies FooterInput;

  it('a line over budget after every smaller drop drops auto-reply, then late, then via z.ai', () => {
    // 50 + via z.ai (11) + late (7) + auto-reply (13) = 81: dropping auto-reply
    // (68) and late (61) still leaves the line over 60, so the via-z.ai route
    // tag goes too and only the head survives.
    expect(visible(OVERFLOWING)).toEqual([LONG_NAME]);
  });

  it('a head alone past the budget renders as-is after every drop', () => {
    const headOnly = 'b'.repeat(70); // 70 > 60 with nothing left to drop
    const lines = visible({ ...OVERFLOWING, modelUsed: headOnly });
    expect(lines).toEqual([headOnly]);
    expect(visibleFooterLength(lines[0])).toBeGreaterThan(60);
  });

  it.each([
    { name: 'fresh', privacy: { freshModeEnabled: true }, word: 'fresh' },
    {
      name: 'off-record',
      privacy: { incognitoModeActive: true, incognitoKind: 'session' as const },
      word: 'off-record',
    },
    {
      name: 'incognito',
      privacy: {
        freshModeEnabled: true,
        incognitoModeActive: true,
        incognitoKind: 'session' as const,
      },
      word: 'incognito',
    },
    {
      name: 'stranger',
      privacy: { incognitoModeActive: true, incognitoKind: 'summon' as const },
      word: 'stranger',
    },
  ])('an over-budget words line still carries the $name privacy word', ({ privacy, word }) => {
    const lines = visible({ ...OVERFLOWING, ...privacy });
    expect(lines[0]).toContain(word);
  });
});

describe('visibleFooterLength', () => {
  it('counts a masked link as its label only', () => {
    expect(visibleFooterLength('[abc](<https://x.example/abc>)')).toBe(3);
  });
});

describe('round trip: stripBotFooters(content + footer) === content', () => {
  const BODY = 'Hello world!\nSecond line.';

  /** Every shape of input the builder takes, crossed with styles below. */
  const SCENARIOS: FooterInput[] = [
    { modelUsed: HAIKU },
    { modelUsed: 'glm-5.2', providerUsed: AIProvider.ZaiCoding },
    { modelUsed: 'openrouter/auto', routedModel: 'anthropic/claude-sonnet-4.5' },
    { modelUsed: 'openrouter/auto' },
    GUEST_ROUTER,
    { ...GUEST_ROUTER, ...ALL_MODES, isLateReply: true },
    { ...GUEST_ROUTER, piggybackSkipped: true, piggybackModel: 'z-ai/glm-5.3-flash' },
    { modelUsed: HAIKU, ...ALL_MODES, isLateReply: true, isGuestMode: true },
    {
      modelUsed: 'z-ai/glm-5.2',
      fallbackFromProvider: AIProvider.ZaiCoding,
      providerUsed: AIProvider.OpenRouter,
    },
    { modelUsed: 'vendor/a-model-name-well-past-the-compact-cap', freshModeEnabled: true },
    { ...ALL_MODES },
    { modelUsed: HAIKU, incognitoModeActive: true, incognitoKind: 'summon' },
    { modelUsed: HAIKU, incognitoModeActive: true, incognitoKind: 'session' },
    {
      modelUsed: HAIKU,
      incognitoModeActive: true,
      incognitoKind: 'session',
      freshModeEnabled: true,
    },
    ...QUOTA_FALLBACK_CATEGORIES.map((category): FooterInput => ({
      modelUsed: 'z-ai/glm-5.2',
      providerUsed: AIProvider.OpenRouter,
      fallbackFromProvider: AIProvider.ZaiCoding,
      quotaFallback: { fromModel: 'glm-5.2', category },
    })),
    ...Object.values(ApiErrorCategory).map((category): FooterInput => ({
      modelUsed: HAIKU,
      fallbackProviderAttempted: AIProvider.OpenRouter,
      failure: { category, referenceId: 'm5abc123' },
      freshModeEnabled: true,
    })),
    // Every Failed line shape from the wording table, with and without a ref.
    ...(['m5abc123', undefined] as const).flatMap((referenceId): FooterInput[] => [
      {
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: ApiErrorCategory.CREDIT_EXHAUSTION,
        failure: { category: ApiErrorCategory.RATE_LIMIT, referenceId },
      },
      {
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.OpenRouter,
        fallbackProviderAttempted: AIProvider.ZaiCoding,
        fallbackFailureCategory: ApiErrorCategory.RATE_LIMIT,
        failure: { category: ApiErrorCategory.CREDIT_EXHAUSTION, referenceId },
      },
      {
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        fallbackFailureCategory: ApiErrorCategory.RATE_LIMIT,
        failure: { category: ApiErrorCategory.RATE_LIMIT, referenceId },
      },
      {
        modelUsed: HAIKU,
        providerUsed: AIProvider.OpenRouter,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        failure: { category: ApiErrorCategory.RATE_LIMIT, referenceId },
      },
      {
        modelUsed: 'glm-5.2',
        providerUsed: AIProvider.ZaiCoding,
        fallbackProviderAttempted: AIProvider.OpenRouter,
        failure: { category: ApiErrorCategory.RATE_LIMIT, referenceId },
      },
      {
        modelUsed: HAIKU,
        providerUsed: AIProvider.OpenRouter,
        failure: { category: ApiErrorCategory.RATE_LIMIT, referenceId },
      },
    ]),
  ];

  const CASES = FOOTER_STYLES.flatMap((style: FooterStyle) =>
    SCENARIOS.map((input, index) => ({ style, index, input: { ...input, style } }))
  );

  it.each(CASES)('$style scenario $index strips back to the body', ({ input }) => {
    const footer = buildFooterLines(input)
      .map(line => `\n-# ${line}`)
      .join('');
    expect(stripBotFooters(BODY + footer)).toBe(BODY);
  });

  it('a user line borrowing a footer label but not its vocabulary survives', () => {
    const userText =
      'Notes\n-# Mode: chaotic\n-# Fallback: plan B\n-# Failed: my exam\n-# Failed: my exam and my driving test';
    expect(stripBotFooters(userText)).toBe(userText);
  });

  describe('presetNotices rendering and round trip', () => {
    const HOSTILE_NAMES: readonly string[] = [
      'Line1\nLine2',
      '[x](http://y)',
      'with `backtick` inside',
      '<@1>',
      'chars *_~| here',
      '日本語プリセット 🎨',
      'a'.repeat(100),
    ];

    it('renders approved updated and unshared sentences in style off and beside a fallback line', () => {
      expect(
        buildFooterLines({
          style: 'off',
          modelUsed: HAIKU,
          presetNotices: [{ presetName: 'Storyteller', changeKind: 'updated' }],
        })
      ).toEqual(['Preset Storyteller was updated — your replies now use the new settings.']);

      expect(
        buildFooterLines({
          style: 'off',
          modelUsed: HAIKU,
          quotaFallback: { fromModel: HAIKU, category: 'rate_limit' },
          presetNotices: [{ presetName: 'Storyteller', changeKind: 'unshared' }],
        })
      ).toEqual([
        'Fallback: rate limited',
        "Preset Storyteller is no longer shared; you'll keep using it.",
      ]);
    });

    it('caps rendered preset notices at MAX_PRESET_NOTICES_PER_REPLY', () => {
      const four: PresetNotice[] = [
        { presetName: 'One', changeKind: 'updated' },
        { presetName: 'Two', changeKind: 'unshared' },
        { presetName: 'Three', changeKind: 'updated' },
        { presetName: 'Four', changeKind: 'updated' },
      ];
      const lines = buildFooterLines({ style: 'off', presetNotices: four });
      expect(lines).toHaveLength(MAX_PRESET_NOTICES_PER_REPLY);
      expect(lines.join('\n')).not.toContain('Four');
    });

    it.each(
      PRESET_NOTICE_KINDS.flatMap(changeKind =>
        HOSTILE_NAMES.map(presetName => ({ changeKind, presetName }))
      )
    )(
      'round-trips $changeKind with hostile name $presetName through stripBotFooters',
      ({ changeKind, presetName }) => {
        for (const style of FOOTER_STYLES) {
          const footer = buildFooterLines({
            style,
            modelUsed: HAIKU,
            presetNotices: [{ presetName, changeKind }],
          })
            .map(line => `\n-# ${line}`)
            .join('');
          expect(stripBotFooters(BODY + footer)).toBe(BODY);
        }
      }
    );

    it('strips multiple preset notices in one footer back to the body', () => {
      const footer = buildFooterLines({
        style: 'compact',
        modelUsed: HAIKU,
        presetNotices: [
          { presetName: 'Alpha', changeKind: 'updated' },
          { presetName: 'Beta', changeKind: 'unshared' },
        ],
      })
        .map(line => `\n-# ${line}`)
        .join('');
      expect(stripBotFooters(BODY + footer)).toBe(BODY);
    });
  });

  describe('mode-ended notices', () => {
    const ENDED_AT = '2026-12-27T15:00:00.000Z';
    const UNIX = 1798383600;
    const ALL_TRANSITIONS: readonly (ModeEndedTransition & {
      expectedSuffix: string;
      expectedPrefix: string;
    })[] = [
      {
        endedMode: 'incognito',
        remainingMode: 'normal',
        expectedPrefix: '👻 Incognito for ',
        expectedSuffix: 'From this reply on, chats are remembered again.',
      },
      {
        endedMode: 'offRecord',
        remainingMode: 'normal',
        expectedPrefix: '🤫 Off the record with ',
        expectedSuffix: 'From this reply on, chats are remembered again.',
      },
      {
        endedMode: 'fresh',
        remainingMode: 'normal',
        expectedPrefix: '🌱 Fresh mode for ',
        expectedSuffix: 'From this reply on, it uses what it remembers about you.',
      },
      {
        endedMode: 'incognito',
        remainingMode: 'offRecord',
        expectedPrefix: '👻 Incognito for ',
        expectedSuffix: "You're still off the record.",
      },
      {
        endedMode: 'incognito',
        remainingMode: 'fresh',
        expectedPrefix: '👻 Incognito for ',
        expectedSuffix: 'Fresh mode is still on; chats are remembered again.',
      },
    ];

    it.each(ALL_TRANSITIONS)(
      'renders exact approved line for $endedMode -> $remainingMode',
      ({ endedMode, remainingMode, expectedPrefix, expectedSuffix }) => {
        const notice = {
          endedMode,
          remainingMode,
          characterName: 'Lilith',
          scope: 'character',
          endedAt: ENDED_AT,
        } as ModeEndedFooterNotice;
        expect(buildFooterLines({ style: 'off', modeEnded: notice })).toEqual([
          `${expectedPrefix}Lilith ended <t:${UNIX}:R>. ${expectedSuffix}`,
        ]);
      }
    );

    it('renders "all characters" when scope is all', () => {
      expect(
        buildFooterLines({
          style: 'off',
          modeEnded: {
            endedMode: 'incognito',
            remainingMode: 'normal',
            characterName: 'Ignored Name',
            scope: 'all',
            endedAt: ENDED_AT,
          },
        })
      ).toEqual([
        `👻 Incognito for all characters ended <t:${UNIX}:R>. From this reply on, chats are remembered again.`,
      ]);
    });

    it('orders modeEnded after model/fallback and before presetNotices in every style', () => {
      const modeEnded: ModeEndedFooterNotice = {
        endedMode: 'fresh',
        remainingMode: 'normal',
        characterName: 'Lilith',
        scope: 'character',
        endedAt: ENDED_AT,
      };
      for (const style of FOOTER_STYLES) {
        const lines = buildFooterLines({
          style,
          modelUsed: HAIKU,
          quotaFallback: { fromModel: HAIKU, category: 'rate_limit' },
          modeEnded,
          presetNotices: [{ presetName: 'Storyteller', changeKind: 'updated' }],
        });
        const endedLine = `🌱 Fresh mode for Lilith ended <t:${UNIX}:R>. From this reply on, it uses what it remembers about you.`;
        const presetLine =
          'Preset Storyteller was updated — your replies now use the new settings.';
        expect(lines.at(-2)).toBe(endedLine);
        expect(lines.at(-1)).toBe(presetLine);
      }
    });

    it.each(
      ALL_TRANSITIONS.flatMap(transition =>
        HOSTILE_NAMES.map(characterName => ({ transition, characterName }))
      )
    )(
      'round-trips $transition.endedMode -> $transition.remainingMode with hostile name $characterName through stripBotFooters',
      ({ transition, characterName }) => {
        const notice = {
          endedMode: transition.endedMode,
          remainingMode: transition.remainingMode,
          characterName,
          scope: 'character',
          endedAt: ENDED_AT,
        } as ModeEndedFooterNotice;
        for (const style of FOOTER_STYLES) {
          const footer = buildFooterLines({ style, modelUsed: HAIKU, modeEnded: notice })
            .map(line => `\n-# ${line}`)
            .join('');
          expect(stripBotFooters(BODY + footer)).toBe(BODY);
        }
      }
    );

    it('omits the line when endedAt is invalid or before epoch', () => {
      for (const endedAt of ['not-a-date', '1969-12-31T23:59:59.000Z']) {
        expect(
          buildFooterLines({
            style: 'off',
            modeEnded: {
              endedMode: 'fresh',
              remainingMode: 'normal',
              characterName: 'Lilith',
              scope: 'character',
              endedAt,
            },
          })
        ).toEqual([]);
      }
    });
  });
});

describe('footerHasModeTag', () => {
  it.each(['compact', 'words', 'off'] as const)(
    'finds incognito in a %s footer and not fresh when fresh is off',
    style => {
      const footer = buildFooterLines({ style, modelUsed: HAIKU, incognitoModeActive: true })
        .map(line => `-# ${line}`)
        .join('\n');
      const content = `Reply text\n${footer}`;
      expect(footerHasModeTag(content, 'incognito')).toBe(true);
      expect(footerHasModeTag(content, 'fresh')).toBe(false);
    }
  );

  it('ignores the tag word in reply text and in a user line', () => {
    expect(footerHasModeTag('I went incognito 👻\n-# Mode: chaotic incognito', 'incognito')).toBe(
      false
    );
  });

  it('a route-tag tail does not match a mode tag whose word it contains', () => {
    // `free router` tokenizes into `free` on a naive split, so a free-router
    // line that rendered no free tag would read as carrying one. The line must
    // be the rendered link form — the whole-line matcher accepts no other.
    for (const style of ['compact', 'words'] as const) {
      const footer = buildFooterLines({ ...GUEST_ROUTER, style })
        .map(line => `-# ${line}`)
        .join('\n');
      expect(footer).toContain('free router');
      expect(footerHasModeTag(footer, 'free')).toBe(false);
    }
  });

  it('finds mode tags on a bare-link footer whose model slug contains a colon (:free)', () => {
    const footer = buildFooterLines({ style: 'compact', modelUsed: GEMMA_FREE })
      .map(line => `-# ${line}`)
      .join('\n');
    expect(footerHasModeTag(`Reply\n${footer}`, 'free')).toBe(true);
    expect(footerHasModeTag(`Reply\n${footer}`, 'incognito')).toBe(false);
  });

  it('still finds mode tags on legacy Model: footer lines', () => {
    const legacy = 'Reply\n-# Model: [claude-haiku-4.5](<https://x.example/m>) · 👻';
    expect(footerHasModeTag(legacy, 'incognito')).toBe(true);
    expect(footerHasModeTag(legacy, 'fresh')).toBe(false);
  });

  it('does not match a mode word inside the model slug itself', () => {
    const line = '-# [vendor/incognito](<https://openrouter.ai/vendor/incognito>) · 🌱';
    expect(footerHasModeTag(line, 'incognito')).toBe(false);
    expect(footerHasModeTag(line, 'fresh')).toBe(true);
  });
});

describe('privacy tags from the switches and the incognito kind', () => {
  // One row per branch of the privacy-tag table in footerLines.ts.
  const ROWS: { name: string; input: FooterInput; tags: FooterModeTag[] }[] = [
    { name: 'not active, fresh on', input: { freshModeEnabled: true }, tags: ['fresh'] },
    { name: 'not active, fresh off', input: {}, tags: [] },
    {
      name: 'summon, fresh on',
      input: { incognitoModeActive: true, incognitoKind: 'summon', freshModeEnabled: true },
      tags: ['stranger'],
    },
    {
      name: 'summon, fresh off',
      input: { incognitoModeActive: true, incognitoKind: 'summon' },
      tags: ['stranger'],
    },
    {
      name: 'session, fresh on',
      input: { incognitoModeActive: true, incognitoKind: 'session', freshModeEnabled: true },
      tags: ['incognito'],
    },
    {
      name: 'session, fresh off',
      input: { incognitoModeActive: true, incognitoKind: 'session' },
      tags: ['offRecord'],
    },
    {
      name: 'absent kind, fresh on (as today)',
      input: { incognitoModeActive: true, freshModeEnabled: true },
      tags: ['fresh', 'incognito'],
    },
    {
      name: 'absent kind, fresh off (as today)',
      input: { incognitoModeActive: true },
      tags: ['incognito'],
    },
  ];
  const PRIVACY_TAGS: FooterModeTag[] = ['fresh', 'offRecord', 'incognito', 'stranger'];

  it.each(ROWS.flatMap(row => FOOTER_STYLES.map(style => ({ ...row, style }))))(
    '$name in the $style style',
    ({ input, tags, style }) => {
      const content = buildFooterLines({ ...input, style, modelUsed: HAIKU })
        .map(line => `-# ${line}`)
        .join('\n');
      for (const tag of PRIVACY_TAGS) {
        expect(footerHasModeTag(content, tag), tag).toBe(tags.includes(tag));
      }
    }
  );
});
