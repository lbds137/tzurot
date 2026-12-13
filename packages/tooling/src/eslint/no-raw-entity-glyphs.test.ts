import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { ENTITY_EMOJI } from '@tzurot/common-types/constants/uxVocabulary';
import rule, { ENTITY_GLYPHS, normalizeGlyphs } from './no-raw-entity-glyphs.js';
import { ENTITY_GLYPH_ALLOWLIST } from './entity-glyph-allowlist.js';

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
          test: { rules: { 'no-raw-entity-glyphs': rule } },
        },
        rules: { 'test/no-raw-entity-glyphs': 'error' },
      },
    ],
    filename
  );
}

// Relative filenames: the flat-config Linter only applies configs to files
// under its basePath (the cwd), so absolute fixture paths would match nothing.
// This path is deliberately NOT in the allowlist → budget 0 → every raw
// glyph literal reports.
const UNLISTED = 'services/bot-client/src/commands/__fixture__/handler.ts';

describe('rule metadata', () => {
  it('has problem type and the rawEntityGlyph message', () => {
    expect(rule.meta?.type).toBe('problem');
    expect(rule.meta?.messages?.rawEntityGlyph).toBeDefined();
  });
});

describe('registry equality', () => {
  it('ENTITY_GLYPHS matches ENTITY_EMOJI values after FE0F normalization', () => {
    expect(ENTITY_GLYPHS).toHaveLength(Object.values(ENTITY_EMOJI).length);
    expect(ENTITY_GLYPHS.map(normalizeGlyphs).sort()).toEqual(
      Object.values(ENTITY_EMOJI).map(normalizeGlyphs).sort()
    );
  });
});

describe('flagging', () => {
  it('flags a string literal carrying an entity glyph', () => {
    const messages = lint("const t = '🎭 Characters';", UNLISTED);
    expect(messages).toHaveLength(1);
    expect(messages[0].messageId).toBe('rawEntityGlyph');
    expect(messages[0].message).toContain('🎭');
  });

  it('flags a template literal quasi carrying an entity glyph', () => {
    const messages = lint('const t = `🧠 ${count} memories`;', UNLISTED);
    expect(messages).toHaveLength(1);
  });

  it('reports one violation per literal even with two glyphs', () => {
    const messages = lint("const t = '🎭 and 👤';", UNLISTED);
    expect(messages).toHaveLength(1);
    expect(messages[0].message).toContain('🎭');
    expect(messages[0].message).toContain('👤');
  });

  it('flags the FE0F-less form of a glyph whose registry value carries FE0F', () => {
    // U+2699 without U+FE0F (the gear, text presentation).
    const messages = lint("const t = '" + '\u{2699}' + " Settings';", UNLISTED);
    expect(messages).toHaveLength(1);
  });

  it('flags the FE0F-less form of the alias glyph', () => {
    // U+1F3F7 without U+FE0F (the label, text presentation).
    const messages = lint("const t = '" + '\u{1F3F7}' + " Aliases';", UNLISTED);
    expect(messages).toHaveLength(1);
  });

  it('flags the FE0F-carrying registry form of the preset glyph', () => {
    const messages = lint("const t = '" + '\u{2699}\u{FE0F}' + " Presets';", UNLISTED);
    expect(messages).toHaveLength(1);
  });

  it('does not flag badge glyphs that reuse registers', () => {
    expect(lint("const t = '⚠️ Warning';", UNLISTED)).toHaveLength(0);
    expect(lint("const t = '✅ Done';", UNLISTED)).toHaveLength(0);
  });

  it('does not flag non-string literals', () => {
    expect(lint('const n = 42; const r = /🎭/u;', UNLISTED)).toHaveLength(0);
  });
});

describe('scope', () => {
  it('ignores files outside bot-client src', () => {
    expect(lint("const t = '🎭 x';", 'services/api-gateway/src/routes/x.ts')).toHaveLength(0);
  });

  it('ignores test files and __tests__ directories', () => {
    expect(
      lint("const t = '🎭 x';", 'services/bot-client/src/commands/memory/browse.test.ts')
    ).toHaveLength(0);
    expect(lint("const t = '🎭 x';", 'services/bot-client/src/utils/x.spec.ts')).toHaveLength(0);
    expect(lint("const t = '🎭 x';", 'services/bot-client/src/__tests__/x.ts')).toHaveLength(0);
  });

  it('ignores the src/test/ support tree and mock files', () => {
    expect(lint("const t = '🎭 x';", 'services/bot-client/src/test/fixtures/x.ts')).toHaveLength(0);
    expect(lint("const t = '🎭 x';", 'services/bot-client/src/utils/x.mock.ts')).toHaveLength(0);
  });

  it('covers the whole bot-client src tree, not only commands', () => {
    expect(lint("const t = '🎭 x';", 'services/bot-client/src/utils/helper.ts')).toHaveLength(1);
    expect(lint("const t = '🎭 x';", 'services/bot-client/src/services/x.ts')).toHaveLength(1);
  });

  it('stays silent at or under an allowlisted budget and reports all when over', () => {
    // Budget derived from the allowlist so a later shrink does not break this.
    const listed = 'services/bot-client/src/commands/memory/detail.ts';
    const budget = ENTITY_GLYPH_ALLOWLIST[listed];
    expect(budget).toBeGreaterThan(0);
    const atBudget = Array.from({ length: budget }, (_, i) => `const a${i} = '🧠 x';`).join('\n');
    expect(lint(atBudget, listed)).toHaveLength(0);
    const over = lint(`${atBudget}\nconst extra = '🧠 y';`, listed);
    expect(over).toHaveLength(budget + 1);
    expect(over[0].message).toContain(`budget of ${budget}`);
  });
});
