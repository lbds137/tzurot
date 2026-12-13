/**
 * ESLint Rule: no-raw-discord-timestamp
 *
 * The Discord timestamp ratchet (design-system spec §2.5): a Discord timestamp
 * is produced by `formatDiscordTimestamp(date, 'R' | 'D')` in
 * `packages/common-types/src/utils/dateFormatting.ts`, the one sanctioned
 * producer. Hand-built `<t:…>` markup, or a discord.js `time()` call, at each
 * site re-derives that format; this rule stops new ones from appearing.
 *
 * What is flagged (anywhere under `services/bot-client/src/`, excluding test,
 * mock and test-support files; scope is `botClientRelativePath` in
 * `bot-client-scope.ts`). One violation per node: a Literal or TemplateLiteral
 * is reported at most once, and a nested node (a `<t:` Literal inside a
 * template's expression) is its own node, so `` `<t:${'<t:'}>` `` counts twice.
 *   (a) a TemplateLiteral any of whose quasis' cooked text contains `<t:`, or a
 *       string Literal whose value contains `<t:` (covers the concatenation
 *       `'<t:' + x + ':R>'`). Comments are not AST nodes and do not count.
 *   (b) a CallExpression whose callee is an Identifier that resolves, through the
 *       call's own scope, to the `time` import from 'discord.js' (the local name
 *       is followed, so `import { time as t }` counts). A local `time` that
 *       shadows the import, a local function named `time`, or a `time` imported
 *       from another module, is NOT flagged. Only the call is flagged;
 *       `TimestampStyles` usage alone is not.
 *
 * There is no exempt-file constant: the sanctioned helper lives in common-types,
 * outside `services/bot-client/src/`, so the scope already excludes it.
 *
 * Grandfathering: `discord-timestamp-allowlist.ts` maps file → violation budget
 * (shrink-only). A file at or under its budget reports nothing; one over
 * budget reports EVERY violation so the author sees the full candidate set.
 *
 * Known gaps: the `<t:` match is a literal substring on the cooked text of the
 * node, so a marker assembled across separate literals (`'<' + 't:'`) and a
 * `time` call through a namespace or re-export are not flagged. Arm (b) flags
 * only CALLS: a non-call reference to the discord.js `time` (`arr.map(time)`,
 * `const fmt = time`) is not flagged.
 */

import type { Rule, Scope } from 'eslint';
import { botClientRelativePath } from './bot-client-scope.js';
import { DISCORD_TIMESTAMP_ALLOWLIST } from './discord-timestamp-allowlist.js';
import { reportExcerpt } from './report-excerpt.js';

const TIMESTAMP_MARKER = '<t:';
const DISCORD_JS_SOURCE = 'discord.js';
const TIME_IMPORT_NAME = 'time';

/** The variable a name resolves to from `scope` outward, or undefined when unbound. */
function resolveVariable(scope: Scope.Scope | null, name: string): Scope.Variable | undefined {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable !== undefined) {
      return variable;
    }
  }
  return undefined;
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        "Disallow hand-built Discord timestamps in bot-client source — use formatDiscordTimestamp(date, 'R' | 'D')",
      recommended: true,
    },
    messages: {
      rawDiscordTimestamp:
        'Hand-built Discord timestamp ({{text}}). Use formatDiscordTimestamp(date, ' +
        "'R' | 'D') from @tzurot/common-types/utils/dateFormatting (design spec §2.5); " +
        'extend its style union there if another style is genuinely needed. This file has ' +
        '{{count}} against a budget of {{budget}} (discord-timestamp-allowlist.ts, shrink-only).',
    },
    schema: [],
  },

  create(context) {
    const relPath = botClientRelativePath(context.filename);
    if (relPath === null) {
      return {};
    }
    const budget = DISCORD_TIMESTAMP_ALLOWLIST[relPath] ?? 0;

    // The discord.js `time` import bindings. A call resolves its callee to a
    // variable through its own scope, so a local `time` shadowing the import is
    // a different variable and does not match.
    const timeBindings = new Set<Scope.Variable>();
    const violations: Rule.Node[] = [];

    return {
      Program(node) {
        // Collect the `time` bindings up front so a call above its import
        // still resolves, rather than depending on traversal order.
        for (const statement of node.body) {
          if (
            statement.type !== 'ImportDeclaration' ||
            statement.source.value !== DISCORD_JS_SOURCE
          ) {
            continue;
          }
          for (const specifier of statement.specifiers) {
            if (
              specifier.type === 'ImportSpecifier' &&
              specifier.imported.type === 'Identifier' &&
              specifier.imported.name === TIME_IMPORT_NAME
            ) {
              for (const variable of context.sourceCode.getDeclaredVariables(specifier)) {
                timeBindings.add(variable);
              }
            }
          }
        }
      },

      Literal(node) {
        if (typeof node.value === 'string' && node.value.includes(TIMESTAMP_MARKER)) {
          violations.push(node);
        }
      },

      TemplateLiteral(node) {
        if (node.quasis.some(quasi => (quasi.value.cooked ?? '').includes(TIMESTAMP_MARKER))) {
          violations.push(node);
        }
      },

      CallExpression(node) {
        if (node.callee.type !== 'Identifier') {
          return;
        }
        const variable = resolveVariable(context.sourceCode.getScope(node), node.callee.name);
        if (variable !== undefined && timeBindings.has(variable)) {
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
            messageId: 'rawDiscordTimestamp',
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
