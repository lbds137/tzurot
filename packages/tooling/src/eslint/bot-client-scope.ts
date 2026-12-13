/**
 * Shared file scope for the bot-client source ratchets
 * (`no-raw-entity-glyphs`, `no-raw-custom-id-split`): one definition of
 * "bot-client production source", so the rules and their allowlists agree on
 * which files count.
 */

const BOT_CLIENT_SRC_MARKER = 'services/bot-client/src/';

/** Test-support tree under bot-client src: fixtures and helpers, not product code. */
const BOT_CLIENT_TEST_DIR = `${BOT_CLIENT_SRC_MARKER}test/`;

/**
 * The repo-relative path of the linted file (forward slashes), or null when
 * the file is outside bot-client src or is test code: `*.test.ts`,
 * `*.spec.ts`, `*.mock.ts`, anything under a `__tests__/` directory, or
 * anything under `services/bot-client/src/test/` (anchored at src, so a
 * product directory that happens to be named `test` deeper in the tree stays
 * in scope). Suffix-matching from the marker keeps the result
 * cwd-independent (lint-staged invokes eslint from varying working
 * directories).
 */
export function botClientRelativePath(filename: string): string | null {
  const normalized = filename.replace(/\\/g, '/');
  const at = normalized.indexOf(BOT_CLIENT_SRC_MARKER);
  if (at === -1) {
    return null;
  }
  const relPath = normalized.slice(at);
  if (
    relPath.endsWith('.test.ts') ||
    relPath.endsWith('.spec.ts') ||
    relPath.endsWith('.mock.ts') ||
    relPath.includes('/__tests__/') ||
    relPath.startsWith(BOT_CLIENT_TEST_DIR)
  ) {
    return null;
  }
  return relPath;
}
