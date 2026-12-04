/**
 * Tests for the response footer builder: the design matrix (one case per
 * scenario row, both styles), the words-style budget, and the round trip
 * through `stripBotFooters` that guards against a stale strip pattern.
 */

import { describe, it, expect } from 'vitest';
import {
  COMPACT_MODEL_NAME_MAX,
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
  type FooterStyle,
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
        'Model: claude-haiku-4.5',
      ]);
    }
  });

  it('row 1: the link keeps the full model id and renders as a masked link', () => {
    expect(buildFooterLines({ modelUsed: HAIKU, providerUsed: AIProvider.OpenRouter })).toEqual([
      'Model: [claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)',
    ]);
  });

  it('row 2: BYOK z.ai', () => {
    expect(visible({ modelUsed: 'glm-5.2', providerUsed: AIProvider.ZaiCoding })).toEqual([
      'Model: glm-5.2 · via z.ai',
    ]);
  });

  it('row 3: BYOK auto router names the routed model', () => {
    expect(
      visible({
        modelUsed: 'openrouter/auto',
        routedModel: 'anthropic/claude-sonnet-4.5',
        providerUsed: AIProvider.OpenRouter,
      })
    ).toEqual(['Model: claude-sonnet-4.5 · auto router']);
  });

  it('row 3 sibling: the free alias with no routedModel renders the alias short label (deliberate pin)', () => {
    // Deliberate pin: the alias-unknown fallback names the alias itself, so
    // footerModelName renders the short label `free` — the `free · 🆓`
    // redundancy is accepted.
    expect(
      buildFooterLines({ modelUsed: FREE_ROUTER_MODEL, providerUsed: AIProvider.OpenRouter })
    ).toEqual(['Model: [free](<https://openrouter.ai/openrouter/free>) · 🆓']);
  });

  it('row 3 sibling: the auto alias with no routedModel renders the alias short label (deliberate pin)', () => {
    // Deliberate pin: the alias-unknown fallback names the alias itself, so
    // footerModelName renders the short label `auto`; no router tag renders
    // because the served model is unknown.
    expect(
      buildFooterLines({ modelUsed: AUTO_ROUTER_MODEL, providerUsed: AIProvider.OpenRouter })
    ).toEqual(['Model: [auto](<https://openrouter.ai/openrouter/auto>)']);
  });

  it('row 4: guest free model', () => {
    const input: FooterInput = { modelUsed: 'meta-llama/llama-3.3-70b:free', isGuestMode: true };
    expect(visible({ ...input, style: 'words' })).toEqual(['Model: llama-3.3-70b · free']);
    expect(visible({ ...input, style: 'compact' })).toEqual(['Model: llama-3.3-70b · 🆓']);
  });

  it('row 5 (ask 2): a guest free-router turn names the routed model despite the guest substitution', () => {
    for (const style of ['compact', 'words'] as const) {
      const lines = visible({ ...GUEST_ROUTER, style });
      expect(lines).toEqual(['Model: gemma-3-27b · free router']);
      expect(lines[0]).toHaveLength(32);
    }
  });

  it('row 6: piggyback admitted', () => {
    const input: FooterInput = {
      modelUsed: 'glm-5.3-flash',
      providerUsed: AIProvider.ZaiCoding,
      isGuestMode: true,
    };
    expect(visible({ ...input, style: 'words' })).toEqual([
      'Model: glm-5.3-flash · via z.ai · free',
    ]);
    expect(visible({ ...input, style: 'compact' })).toEqual([
      'Model: glm-5.3-flash · via z.ai · 🆓',
    ]);
  });

  it('row 7 (ask 3): piggyback denied names the unavailable model on line 2', () => {
    const lines = visible({
      ...GUEST_ROUTER,
      piggybackSkipped: true,
      piggybackModel: 'z-ai/glm-5.3-flash',
    });
    expect(lines).toEqual([
      'Model: gemma-3-27b · free router',
      'Fallback: glm-5.3-flash unavailable',
    ]);
    expect(lines.map(line => line.length)).toEqual([32, 35]);
  });

  it('row 7 sibling: a piggyback model that sanitizes to nothing renders no Fallback line', () => {
    // `()` strips to nothing, so there is no name to give the notice — it is
    // skipped entirely rather than reading `unknown unavailable`.
    const lines = visible({ ...GUEST_ROUTER, piggybackSkipped: true, piggybackModel: '()' });
    expect(lines).toEqual(['Model: gemma-3-27b · free router']);
  });

  it('row 8: fallback for lack of credit', () => {
    const lines = visible({
      ...GUEST_ROUTER,
      quotaFallback: { fromModel: HAIKU, category: 'credit_exhaustion' },
    });
    expect(lines).toEqual(['Model: gemma-3-27b · free router', 'Fallback: out of credit']);
  });

  it('row 9: a route swap names the route it left', () => {
    expect(
      visible({
        modelUsed: 'z-ai/glm-5.2',
        providerUsed: AIProvider.OpenRouter,
        fallbackFromProvider: AIProvider.ZaiCoding,
        quotaFallback: { fromModel: 'glm-5.2', category: 'rate_limit' },
      })
    ).toEqual(['Model: glm-5.2', 'Fallback: z.ai rate limited']);
  });

  it('row 10: failed on one route carries the reference id', () => {
    expect(
      visible({
        modelUsed: HAIKU,
        failure: { category: ApiErrorCategory.CREDIT_EXHAUSTION, referenceId: 'a1b2c3' },
      })
    ).toEqual(['Model: claude-haiku-4.5', 'Failed: out of credit · ref a1b2c3']);
  });

  it('row 11: both routes failed', () => {
    const lines = visible({
      modelUsed: 'glm-5.2',
      providerUsed: AIProvider.ZaiCoding,
      fallbackProviderAttempted: AIProvider.OpenRouter,
      failure: { category: ApiErrorCategory.SERVER_ERROR, referenceId: 'a1b2c3' },
    });
    expect(lines[1]).toBe('Failed: provider error, both routes · ref a1b2c3');
    expect(lines[1]).toHaveLength(48);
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
    ).toEqual(['Model: claude-haiku-4.5', 'Failed: provider error · ref a1b2c3']);
  });

  it('row 12: all modes on — the row that decides the default', () => {
    const input: FooterInput = { modelUsed: HAIKU, ...ALL_MODES };
    const words = visible({ ...input, style: 'words' });
    const compact = visible({ ...input, style: 'compact' });
    expect(words).toEqual(['Model: claude-haiku-4.5 · fresh · incognito · auto-reply']);
    expect(words[0]).toHaveLength(56);
    expect(compact).toEqual(['Model: claude-haiku-4.5 · 🌱 👻 📍']);
  });

  it('row 13: guest router plus all modes — words drops auto-reply to fit its budget', () => {
    const input: FooterInput = { ...GUEST_ROUTER, ...ALL_MODES };
    const words = visible({ ...input, style: 'words' });
    expect(words).toEqual(['Model: gemma-3-27b · free router · fresh · incognito']);
    expect(words[0]).toHaveLength(52);
    expect(visible({ ...input, style: 'compact' })).toEqual([
      'Model: gemma-3-27b · free router · 🌱 👻 📍',
    ]);
  });

  it('row 14: late reply', () => {
    const input: FooterInput = { modelUsed: HAIKU, isLateReply: true };
    expect(visible({ ...input, style: 'words' })).toEqual(['Model: claude-haiku-4.5 · late']);
    expect(visible({ ...input, style: 'compact' })).toEqual(['Model: claude-haiku-4.5 · ⏰']);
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
    ).toEqual(['Model: glm-5.2']);
  });

  it('a guest_mode swap with an unknown served provider renders no route-left notice either', () => {
    expect(
      visible({
        modelUsed: 'z-ai/glm-5.2',
        fallbackFromProvider: AIProvider.ZaiCoding,
        quotaFallback: { fromModel: 'x', category: GUEST_MODE_CATEGORY },
      })
    ).toEqual(['Model: glm-5.2']);
  });

  it('the default style is compact', () => {
    expect(visible({ modelUsed: HAIKU, freshModeEnabled: true })).toEqual([
      'Model: claude-haiku-4.5 · 🌱',
    ]);
  });
});

describe('footerModelName', () => {
  it('truncates a long name in compact only, keeping words whole', () => {
    const long = 'vendor/an-extremely-long-model-name-that-overflows';
    const compact = footerModelName(long, 'compact');
    expect(compact).toBe(
      `${'an-extremely-long-model-name-that-overflows'.slice(0, COMPACT_MODEL_NAME_MAX)}…`
    );
    expect(footerModelName(long, 'words')).toBe('an-extremely-long-model-name-that-overflows');
  });

  it('keeps a full id when dropping the vendor prefix would leave nothing', () => {
    expect(footerModelName('trailing/', 'words')).toBe('trailing/');
    expect(footerModelName('[]()', 'words')).toBe('unknown');
  });

  it('sanitizes a link-shaped id', () => {
    expect(footerModelName('[Free Nitro](http://evil.example)', 'words')).toBe(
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
  const LONG_NAME = 'a'.repeat(50); // head `Model: <name>` alone is 57 ≤ 60
  const OVERFLOWING = {
    style: 'words',
    modelUsed: LONG_NAME,
    providerUsed: AIProvider.ZaiCoding,
    isLateReply: true,
    isAutoResponse: true,
  } satisfies FooterInput;

  it('a line over budget after every smaller drop drops auto-reply, then late, then via z.ai', () => {
    // 57 + via z.ai (11) + late (7) + auto-reply (13) = 88: dropping auto-reply
    // (75) and late (68) still leaves the line over 60, so the via-z.ai route
    // tag goes too and only the head survives.
    expect(visible(OVERFLOWING)).toEqual([`Model: ${LONG_NAME}`]);
  });

  it('a head alone past the budget renders as-is after every drop', () => {
    const headOnly = `Model: ${'b'.repeat(70)}`; // 77 > 60 with nothing left to drop
    const lines = visible({ ...OVERFLOWING, modelUsed: 'b'.repeat(70) });
    expect(lines).toEqual([headOnly]);
    expect(visibleFooterLength(lines[0])).toBeGreaterThan(60);
  });
});

describe('visibleFooterLength', () => {
  it('counts a masked link as its label only', () => {
    expect(visibleFooterLength('Model: [abc](<https://x.example/abc>)')).toBe(10);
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
    const userText = 'Notes\n-# Mode: chaotic\n-# Fallback: plan B\n-# Failed: my exam';
    expect(stripBotFooters(userText)).toBe(userText);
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
});
