import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import rule, {
  CUSTOM_ID_FAMILY_FACTORY_PATH,
  receiverNamesCustomId,
} from './no-raw-custom-id-split.js';
import { CUSTOM_ID_SPLIT_ALLOWLIST } from './custom-id-split-allowlist.js';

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
          test: { rules: { 'no-raw-custom-id-split': rule } },
        },
        rules: { 'test/no-raw-custom-id-split': 'error' },
      },
    ],
    filename
  );
}

// Relative filenames: the flat-config Linter only applies configs to files
// under its basePath (the cwd), so absolute fixture paths would match nothing.
// This path is deliberately NOT in the allowlist → budget 0 → every hand-rolled
// split reports.
const UNLISTED = 'services/bot-client/src/commands/__fixture__/handler.ts';

describe('rule metadata', () => {
  it('has problem type and the rawCustomIdSplit message', () => {
    expect(rule.meta?.type).toBe('problem');
    expect(rule.meta?.messages?.rawCustomIdSplit).toBeDefined();
  });
});

describe('flagging — receiver chain names a customId', () => {
  it('flags customId.split', () => {
    const messages = lint("const p = customId.split('::');", UNLISTED);
    expect(messages).toHaveLength(1);
    expect(messages[0].messageId).toBe('rawCustomIdSplit');
    expect(messages[0].message).toContain('(customId.split)');
  });

  it('flags interaction.customId.split with a non-delimiter argument', () => {
    expect(lint('const p = interaction.customId.split(X);', UNLISTED)).toHaveLength(1);
  });

  it('walks through a member call on the receiver (customId.slice(n).split)', () => {
    // Literal argument: only the chain walk (not the delimiter arm) can flag it.
    expect(lint("const p = customId.slice(3).split('::');", UNLISTED)).toHaveLength(1);
  });

  it('looks through TS non-null and as wrappers', () => {
    expect(lint("const p = (customId as string).split(':');", UNLISTED)).toHaveLength(1);
    expect(lint("const p = i.customId!.split(':');", UNLISTED)).toHaveLength(1);
  });

  it('looks through a satisfies wrapper', () => {
    expect(lint("const p = (customId satisfies string).split(':');", UNLISTED)).toHaveLength(1);
  });

  it('looks through an angle-bracket TSTypeAssertion wrapper', () => {
    expect(lint("const p = (<string>customId).split(':');", UNLISTED)).toHaveLength(1);
  });

  it('looks through an optional-chain ChainExpression wrapper', () => {
    expect(lint("const p = (interaction?.customId).split(':');", UNLISTED)).toHaveLength(1);
  });

  it('returns false for an absent receiver (walk falls through; the visitor never passes one)', () => {
    // Direct call: receiverNamesCustomId is exported, and this pins the
    // fall-through `return false` that no AST receiver reaches.
    expect(receiverNamesCustomId(undefined)).toBe(false);
  });

  it('does not walk into call arguments (foo(customId).split is out of scope)', () => {
    expect(lint("const p = foo(customId).split(':');", UNLISTED)).toHaveLength(0);
  });
});

describe('flagging — delimiter-constant argument', () => {
  it('flags value.split(CUSTOM_ID_DELIMITER) on a receiver with another name', () => {
    const messages = lint('const p = value.split(CUSTOM_ID_DELIMITER);', UNLISTED);
    expect(messages).toHaveLength(1);
    expect(messages[0].message).toContain('(value.split)');
  });

  it('flags a prefixed *_CUSTOM_ID_DELIMITER constant', () => {
    expect(lint('const p = x.split(SETTINGS_CUSTOM_ID_DELIMITER);', UNLISTED)).toHaveLength(1);
  });

  it('does not flag a bare DELIMITER identifier on a non-customId receiver', () => {
    expect(lint('const p = value.split(DELIMITER);', UNLISTED)).toHaveLength(0);
  });
});

describe('not flagged', () => {
  it('ignores an ordinary split', () => {
    expect(lint("const p = name.split(',');", UNLISTED)).toHaveLength(0);
  });

  it("ignores a bare '::' literal on a non-customId receiver", () => {
    expect(lint("const p = value.split('::');", UNLISTED)).toHaveLength(0);
  });

  it('reports one violation per call node', () => {
    expect(lint('const p = customId.split(CUSTOM_ID_DELIMITER);', UNLISTED)).toHaveLength(1);
  });

  it('caps the callee excerpt', () => {
    const long = `const p = customId.slice(aVeryLongPrefixVariableName.length + anotherOne).split(':');`;
    const [message] = lint(long, UNLISTED);
    expect(message.message).toContain('…)');
  });
});

describe('scope', () => {
  const code = "const p = customId.split('::');";

  it('exempts the defineCustomIdFamily factory file', () => {
    // Same code reports at a non-exempt path (above), so this pins the exemption.
    expect(lint(code, CUSTOM_ID_FAMILY_FACTORY_PATH)).toHaveLength(0);
  });

  it('ignores files outside bot-client src', () => {
    expect(lint(code, 'services/api-gateway/src/routes/x.ts')).toHaveLength(0);
  });

  it('ignores test, spec, mock and test-support files', () => {
    expect(lint(code, 'services/bot-client/src/utils/x.test.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/utils/x.spec.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/utils/x.mock.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/__tests__/x.ts')).toHaveLength(0);
    expect(lint(code, 'services/bot-client/src/test/fixtures/x.ts')).toHaveLength(0);
  });

  it('stays silent at or under an allowlisted budget and reports all when over', () => {
    // Budget derived from the allowlist so a later shrink does not break this.
    const listed = 'services/bot-client/src/utils/customIds.ts';
    const budget = CUSTOM_ID_SPLIT_ALLOWLIST[listed];
    expect(budget).toBeGreaterThan(0);
    const atBudget = Array.from(
      { length: budget },
      (_, i) => `const a${i} = customId.split('::');`
    ).join('\n');
    expect(lint(atBudget, listed)).toHaveLength(0);
    const over = lint(`${atBudget}\nconst extra = customId.split('::');`, listed);
    expect(over).toHaveLength(budget + 1);
    expect(over[0].message).toContain(`budget of ${budget}`);
  });
});
