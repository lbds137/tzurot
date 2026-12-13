import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from './no-raw-discord-timestamp.js';
import { DISCORD_TIMESTAMP_ALLOWLIST } from './discord-timestamp-allowlist.js';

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
          test: { rules: { 'no-raw-discord-timestamp': rule } },
        },
        rules: { 'test/no-raw-discord-timestamp': 'error' },
      },
    ],
    filename
  );
}

// Relative filenames: the flat-config Linter only applies configs to files
// under its basePath (the cwd), so absolute fixture paths would match nothing.
// This path is deliberately NOT in the allowlist → budget 0 → every hand-built
// timestamp reports.
const UNLISTED = 'services/bot-client/src/commands/__fixture__/handler.ts';

const DISCORD_TIME_IMPORT = "import { time } from 'discord.js';\n";

describe('rule metadata', () => {
  it('has problem type and the rawDiscordTimestamp message', () => {
    expect(rule.meta?.type).toBe('problem');
    expect(rule.meta?.messages?.rawDiscordTimestamp).toBeDefined();
  });
});

describe('flagging — hand-built <t: markup (arm a)', () => {
  it('flags a template literal with an interpolated <t: timestamp', () => {
    const messages = lint('export const c = (u: number) => `<t:${u}:R>`;', UNLISTED);
    expect(messages).toHaveLength(1);
    expect(messages[0].messageId).toBe('rawDiscordTimestamp');
    expect(messages[0].message).toContain('(`<t:${u}:R>`)');
  });

  it('flags a template literal whose <t: sits mid-string', () => {
    expect(lint('const s = `Resets <t:${Math.floor(x / 1000)}:D>`;', UNLISTED)).toHaveLength(1);
  });

  it('flags string concatenation that builds <t:', () => {
    expect(lint("const s = '<t:' + u + ':R>';", UNLISTED)).toHaveLength(1);
  });

  it('flags a plain string literal containing <t:', () => {
    expect(lint("const s = '<t:1700000000:R>';", UNLISTED)).toHaveLength(1);
  });

  it('does not count a <t: marker that only appears in a comment', () => {
    expect(lint('// renders <t:R> relative stamps\nconst x = 1;', UNLISTED)).toHaveLength(0);
  });

  it('ignores a template literal without <t:', () => {
    expect(lint('const s = `Resets in ${n} days`;', UNLISTED)).toHaveLength(0);
  });
});

describe('flagging — discord.js time() call (arm b)', () => {
  it('flags time() on the discord.js import', () => {
    const messages = lint(
      `${DISCORD_TIME_IMPORT}const s = time(d, TimestampStyles.RelativeTime);`,
      UNLISTED
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].message).toContain('(time(d, TimestampStyles.RelativeTime))');
  });

  it('follows an aliased discord.js import (import { time as t })', () => {
    expect(lint("import { time as t } from 'discord.js';\nconst s = t(d);", UNLISTED)).toHaveLength(
      1
    );
  });

  it('flags time() called above its import (bindings resolve before traversal)', () => {
    expect(lint(`const s = time(d);\n${DISCORD_TIME_IMPORT}`, UNLISTED)).toHaveLength(1);
  });

  it('ignores a local time that shadows the discord.js import (scope-aware)', () => {
    const shadowed = `${DISCORD_TIME_IMPORT}function f(d: number) {\n  const time = (x: number) => x;\n  return time(d);\n}`;
    expect(lint(shadowed, UNLISTED)).toHaveLength(0);
  });

  it('still flags the import call when a shadowing local exists in another function', () => {
    const mixed = `${DISCORD_TIME_IMPORT}function f(d: number) {\n  const time = (x: number) => x;\n  return time(d);\n}\nconst s = time(d);`;
    expect(lint(mixed, UNLISTED)).toHaveLength(1);
  });
});

describe('violation counting', () => {
  it('counts a <t: Literal nested in a template expression as its own node (two)', () => {
    expect(lint("export const s = (x: number) => `<t:${'<t:'}>`;", UNLISTED)).toHaveLength(2);
  });
});

describe('not flagged', () => {
  it('ignores the sanctioned formatDiscordTimestamp helper', () => {
    expect(
      lint(
        "import { formatDiscordTimestamp } from '@tzurot/common-types/utils/dateFormatting';\nconst s = formatDiscordTimestamp(d, 'R');",
        UNLISTED
      )
    ).toHaveLength(0);
  });

  it('ignores a local function named time that is not imported from discord.js', () => {
    expect(lint('function time() {}\nconst s = time();', UNLISTED)).toHaveLength(0);
  });

  it('ignores a time() imported from another module', () => {
    expect(lint("import { time } from './clock.js';\nconst s = time();", UNLISTED)).toHaveLength(0);
  });

  it('ignores a time import from discord.js that is never called', () => {
    expect(lint(DISCORD_TIME_IMPORT, UNLISTED)).toHaveLength(0);
  });

  it('ignores a call to an identifier bound nowhere in scope (unresolved callee)', () => {
    expect(lint('const s = makeStamp(d);', UNLISTED)).toHaveLength(0);
  });
});

describe('scope', () => {
  const code = 'export const c = (u: number) => `<t:${u}:R>`;';

  it('ignores files outside bot-client src', () => {
    expect(lint(code, 'services/api-gateway/src/routes/x.ts')).toHaveLength(0);
    expect(lint(code, 'packages/common-types/src/utils/dateFormatting.ts')).toHaveLength(0);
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
    const budget = DISCORD_TIMESTAMP_ALLOWLIST[listed];
    expect(budget).toBeGreaterThan(0);
    const atBudget = Array.from({ length: budget }, (_, i) => `const a${i} = '<t:${i}:R>';`).join(
      '\n'
    );
    expect(lint(atBudget, listed)).toHaveLength(0);
    const over = lint(`${atBudget}\nconst extra = '<t:0:D>';`, listed);
    expect(over).toHaveLength(budget + 1);
    expect(over[0].message).toContain(`budget of ${budget}`);
  });
});
