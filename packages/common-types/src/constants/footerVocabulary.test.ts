/**
 * Tests for the footer vocabulary module's OWN invariants: the closed style
 * set, the render-order/tag-table consistency, the token hygiene the mode-tag
 * joins rely on, the regex/line safety of the values discord.ts interpolates
 * RAW into its strip patterns, the reason-phrase alternation, the
 * owner-approved guest_mode composition, and the escape helper. The builder's
 * behavior (reason-map wordings, per-category completeness, line shapes, the
 * strip round trip) is pinned in `footerLines.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FOOTER_STYLE,
  FOOTER_FALLBACK_REASON,
  FOOTER_FAILURE_ONLY_REASON,
  FOOTER_LABELS,
  FOOTER_MODE_ENDED_ENTRIES,
  FOOTER_MODE_TAG_ORDER,
  FOOTER_MODE_TAGS,
  FOOTER_STYLES,
  FOOTER_TRANSCRIPT_PREFIX,
  FOOTER_UNAVAILABLE,
  escapeFooterRegex,
  footerReasonPhrases,
} from './footerVocabulary.js';

describe('closed style set', () => {
  it('contains exactly compact, words, off in that order', () => {
    expect([...FOOTER_STYLES]).toEqual(['compact', 'words', 'off']);
  });

  it("defaults to 'compact', and the default is a member", () => {
    expect(DEFAULT_FOOTER_STYLE).toBe('compact');
    expect(FOOTER_STYLES).toContain(DEFAULT_FOOTER_STYLE);
  });
});

describe('mode-tag order matches the tag table', () => {
  it('FOOTER_MODE_TAG_ORDER is Object.keys(FOOTER_MODE_TAGS), element-for-element', () => {
    expect([...FOOTER_MODE_TAG_ORDER]).toEqual(Object.keys(FOOTER_MODE_TAGS));
  });
});

describe('mode-tag tokens hold no whitespace', () => {
  it('every word and emoji token is whitespace-free', () => {
    for (const [tag, { word, emoji }] of Object.entries(FOOTER_MODE_TAGS)) {
      expect(word, tag).not.toMatch(/\s/);
      expect(emoji, tag).not.toMatch(/\s/);
    }
  });
});

describe('mode-tag tokens are unique', () => {
  it('no key, word or emoji repeats across the tag table', () => {
    const keys = Object.keys(FOOTER_MODE_TAGS);
    const tokens = Object.values(FOOTER_MODE_TAGS).flatMap(({ word, emoji }) => [word, emoji]);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(tokens).size).toBe(tokens.length);
  });
});

describe('privacy mode tags', () => {
  const PRIVACY_TAGS = ['fresh', 'offRecord', 'incognito', 'stranger'] as const;

  it('use emoji with no variation selector', () => {
    for (const tag of PRIVACY_TAGS) {
      expect(FOOTER_MODE_TAGS[tag].emoji, tag).not.toContain('\uFE0F');
    }
  });
});

describe('raw-interpolated values are regex/line safe', () => {
  // discord.ts interpolates ONLY the FOOTER_LABELS values,
  // FOOTER_TRANSCRIPT_PREFIX, and FOOTER_UNAVAILABLE raw into its strip-pattern
  // RegExp sources; every other vocabulary value (mode words/emojis, reason
  // phrases, separator, z.ai prefix, both-routes suffix, model URL origins)
  // passes through escapeFooterRegex before joining, and FOOTER_ROUTE_TAGS
  // never reaches a regex anywhere.
  const RAW_VALUES = [
    ...Object.values(FOOTER_LABELS),
    FOOTER_TRANSCRIPT_PREFIX,
    FOOTER_UNAVAILABLE,
  ];

  it('holds no regex metacharacter', () => {
    for (const value of RAW_VALUES) {
      expect(value, value).not.toMatch(/[\\^$.|?*+()[\]{}]/);
    }
  });

  it('holds no footer marker and no newline', () => {
    for (const value of RAW_VALUES) {
      expect(value, value).not.toContain('-#');
      expect(value, value).not.toMatch(/\r|\n/);
    }
  });
});

describe('footerReasonPhrases', () => {
  it('returns each distinct phrase exactly once (model refused backs three categories)', () => {
    const phrases = footerReasonPhrases();
    expect(new Set(phrases).size).toBe(phrases.length);
    expect(phrases.filter(phrase => phrase === 'model refused')).toHaveLength(1);
  });

  it('equals the union of the non-null fallback reasons and the failure-only reasons', () => {
    const expected = new Set([
      ...Object.values(FOOTER_FALLBACK_REASON).filter((value): value is string => value !== null),
      ...Object.values(FOOTER_FAILURE_ONLY_REASON),
    ]);
    expect([...footerReasonPhrases()].sort()).toEqual([...expected].sort());
  });

  it('orders longest first (regex alternation order)', () => {
    const lengths = footerReasonPhrases().map(phrase => phrase.length);
    for (let i = 1; i < lengths.length; i++) {
      expect(lengths[i - 1], `positions ${i - 1}->${i}`).toBeGreaterThanOrEqual(lengths[i]);
    }
  });
});

describe('guest_mode composition', () => {
  it('maps guest_mode to null — the substitution renders no fallback line, the free tag carries it', () => {
    expect(FOOTER_FALLBACK_REASON.guest_mode).toBeNull();
  });
});

describe('escapeFooterRegex', () => {
  it.each([
    ['backslash', '\\', '\\\\'],
    ['caret', '^', '\\^'],
    ['dollar', '$', '\\$'],
    ['dot', '.', '\\.'],
    ['pipe', '|', '\\|'],
    ['question', '?', '\\?'],
    ['star', '*', '\\*'],
    ['plus', '+', '\\+'],
    ['open paren', '(', '\\('],
    ['close paren', ')', '\\)'],
    ['open bracket', '[', '\\['],
    ['close bracket', ']', '\\]'],
    ['open brace', '{', '\\{'],
    ['close brace', '}', '\\}'],
  ])('escapes %s', (_name, raw, escaped) => {
    expect(escapeFooterRegex(raw)).toBe(escaped);
  });

  it('leaves plain alphanumeric words unchanged', () => {
    expect(escapeFooterRegex('auto-reply Model9')).toBe('auto-reply Model9');
  });

  it('round-trips a metachar-bearing literal as an exact match only', () => {
    const literal = 'a.b(c)';
    const escaped = escapeFooterRegex(literal);
    // The embed shape discord.ts builds — the escaped literal after a prefix
    // anchor — matches the literal itself.
    expect(new RegExp(`(?:^)${escaped}`).test(literal)).toBe(true);
    // Exactness needs the full-match view: every regex prefix-matches, so an
    // appended character is only defeated with an end anchor.
    const whole = new RegExp(`^(?:${escaped})$`);
    expect(whole.test(literal)).toBe(true);
    expect(whole.test(`${literal}x`)).toBe(false);
  });
});

describe('FOOTER_MODE_ENDED_ENTRIES', () => {
  it('pairs each ended-line prefix with its mode-tag emoji and covers all 5 suffixes', () => {
    expect(
      FOOTER_MODE_ENDED_ENTRIES.incognito.prefix.startsWith(FOOTER_MODE_TAGS.incognito.emoji)
    ).toBe(true);
    expect(
      FOOTER_MODE_ENDED_ENTRIES.offRecord.prefix.startsWith(FOOTER_MODE_TAGS.offRecord.emoji)
    ).toBe(true);
    expect(FOOTER_MODE_ENDED_ENTRIES.fresh.prefix.startsWith(FOOTER_MODE_TAGS.fresh.emoji)).toBe(
      true
    );
    const totalSuffixes = Object.values(FOOTER_MODE_ENDED_ENTRIES).reduce(
      (sum, entry) => sum + entry.suffixes.length,
      0
    );
    expect(totalSuffixes).toBe(5);
  });
});
