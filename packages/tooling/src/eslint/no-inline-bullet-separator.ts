/**
 * ESLint Rule: no-inline-bullet-separator
 *
 * The list-grammar separator ratchet (design-system spec §2.5 "`·` = the inline
 * separator", §2.4 "retire `•` … as separator"): an inline `•` in bot-client
 * user-facing text is a separator, and the separator is ` · ` (FOOTER_SEPARATOR
 * in `@tzurot/common-types/constants/footerVocabulary`). Line-leading `• ` bullet
 * markers stay sanctioned (`LISTING_BULLET` in
 * `services/bot-client/src/utils/browse/multiSelectBatch.ts`); this rule stops
 * NEW inline separators from appearing.
 *
 * What is flagged (anywhere under `services/bot-client/src/`, excluding test,
 * mock and test-support files; scope is `botClientRelativePath` in
 * `bot-client-scope.ts`). One violation per node: a string Literal or a
 * TemplateLiteral is reported at most once, however many `•` it holds.
 *   - The node's text: a string Literal's value, or a TemplateLiteral's cooked
 *     quasis joined with a placeholder (U+FFFC) standing for each expression.
 *   - A `•` (U+2022) is a MARKER when everything between the preceding `\n` (or
 *     the text start) and the `•` is whitespace. Any other `•` is INLINE.
 *   - Context override: a string Literal, or a TemplateLiteral with no
 *     expressions, is ALWAYS inline when it contains `•` and it is the first
 *     argument of a `.join(…)` call (`parts.join(' • ')`).
 *   - `+` continuation: a Literal or TemplateLiteral that is the RIGHT operand of
 *     a `+` takes its line prefix from the tail text of the left side (the tail
 *     of a `+` left side is the tail of its right operand; a Literal or
 *     TemplateLiteral is its own text; anything else is one placeholder char).
 *     The marker test then runs on that combined text, so `a + ' • ' + b` and
 *     `'x ' + '• y'` are inline, while `'x\n' + '• y'` (a bullet that starts a
 *     line) is a marker. The leftmost operand of `+` keeps the normal test, so
 *     `'• ' + x` is a marker.
 *   Comments are not AST nodes and never count.
 *
 * Deliberately NOT linted: `→` (old → new) and `—` (em dash, e.g. channel —
 * character). They are mostly semantic, and an AST rule cannot tell them from
 * separators.
 *
 * Grandfathering: `inline-bullet-allowlist.ts` maps file → violation budget
 * (shrink-only). A file at or under its budget reports nothing; one over budget
 * reports EVERY violation so the author sees the full candidate set.
 *
 * Known gaps: the `•` match is a literal character search on the node's cooked
 * text, so a bullet assembled across separate literals (`'•' + ' '` as two
 * nodes, the `•` alone as the left operand) and a `•` produced by a helper or a
 * constant are not flagged. A bullet in a comment is never flagged.
 */

import type { Rule } from 'eslint';
import { botClientRelativePath } from './bot-client-scope.js';
import { INLINE_BULLET_ALLOWLIST } from './inline-bullet-allowlist.js';
import { reportExcerpt } from './report-excerpt.js';

const BULLET = '•';
const PLACEHOLDER = '\uFFFC';

/** A `•` is a marker when only whitespace precedes it on its own line. */
function isMarkerAt(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return /^\s*$/.test(text.slice(lineStart, index));
}

/** `<expr>.join(<node>, …)` — the node is the first argument of a `join` call. */
function isJoinArgument(node: Rule.Node, parent: Rule.Node): boolean {
  if (parent.type !== 'CallExpression' || parent.arguments[0] !== node) {
    return false;
  }
  const callee = parent.callee;
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'join'
  );
}

/** A Literal's or TemplateLiteral's own text; null for any other node. */
function ownText(node: Rule.Node): string | null {
  if (node.type === 'Literal') {
    return typeof node.value === 'string' ? node.value : null;
  }
  if (node.type === 'TemplateLiteral') {
    return node.quasis.map(quasi => quasi.value.cooked ?? '').join(PLACEHOLDER);
  }
  return null;
}

/**
 * The text a `+` left side contributes to the line in front of a right operand:
 * a `+` contributes its right operand's tail, a Literal or TemplateLiteral its
 * own text, and anything else one placeholder char.
 */
function tailText(expr: Rule.Node): string {
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    return tailText(expr.right as Rule.Node);
  }
  return ownText(expr) ?? PLACEHOLDER;
}

function hasInlineBullet(node: Rule.Node, text: string, expressionFree: boolean): boolean {
  if (!text.includes(BULLET)) {
    return false;
  }
  const parent = node.parent;
  if (expressionFree && parent !== null && isJoinArgument(node, parent)) {
    return true;
  }
  // A right operand of `+` is read in the context of the text to its left.
  const prefix =
    parent !== null &&
    parent.type === 'BinaryExpression' &&
    parent.operator === '+' &&
    parent.right === node
      ? tailText(parent.left as Rule.Node)
      : '';
  const combined = prefix + text;
  for (
    let i = combined.indexOf(BULLET, prefix.length);
    i !== -1;
    i = combined.indexOf(BULLET, i + 1)
  ) {
    if (!isMarkerAt(combined, i)) {
      return true;
    }
  }
  return false;
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow an inline `•` separator in bot-client text — use ` · ` (FOOTER_SEPARATOR); line-leading `• ` bullets are fine',
      recommended: true,
    },
    messages: {
      inlineBulletSeparator:
        'Inline `•` separator ({{text}}). The inline separator is ` · ` (design spec §2.5; ' +
        'FOOTER_SEPARATOR in @tzurot/common-types/constants/footerVocabulary). Line-leading `• ` ' +
        'bullets are fine. This file has {{count}} against a budget of {{budget}} ' +
        '(inline-bullet-allowlist.ts, shrink-only).',
    },
    schema: [],
  },

  create(context) {
    const relPath = botClientRelativePath(context.filename);
    if (relPath === null) {
      return {};
    }
    const budget = INLINE_BULLET_ALLOWLIST[relPath] ?? 0;
    const violations: Rule.Node[] = [];

    return {
      Literal(node) {
        const text = ownText(node);
        if (text !== null && hasInlineBullet(node, text, true)) {
          violations.push(node);
        }
      },

      TemplateLiteral(node) {
        const text = ownText(node);
        if (text !== null && hasInlineBullet(node, text, node.expressions.length === 0)) {
          violations.push(node);
        }
      },

      'Program:exit'() {
        if (violations.length <= budget) {
          return;
        }
        for (const node of violations) {
          context.report({
            node,
            messageId: 'inlineBulletSeparator',
            data: {
              text: reportExcerpt(context.sourceCode.getText(node)),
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
