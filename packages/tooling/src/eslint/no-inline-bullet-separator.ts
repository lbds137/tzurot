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
 *     the text start) and the `•` is whitespace AND some non-whitespace character
 *     follows it on the same line (before the next `\n` or the text end). An
 *     interpolation placeholder counts as content, so `` `• ${x}` `` is a marker.
 *     Any other `•` is INLINE: a bare separator literal (`' • '`) is not a bullet.
 *   - Sanctioned exemption: a `VariableDeclarator` whose id is exactly the
 *     identifier `LISTING_BULLET` (the design-spec line-leading bullet constant)
 *     is not flagged. A `•`-plus-whitespace initializer under any other name counts.
 *   - Context override: a string Literal, or a TemplateLiteral with no
 *     expressions, that is the first argument of a `.join(…)` call is judged as
 *     `PLACEHOLDER + text + PLACEHOLDER`: a join separator sits between two items,
 *     so a `•` that starts a line of its own (`parts.join('\n• ')`) is a marker,
 *     while a bare separator (`parts.join(' • ')`) is inline.
 *   - `+` continuation: a Literal or TemplateLiteral that is the RIGHT operand of
 *     a `+` takes its line prefix from the tail text of the left side (the tail
 *     of a `+` left side is the tail of its right operand; a Literal or
 *     TemplateLiteral is its own text; anything else is one placeholder char).
 *     The marker test then runs on that combined text, so `a + ' • ' + b` and
 *     `'x ' + '• y'` are inline, while `'x\n' + '• y'` (a bullet that starts a
 *     line) is a marker. An operand followed by another `+` operand (the LEFT
 *     operand of `+`, or a right operand whose `+` is itself the left operand of
 *     an outer `+`) has its end counted as content (the content arrives from the
 *     right), so `'• ' + x` and `'x\n' + '• ' + b` are markers.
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
 *
 * Known gaps (all fail safe, a false positive): (i) a non-`+` left operand
 * ending in `\n` (e.g. `(c ? 'a\n' : 'b\n') + '• item'`) is judged inline;
 * (ii) `isJoinArgument` matches any `.join` callee, not only
 * `Array.prototype.join` (e.g. `path.join(' • ')` counts); (iii) a marker
 * literal under a ConditionalExpression or ArrayExpression (`(on ? '• ' : '') +
 * label`, `['• ', name].join('')`) is judged inline, because only a `+` operand
 * or a join argument takes its line context from a neighbour.
 */

import type { Rule } from 'eslint';
import { botClientRelativePath } from './bot-client-scope.js';
import { reportOverBudget } from './budget-report.js';
import { INLINE_BULLET_ALLOWLIST } from './inline-bullet-allowlist.js';
import { reportExcerpt } from './report-excerpt.js';

const BULLET = '•';
const PLACEHOLDER = '\uFFFC';

/**
 * A `•` is a marker when only whitespace precedes it on its own line AND some
 * non-whitespace character follows it on that line. A `•` that ends its line
 * (or the text) is inline: a bare separator literal like `' • '` is not a bullet.
 */
function isMarkerAt(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  if (!/^\s*$/.test(text.slice(lineStart, index))) {
    return false;
  }
  const newline = text.indexOf('\n', index + 1);
  const lineEnd = newline === -1 ? text.length : newline;
  return /\S/.test(text.slice(index + 1, lineEnd));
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

/**
 * The sanctioned line-leading bullet constant: exactly a `VariableDeclarator`
 * named `LISTING_BULLET` (design-spec line-leading bullet). A `•` initializer
 * under any other name counts.
 */
function isListingBulletInit(node: Rule.Node, parent: Rule.Node): boolean {
  return (
    parent.type === 'VariableDeclarator' &&
    parent.init === node &&
    parent.id.type === 'Identifier' &&
    parent.id.name === 'LISTING_BULLET'
  );
}

/**
 * True when another `+` operand follows this node on its line: the node is the
 * LEFT operand of a `+`, or the RIGHT operand of a `+` that is itself the left
 * operand of an outer `+`.
 */
function followedByPlus(node: Rule.Node, parent: Rule.Node | null): boolean {
  if (parent?.type !== 'BinaryExpression' || parent.operator !== '+') {
    return false;
  }
  if (parent.left === node) {
    return true;
  }
  if (parent.right !== node) {
    return false;
  }
  const grandparent = parent.parent;
  return (
    grandparent?.type === 'BinaryExpression' &&
    grandparent.operator === '+' &&
    grandparent.left === parent
  );
}

/** True when some `•` in `combined` at or after `from` is not a marker. */
function hasNonMarkerBullet(combined: string, from: number): boolean {
  for (let i = combined.indexOf(BULLET, from); i !== -1; i = combined.indexOf(BULLET, i + 1)) {
    if (!isMarkerAt(combined, i)) {
      return true;
    }
  }
  return false;
}

function hasInlineBullet(node: Rule.Node, text: string, expressionFree: boolean): boolean {
  if (!text.includes(BULLET)) {
    return false;
  }
  const parent = node.parent;
  if (parent !== null && isListingBulletInit(node, parent)) {
    return false;
  }
  if (expressionFree && parent !== null && isJoinArgument(node, parent)) {
    // A join separator sits between two items, so it is flanked by placeholders:
    // a `\n• ` bullet at its start is a marker, a bare ` • ` is inline.
    return hasNonMarkerBullet(PLACEHOLDER + text + PLACEHOLDER, 1);
  }
  const plus =
    parent !== null && parent.type === 'BinaryExpression' && parent.operator === '+'
      ? parent
      : null;
  // A right operand of `+` is read in the context of the text to its left.
  const prefix = plus !== null && plus.right === node ? tailText(plus.left as Rule.Node) : '';
  // An operand followed by another `+` operand has its content arriving from the
  // right, so its text ends in content: `'• ' + name` and `'x\n' + '• ' + b`
  // stay markers.
  const suffix = followedByPlus(node, parent) ? PLACEHOLDER : '';
  return hasNonMarkerBullet(prefix + text + suffix, prefix.length);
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
        reportOverBudget(
          context,
          'inlineBulletSeparator',
          budget,
          violations.map(node => ({
            node,
            data: { text: reportExcerpt(context.sourceCode.getText(node)) },
          }))
        );
      },
    };
  },
};

export default rule;
