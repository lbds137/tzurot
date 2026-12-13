import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from './no-inline-bullet-separator.js';
import { INLINE_BULLET_ALLOWLIST } from './inline-bullet-allowlist.js';

// TS syntax needs the typescript-eslint parser; no type program required.
const linter = new Linter({ configType: 'flat' });

function lint(code: string, filename: string): Linter.LintMessage[] {
  return linter.verify(
    code,
    [
      {
        files: ['**/*.ts'],
        languageOptions: {
          parser: tseslint.parser as unknown as Linter.Parser,
          ecmaVersion: 2022,
          sourceType: 'module',
        },
        plugins: {
          test: { rules: { 'no-inline-bullet-separator': rule } },
        },
        rules: { 'test/no-inline-bullet-separator': 'error' },
      },
    ],
    filename
  );
}

// Relative filenames: the flat-config Linter only applies configs to files
// under its basePath (the cwd), so absolute fixture paths would match nothing.
// This path is deliberately NOT in the allowlist → budget 0 → every inline
// separator reports.
const UNLISTED = 'services/bot-client/src/commands/__fixture__/handler.ts';

describe('rule metadata', () => {
  it('has problem type and the inlineBulletSeparator message', () => {
    expect(rule.meta?.type).toBe('problem');
    expect(rule.meta?.messages?.inlineBulletSeparator).toBeDefined();
  });
});

describe('flagging — inline • separators', () => {
  it('flags a template with an inline • after an expression', () => {
    const messages = lint(
      'export const s = (a: string, b: string) => `Created: ${a} • Updated: ${b}`;',
      UNLISTED
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].messageId).toBe('inlineBulletSeparator');
    expect(messages[0].message).toContain('(`Created: ${a} • Updated: ${b}`)');
  });

  it('flags a mid-string inline • in a plain literal', () => {
    expect(lint("const s = 'Select a section • Changes save';", UNLISTED)).toHaveLength(1);
  });

  it('flags a • that is the first argument of join (override beats the leading space)', () => {
    expect(lint("const s = parts.join(' • ');", UNLISTED)).toHaveLength(1);
  });

  it('flags an expression-free template holding • as a join argument', () => {
    expect(lint('const s = parts.join(`•`);', UNLISTED)).toHaveLength(1);
  });

  it('flags a • literal that is the right operand of +', () => {
    expect(lint("const s = a + ' • ' + b;", UNLISTED)).toHaveLength(1);
  });

  it('flags a • right operand whose left literal ends mid-line', () => {
    expect(lint("const s = 'x ' + '• y';", UNLISTED)).toHaveLength(1);
  });

  it('flags a • right operand whose left side is an identifier', () => {
    expect(lint("const s = x + '• y';", UNLISTED)).toHaveLength(1);
  });

  it('flags a • glued to a preceding expression (the placeholder keeps it as text)', () => {
    expect(lint('const s = (a: string, b: string) => `${a}• ${b}`;', UNLISTED)).toHaveLength(1);
  });

  it('flags a template with • between two expressions', () => {
    expect(lint('const s = `${n} req • ${t} tokens`;', UNLISTED)).toHaveLength(1);
  });

  it('flags an inline • on a later line of a string', () => {
    expect(lint("const s = 'line one\\nfoo • bar';", UNLISTED)).toHaveLength(1);
  });

  it('flags a • written as the \\u2022 escape (the cooked text is read, not the source)', () => {
    expect(lint('const s = `Added ${d} \\u2022 ID: ${id}`;', UNLISTED)).toHaveLength(1);
  });

  it('flags a • right operand of an inner + that is followed by another + (no newline before it)', () => {
    expect(lint("const s = 'x ' + '• ' + b;", UNLISTED)).toHaveLength(1);
  });

  it('flags a bare separator literal exported as a constant (no content after the •)', () => {
    expect(lint("export const FOOTER_DELIMITER = ' • ';", UNLISTED)).toHaveLength(1);
  });

  it('flags a bare separator constant written as the \\u2022 escape', () => {
    expect(lint("export const FOOTER_DELIMITER = ' \\u2022 ';", UNLISTED)).toHaveLength(1);
  });

  it('flags a bullet-plus-space constant under a name other than LISTING_BULLET', () => {
    expect(lint("const SEP = '• ';", UNLISTED)).toHaveLength(1);
  });

  it('flags a bullet with nothing after it on its line, later in a string', () => {
    expect(lint("const s = 'a\\n• ';", UNLISTED)).toHaveLength(1);
  });

  it('reports one violation per node, however many • it holds', () => {
    expect(lint("const s = '• x • y';", UNLISTED)).toHaveLength(1);
  });
});

// Pinned known gaps (see the rule's JSDoc § Known gaps (iii)): these assert the
// CURRENT behaviour, a false positive that fails safe. A fix must flip these.
describe('known gaps (pinned false positives)', () => {
  it('pins known gap: a marker literal under a ConditionalExpression is reported', () => {
    expect(lint("const s = (isList ? '• ' : '') + label;", UNLISTED)).toHaveLength(1);
  });

  it('pins known gap: a marker literal inside an ArrayExpression is reported', () => {
    expect(lint("const s = ['• ', name].join('');", UNLISTED)).toHaveLength(1);
  });
});

describe('not flagged', () => {
  it('ignores a line-leading • bullet', () => {
    expect(lint("const s = '• item';", UNLISTED)).toHaveLength(0);
  });

  it('ignores a • after leading spaces', () => {
    expect(lint("const s = '  • item';", UNLISTED)).toHaveLength(0);
  });

  it('ignores a • at the start of a line inside a string', () => {
    expect(lint("const s = '\\n• item';", UNLISTED)).toHaveLength(0);
  });

  it('ignores a template whose • leads the text', () => {
    expect(lint('const s = `• ${x}`;', UNLISTED)).toHaveLength(0);
  });

  it('ignores a multi-line template of line-leading bullets', () => {
    expect(lint('const s = `head\\n• ${x}\\n• ${y}`;', UNLISTED)).toHaveLength(0);
  });

  it('ignores a • literal that is the leftmost operand of +', () => {
    expect(lint("const s = '• ' + x;", UNLISTED)).toHaveLength(0);
  });

  it('ignores a • right operand that starts a new line (left literal ends in \\n)', () => {
    expect(lint("const s = 'x\\n' + '• y';", UNLISTED)).toHaveLength(0);
  });

  it('ignores a multi-line bullet list concatenated with +, the noticeContent shape', () => {
    const shape =
      "const OPTION_BULLETS = '• **To keep everything** — reset. ' +\n" +
      "  'clock.\\n' +\n" +
      "  '• **To take a copy first** — export. ' +\n" +
      "  'copy.\\n' +\n" +
      "  '• **To delete now** — delete.';";
    expect(lint(shape, UNLISTED)).toHaveLength(0);
  });

  it('ignores a • right operand of + that starts a line and is followed by another +', () => {
    expect(lint("const s = 'x\\n' + '• ' + b;", UNLISTED)).toHaveLength(0);
  });

  it('ignores a • literal left operand of + whose content arrives from the right', () => {
    expect(lint("const s = '• ' + name;", UNLISTED)).toHaveLength(0);
  });

  it('ignores an exported sanctioned LISTING_BULLET constant', () => {
    expect(lint("export const LISTING_BULLET = '• ';", UNLISTED)).toHaveLength(0);
  });

  it('ignores the sanctioned LISTING_BULLET constant', () => {
    expect(lint("const LISTING_BULLET = '• ';", UNLISTED)).toHaveLength(0);
  });

  it('ignores the · separator in a join', () => {
    expect(lint("const s = parts.join(' · ');", UNLISTED)).toHaveLength(0);
  });

  it('ignores a join separator that starts a line with a bullet', () => {
    expect(lint("const s = items.join('\\n• ');", UNLISTED)).toHaveLength(0);
  });

  it('ignores an indented line-leading bullet used as a join separator', () => {
    expect(lint("const s = items.join('\\n  • ');", UNLISTED)).toHaveLength(0);
  });

  it('ignores a string with no •', () => {
    expect(lint("const s = 'no bullet here';", UNLISTED)).toHaveLength(0);
  });

  it('does not count a • that only appears in a comment', () => {
    expect(lint('// a • b in a comment\nconst x = 1;', UNLISTED)).toHaveLength(0);
  });
});

describe('scope', () => {
  const code = 'export const s = (a: string, b: string) => `${a} • ${b}`;';

  it('ignores files outside bot-client src', () => {
    expect(lint(code, 'services/api-gateway/src/routes/x.ts')).toHaveLength(0);
    expect(lint(code, 'packages/common-types/src/constants/footerVocabulary.ts')).toHaveLength(0);
  });

  it('ignores test, spec, mock and test-support files', () => {
    expect(lint(code, 'services/bot-client/src/utils/x.test.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/utils/x.spec.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/utils/x.mock.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/__tests__/x.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/test/fixtures/x.ts')).toHaveLength(0);
  });

  it('covers product code under bot-client src', () => {
    expect(lint(code, 'services/bot-client/src/utils/helper.ts')).toHaveLength(1);
  });

  it('stays silent at or under an allowlisted budget and reports all when over', () => {
    // Budget derived from the allowlist so a later shrink does not break this.
    const listed = 'services/bot-client/src/utils/usageFormatter.ts';
    const budget = INLINE_BULLET_ALLOWLIST[listed];
    expect(budget).toBeGreaterThan(0);
    const atBudget = Array.from({ length: budget }, (_, i) => `const a${i} = 'x • y${i}';`).join(
      '\n'
    );
    expect(lint(atBudget, listed)).toHaveLength(0);
    const over = lint(`${atBudget}\nconst extra = 'p • q';`, listed);
    expect(over).toHaveLength(budget + 1);
    expect(over[0].message).toContain(`budget of ${budget}`);
  });
});
