import { describe, it, expect } from 'vitest';
import { botClientRelativePath } from './bot-client-scope.js';

describe('botClientRelativePath', () => {
  it('returns the repo-relative path for bot-client source', () => {
    expect(botClientRelativePath('services/bot-client/src/utils/customIds.ts')).toBe(
      'services/bot-client/src/utils/customIds.ts'
    );
  });

  it('suffix-matches an absolute path (cwd-independent)', () => {
    expect(botClientRelativePath('/home/x/repo/services/bot-client/src/commands/a/b.ts')).toBe(
      'services/bot-client/src/commands/a/b.ts'
    );
  });

  it('normalizes backslash separators', () => {
    expect(botClientRelativePath('C:\\repo\\services\\bot-client\\src\\utils\\x.ts')).toBe(
      'services/bot-client/src/utils/x.ts'
    );
  });

  it('returns null outside bot-client src', () => {
    expect(botClientRelativePath('services/api-gateway/src/routes/x.ts')).toBeNull();
    expect(botClientRelativePath('services/bot-client/scripts/x.ts')).toBeNull();
  });

  it('excludes test, spec and mock files', () => {
    expect(botClientRelativePath('services/bot-client/src/utils/x.test.ts')).toBeNull();
    expect(botClientRelativePath('services/bot-client/src/utils/x.spec.ts')).toBeNull();
    expect(botClientRelativePath('services/bot-client/src/utils/x.mock.ts')).toBeNull();
  });

  it('excludes __tests__ directories at any depth', () => {
    expect(botClientRelativePath('services/bot-client/src/__tests__/x.ts')).toBeNull();
    expect(botClientRelativePath('services/bot-client/src/commands/__tests__/x.ts')).toBeNull();
  });

  it('excludes the src/test/ support tree', () => {
    expect(botClientRelativePath('services/bot-client/src/test/fixtures/x.ts')).toBeNull();
  });

  it('keeps a deeper directory named test in scope (the exclusion is anchored at src)', () => {
    expect(botClientRelativePath('services/bot-client/src/commands/test/x.ts')).toBe(
      'services/bot-client/src/commands/test/x.ts'
    );
  });
});
