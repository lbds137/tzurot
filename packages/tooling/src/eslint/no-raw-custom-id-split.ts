/**
 * ESLint Rule: no-raw-custom-id-split
 *
 * The customId parse ratchet (platform-portable-ux-design §4.5, custom-ID
 * unification): a customId surface is declared once with
 * `defineCustomIdFamily` (`services/bot-client/src/utils/customIdFamily.ts`),
 * whose parse/is helpers own delimiter safety and the 100-char ceiling. A
 * hand-rolled `.split` re-derives that parse by hand at each call site; this
 * rule stops new ones from appearing.
 *
 * What is flagged (anywhere under `services/bot-client/src/`, excluding test,
 * mock and test-support files; scope is `botClientRelativePath` in
 * `bot-client-scope.ts`): a call `<receiver>.split(...)` when EITHER
 *   (a) the receiver chain names a customId — the walk follows member objects
 *       and member-call callees (so `customId.slice(n).split(...)` counts) and
 *       looks through TS non-null / `as` / `satisfies` / `<T>x` assertion and
 *       optional-chain (`ChainExpression`) wrappers; any Identifier
 *       `customId` or non-computed property `customId` on that walk matches
 *       (`customId.split`, `interaction.customId.split`). Call ARGUMENTS are
 *       not walked: `foo(customId).split()` is out of scope; OR
 *   (b) the first argument is an Identifier named `CUSTOM_ID_DELIMITER` or
 *       ending in `_CUSTOM_ID_DELIMITER` — a split on the delimiter whatever
 *       the receiver is called (`value.split(CUSTOM_ID_DELIMITER)`).
 * One violation per call node.
 *
 * What is NOT flagged: a bare `'::'` literal on a non-customId receiver (too
 * broad; arm (a) covers the real sites), a bare `DELIMITER` identifier on its
 * own, and the factory file itself (see `CUSTOM_ID_FAMILY_FACTORY_PATH`).
 *
 * Grandfathering: `custom-id-split-allowlist.ts` maps file → violation budget
 * (shrink-only). A file at or under its budget reports nothing; one over
 * budget reports EVERY violation so the author sees the full candidate set.
 *
 * Known gaps (arm (a) matches exact names only; not widened): an alias
 * (`const id = i.customId; id.split(...)`), a differently named field
 * (`rawCustomId.split`), a computed key (`x['customId'].split`), and
 * `indexOf`/`match`-based parses are not flagged.
 */

import type { Rule } from 'eslint';
import { botClientRelativePath } from './bot-client-scope.js';
import { CUSTOM_ID_SPLIT_ALLOWLIST } from './custom-id-split-allowlist.js';

/**
 * The sanctioned parser: `defineCustomIdFamily`'s own split lives here. Exempt
 * by constant rather than by allowlist entry, because a budget on this file
 * would shrink-pressure the one site that is supposed to stay. Exported so the
 * allowlist test can assert it never appears as a key.
 */
export const CUSTOM_ID_FAMILY_FACTORY_PATH = 'services/bot-client/src/utils/customIdFamily.ts';

const CUSTOM_ID_NAME = 'customId';
const DELIMITER_NAME = 'CUSTOM_ID_DELIMITER';
const EXCERPT_MAX = 40;

/** Minimal structural view of the ESTree nodes the walk visits. */
interface WalkNode {
  type: string;
  name?: string;
  computed?: boolean;
  object?: WalkNode;
  property?: WalkNode;
  callee?: WalkNode;
  expression?: WalkNode;
}

/** TS wrappers that do not change which value is being split. */
const TRANSPARENT_WRAPPERS = new Set([
  'TSNonNullExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ChainExpression',
]);

function isCustomIdProperty(node: WalkNode): boolean {
  return (
    node.computed !== true &&
    node.property?.type === 'Identifier' &&
    node.property.name === CUSTOM_ID_NAME
  );
}

/**
 * Arm (a): does the receiver chain name a customId? Walks member objects and
 * member-call callees only — never call arguments.
 */
export function receiverNamesCustomId(start: WalkNode | undefined): boolean {
  let node = start;
  while (node !== undefined) {
    if (node.type === 'Identifier') {
      return node.name === CUSTOM_ID_NAME;
    }
    if (TRANSPARENT_WRAPPERS.has(node.type)) {
      node = node.expression;
    } else if (node.type === 'MemberExpression') {
      if (isCustomIdProperty(node)) {
        return true;
      }
      node = node.object;
    } else if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
      node = node.callee;
    } else {
      return false;
    }
  }
  return false;
}

/** Arm (b): is the first argument the customId delimiter constant? */
function isDelimiterArg(arg: WalkNode | undefined): boolean {
  if (arg?.type !== 'Identifier' || arg.name === undefined) {
    return false;
  }
  return arg.name === DELIMITER_NAME || arg.name.endsWith(`_${DELIMITER_NAME}`);
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > EXCERPT_MAX ? `${flat.slice(0, EXCERPT_MAX - 1)}…` : flat;
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow hand-rolled customId parsing in bot-client source — declare the surface with defineCustomIdFamily',
      recommended: true,
    },
    messages: {
      rawCustomIdSplit:
        'Hand-rolled customId parse ({{text}}). Declare the customId surface with ' +
        'defineCustomIdFamily (utils/customIdFamily.ts) and use its parse/is helpers; ' +
        'delimiter safety and the 100-char ceiling are enforced there. This file has ' +
        '{{count}} against a budget of {{budget}} (custom-id-split-allowlist.ts, shrink-only).',
    },
    schema: [],
  },

  create(context) {
    const relPath = botClientRelativePath(context.filename);
    if (relPath === null || relPath === CUSTOM_ID_FAMILY_FACTORY_PATH) {
      return {};
    }
    const budget = CUSTOM_ID_SPLIT_ALLOWLIST[relPath] ?? 0;

    const violations: Rule.Node[] = [];

    return {
      CallExpression(node) {
        const callee = node.callee as unknown as WalkNode;
        if (
          callee.type !== 'MemberExpression' ||
          callee.computed === true ||
          callee.property?.type !== 'Identifier' ||
          callee.property.name !== 'split'
        ) {
          return;
        }
        const firstArg = node.arguments[0] as unknown as WalkNode | undefined;
        if (receiverNamesCustomId(callee.object) || isDelimiterArg(firstArg)) {
          violations.push(node);
        }
      },

      'Program:exit'() {
        if (violations.length <= budget) {
          return;
        }
        for (const node of violations) {
          const callee = (node as unknown as { callee: Rule.Node }).callee;
          context.report({
            node,
            messageId: 'rawCustomIdSplit',
            data: {
              text: excerpt(context.sourceCode.getText(callee)),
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
