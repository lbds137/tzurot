/**
 * ESLint Rule: no-raw-entity-glyphs
 *
 * The entity-glyph adoption ratchet (platform-portable-ux-design §4.5,
 * vocabulary-registry adoption): the entity register (`ENTITY_EMOJI` in
 * `@tzurot/common-types` uxVocabulary — 🎭 character, 🧠 memory, …) is the one
 * source of each entity's glyph. A raw copy of one of those glyphs in a string
 * literal either re-derives the registry by hand (drift waiting to happen) or
 * reuses the glyph for a different meaning (a register collision, design-system
 * spec §2.2). Both are what this rule stops from growing.
 *
 * What is flagged (anywhere under `services/bot-client/src/`, excluding
 * `*.test.ts`, `*.spec.ts` and `__tests__/`):
 *   - Every string `Literal` and every `TemplateLiteral` whose text (cooked
 *     quasi text, raw as fallback) contains at least one entity-register glyph.
 *     One violation per literal node, however many glyphs it carries. No
 *     position restriction: titles, labels, embed fields, constants alike.
 *
 * Matching: U+FE0F (variation selector-16) is stripped from both the glyph set
 * and the scanned text, so the emoji-presentation and text-presentation forms
 * of a glyph (e.g. the gear with and without U+FE0F) both match. Substring
 * match on the normalized strings.
 *
 * What is NOT flagged: badge/legend glyphs (`AUTOCOMPLETE_BADGES`, ⚠️ …) — they
 * deliberately reuse glyphs across registers, so including them would
 * false-positive. Files outside bot-client src, and test files.
 *
 * The glyph set is hardcoded here (the plugin loads at config time and must not
 * depend on another package's dist being fresh); the colocated test asserts it
 * equals `Object.values(ENTITY_EMOJI)` after normalization, so registry drift
 * fails a test instead of silently narrowing the rule.
 *
 * Overlap with `no-raw-content-literals` is deliberate and independent: that
 * rule measures any raw copy at a Discord content position, this one measures
 * glyph identity anywhere. A literal may count in both budgets; migrating copy
 * onto the catalog shrinks both.
 *
 * Grandfathering: `entity-glyph-allowlist.ts` maps file → violation budget
 * (shrink-only). A file at or under its budget reports nothing; one over
 * budget reports EVERY violation so the author sees the full candidate set.
 */

import type { Rule } from 'eslint';
import { ENTITY_GLYPH_ALLOWLIST } from './entity-glyph-allowlist.js';

/**
 * The entity register's glyphs, byte-identical to `ENTITY_EMOJI`'s values
 * (U+FE0F included where the registry has it). Exported for the
 * registry-equality test.
 */
export const ENTITY_GLYPHS: readonly string[] = [
  '🎭', // character
  '👤', // persona
  '⚙️', // preset
  '🧠', // memory
  '📜', // history
  '📍', // channel
  '🤖', // model
  '🎤', // voice
  '💳', // apiKey
  '🚫', // denial
  '🔗', // shapes
  '🏷️', // alias
];

/** Strip U+FE0F (variation selector-16) so both presentation forms compare equal. */
export function normalizeGlyphs(text: string): string {
  return text.replaceAll('\u{FE0F}', '');
}

const NORMALIZED_GLYPHS = ENTITY_GLYPHS.map(normalizeGlyphs);

const BOT_CLIENT_SRC_MARKER = 'services/bot-client/src/';

/**
 * The repo-relative path of the linted file (forward slashes), or null when
 * the file is outside bot-client src or is a test file. Suffix-matching from
 * the marker keeps the rule cwd-independent (lint-staged invokes eslint from
 * varying working directories).
 */
function scopedRelativePath(filename: string): string | null {
  const normalized = filename.replace(/\\/g, '/');
  const at = normalized.indexOf(BOT_CLIENT_SRC_MARKER);
  if (at === -1) {
    return null;
  }
  const relPath = normalized.slice(at);
  if (
    relPath.endsWith('.test.ts') ||
    relPath.endsWith('.spec.ts') ||
    relPath.includes('/__tests__/')
  ) {
    return null;
  }
  return relPath;
}

/** The entity glyphs (registry form) found in `text`, in registry order. */
function matchedGlyphs(text: string): string[] {
  const normalized = normalizeGlyphs(text);
  return ENTITY_GLYPHS.filter((_, i) => normalized.includes(NORMALIZED_GLYPHS[i]));
}

interface TemplateQuasi {
  value: { raw: string; cooked?: string | null };
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow raw entity-register glyphs in bot-client string literals — compose through entityTitle()/ENTITY_EMOJI',
      recommended: true,
    },
    messages: {
      rawEntityGlyph:
        'Raw entity-register glyph {{glyph}} in a string literal. If it names the entity, ' +
        'compose through entityTitle()/ENTITY_EMOJI (@tzurot/common-types uxVocabulary); if ' +
        'the glyph is reused for another meaning, that is a register collision (design-system ' +
        'spec §2.2) to resolve, not to grandfather. This file has {{count}} against a budget ' +
        'of {{budget}} (entity-glyph-allowlist.ts, shrink-only).',
    },
    schema: [],
  },

  create(context) {
    const relPath = scopedRelativePath(context.filename);
    if (relPath === null) {
      return {};
    }
    const budget = ENTITY_GLYPH_ALLOWLIST[relPath] ?? 0;

    const violations: { node: Rule.Node; glyphs: string[] }[] = [];

    function check(node: Rule.Node, text: string): void {
      const glyphs = matchedGlyphs(text);
      if (glyphs.length > 0) {
        violations.push({ node, glyphs });
      }
    }

    return {
      Literal(node) {
        if (typeof node.value === 'string') {
          check(node, node.value);
        }
      },

      TemplateLiteral(node) {
        const quasis = node.quasis as unknown as TemplateQuasi[];
        check(node, quasis.map(q => q.value.cooked ?? q.value.raw).join(''));
      },

      'Program:exit'() {
        if (violations.length <= budget) {
          return;
        }
        for (const { node, glyphs } of violations) {
          context.report({
            node,
            messageId: 'rawEntityGlyph',
            data: {
              glyph: glyphs.join(' '),
              count: String(violations.length),
              budget: String(budget),
            },
          });
        }
      },
    };
  },
};

export default rule;
