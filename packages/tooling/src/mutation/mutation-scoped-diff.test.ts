import { describe, it, expect, vi, afterEach } from 'vitest';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import type { PathLike, PathOrFileDescriptor } from 'node:fs';
import {
  parseGitDiff,
  diffHasAddedLineHunks,
  collectNonCommentFiles,
  isMutationTarget,
  resolveOwningPackage,
  buildPlans,
  type ResolvedFile,
} from './mutation-scoped-diff.js';

vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));

const mockExists = vi.mocked(existsSync);
const mockRead = vi.mocked(readFileSync);

const REPO_ROOT = '/repo';
const IDENTITY_MANIFEST = JSON.stringify({
  name: '@tzurot/identity',
  devDependencies: { '@stryker-mutator/core': '^10.0.0' },
});
const COMMON_TYPES_MANIFEST = JSON.stringify({ name: '@tzurot/common-types' });

const IDENTITY_FILE = 'packages/identity/src/personality/PersonalityLoader.ts';

const DIFF_SAMPLE = [
  `diff --git a/${IDENTITY_FILE} b/${IDENTITY_FILE}`,
  'index 1111111..2222222 100644',
  `--- a/${IDENTITY_FILE}`,
  `+++ b/${IDENTITY_FILE}`,
  '@@ -0,0 +1,3 @@',
  '+export const fresh = true;',
  '+export const eager = false;',
  '+export const third = 3;',
  `diff --git a/packages/identity/src/personality/PersonalityLoader.test.ts b/packages/identity/src/personality/PersonalityLoader.test.ts`,
  `+++ b/packages/identity/src/personality/PersonalityLoader.test.ts`,
  '@@ -5,2 +5,0 @@',
  '-stale test line one',
  '-stale test line two',
  '@@ -10 +11,2 @@',
  '+it("covers the new branch", () => {});',
  '+it("covers the other branch", () => {});',
  'diff --git a/packages/common-types/src/utils/dateUtils.ts b/packages/common-types/src/utils/dateUtils.ts',
  '+++ b/packages/common-types/src/utils/dateUtils.ts',
  '@@ -12 +13 @@',
  '-old',
  '+new',
].join('\n');

describe('parseGitDiff', () => {
  it('collects added/changed ranges per file from hunk headers', () => {
    const parsed = parseGitDiff(DIFF_SAMPLE);
    expect(parsed.get(IDENTITY_FILE)).toEqual([{ start: 1, end: 3 }]);
    expect(parsed.get('packages/common-types/src/utils/dateUtils.ts')).toEqual([
      { start: 13, end: 13 },
    ]);
  });

  it('parses several hunks on one file into several ranges', () => {
    const diff = [
      '+++ b/packages/identity/src/a.ts',
      '@@ -1 +2 @@',
      '+x',
      '@@ -40,2 +41,2 @@',
      '+y',
      '+z',
    ].join('\n');
    expect(parseGitDiff(diff).get('packages/identity/src/a.ts')).toEqual([
      { start: 2, end: 2 },
      { start: 41, end: 42 },
    ]);
  });

  it('gives deleted-only hunks (newCount 0) no range — nothing to mutate', () => {
    const diff = '+++ b/packages/identity/src/a.ts\n@@ -5,2 +5,0 @@\n-deleted one\n-deleted two';
    expect(parseGitDiff(diff).size).toBe(0);
  });

  it('defaults omitted hunk counts to one line', () => {
    const diff = '+++ b/packages/identity/src/a.ts\n@@ -12 +13 @@\n+new';
    expect(parseGitDiff(diff).get('packages/identity/src/a.ts')).toEqual([{ start: 13, end: 13 }]);
  });

  it('does not leak a deleted file (+/dev/null) hunks into the previous file', () => {
    const diff = [
      '+++ b/packages/identity/src/one.ts',
      '@@ -1 +2 @@',
      '+x',
      'diff --git a/packages/identity/src/gone.ts b/packages/identity/src/gone.ts',
      '--- a/packages/identity/src/gone.ts',
      '+++ /dev/null',
      '@@ -1,3 +0,0 @@',
      '-gone line',
    ].join('\n');
    const parsed = parseGitDiff(diff);
    expect([...parsed.keys()]).toEqual(['packages/identity/src/one.ts']);
    expect(parsed.get('packages/identity/src/one.ts')).toEqual([{ start: 2, end: 2 }]);
  });

  it('returns an empty map for an empty diff', () => {
    expect(parseGitDiff('').size).toBe(0);
  });

  it('parses trailing-TAB space paths and C-quoted UTF-8 octal or escaped-quote headers', () => {
    const diff = [
      'diff --git a/packages/identity/src/with space.ts b/packages/identity/src/with space.ts',
      '+++ b/packages/identity/src/with space.ts\t',
      '@@ -1 +2,2 @@',
      '+const a = 1;',
      '+const b = 2;',
      'diff --git "a/packages/identity/src/caf\\303\\251.ts" "b/packages/identity/src/caf\\303\\251.ts"',
      '+++ "b/packages/identity/src/caf\\303\\251.ts"',
      '@@ -3 +4 @@',
      '+const c = 3;',
      'diff --git "a/packages/identity/src/a\\"b.ts" "b/packages/identity/src/a\\"b.ts"',
      '+++ "b/packages/identity/src/a\\"b.ts"',
      '@@ -5 +6 @@',
      '+const d = 4;',
    ].join('\n');
    const parsed = parseGitDiff(diff);
    expect(parsed.get('packages/identity/src/with space.ts')).toEqual([{ start: 2, end: 3 }]);
    expect(parsed.get('packages/identity/src/café.ts')).toEqual([{ start: 4, end: 4 }]);
    expect(parsed.get('packages/identity/src/a"b.ts')).toEqual([{ start: 6, end: 6 }]);
  });

  it('does not reset currentFile when an added content line inside a hunk starts with "++ "', () => {
    const diff = [
      'diff --git a/packages/identity/src/counter.ts b/packages/identity/src/counter.ts',
      '--- a/packages/identity/src/counter.ts',
      '+++ b/packages/identity/src/counter.ts',
      '@@ -1 +2 @@',
      '+++ count;',
      '@@ -10 +11,2 @@',
      '+const x = 1;',
      '+const y = 2;',
    ].join('\n');
    const parsed = parseGitDiff(diff);
    expect(parsed.get('packages/identity/src/counter.ts')).toEqual([
      { start: 2, end: 2 },
      { start: 11, end: 12 },
    ]);
  });

  it('does not end hunk state on deleted "--- a/" or added "+++ " content lines inside a hunk', () => {
    const diff = [
      'diff --git a/packages/identity/src/fixture.ts b/packages/identity/src/fixture.ts',
      '--- a/packages/identity/src/fixture.ts',
      '+++ b/packages/identity/src/fixture.ts',
      '@@ -1 +2 @@',
      '--- a/foo',
      '+++ bar',
      '@@ -10 +11,2 @@',
      '+const x = 1;',
      '+const y = 2;',
    ].join('\n');
    const parsed = parseGitDiff(diff);
    expect(parsed.get('packages/identity/src/fixture.ts')).toEqual([
      { start: 2, end: 2 },
      { start: 11, end: 12 },
    ]);
    expect(collectNonCommentFiles(diff).has('packages/identity/src/fixture.ts')).toBe(true);
  });
});

describe('diffHasAddedLineHunks', () => {
  it('returns false for a delete-only diff whose deleted lines contain diff-fixture strings', () => {
    const diff = [
      'diff --git a/packages/identity/src/fixture.test.ts b/packages/identity/src/fixture.test.ts',
      'index 1111111..2222222 100644',
      '--- a/packages/identity/src/fixture.test.ts',
      '+++ b/packages/identity/src/fixture.test.ts',
      '@@ -1,3 +1,0 @@',
      "-'diff --git a/x b/x'",
      "-'+++ b/x'",
      "-'@@ -0,0 +1,3 @@'",
    ].join('\n');
    expect(diffHasAddedLineHunks(diff)).toBe(false);
  });

  it('returns true for anchored headers with an added-line hunk (including noprefix)', () => {
    const noprefix = [
      'diff --git packages/identity/src/a.ts packages/identity/src/a.ts',
      '+++ packages/identity/src/a.ts',
      '@@ -0,0 +1,2 @@',
      '+export const a = 1;',
    ].join('\n');
    expect(diffHasAddedLineHunks(noprefix)).toBe(true);
  });
});

describe('collectNonCommentFiles', () => {
  it('excludes comment-only and blank additions while keeping executable code and mixed lines', () => {
    const diff = [
      'diff --git a/packages/identity/src/commentOnly.ts b/packages/identity/src/commentOnly.ts',
      '+++ b/packages/identity/src/commentOnly.ts',
      '@@ -1,0 +2,6 @@',
      '+// line comment',
      '+',
      '+/* single-line block */',
      '+/** JSDoc start',
      '+ * JSDoc body',
      '+ */',
      'diff --git a/packages/identity/src/code.ts b/packages/identity/src/code.ts',
      '+++ b/packages/identity/src/code.ts',
      '@@ -1 +2 @@',
      '+export const live = true;',
      'diff --git a/packages/identity/src/mixed.ts b/packages/identity/src/mixed.ts',
      '+++ b/packages/identity/src/mixed.ts',
      '@@ -1 +2 @@',
      '+/* header */ export const after = 1;',
    ].join('\n');
    const files = collectNonCommentFiles(diff);
    expect(files.has('packages/identity/src/commentOnly.ts')).toBe(false);
    expect(files.has('packages/identity/src/code.ts')).toBe(true);
    expect(files.has('packages/identity/src/mixed.ts')).toBe(true);
  });

  it('excludes imports, type aliases, and interface blocks while keeping code that follows them', () => {
    const diff = [
      'diff --git a/packages/identity/src/typesOnly.ts b/packages/identity/src/typesOnly.ts',
      '+++ b/packages/identity/src/typesOnly.ts',
      '@@ -1,0 +2,12 @@',
      "+import type { Foo } from './foo.js';",
      '+import {',
      '+  bar,',
      '+  baz,',
      "+} from './bar.js';",
      '+export type Name = string;',
      '+export interface Entry {',
      '+  id: string;',
      '+  label: string;',
      '+}',
      'diff --git a/packages/identity/src/typesThenCode.ts b/packages/identity/src/typesThenCode.ts',
      '+++ b/packages/identity/src/typesThenCode.ts',
      '@@ -1,0 +2,5 @@',
      '+export interface Box {',
      '+  value: number;',
      '+}',
      '+export const box: Box = { value: 1 };',
    ].join('\n');
    const files = collectNonCommentFiles(diff);
    expect(files.has('packages/identity/src/typesOnly.ts')).toBe(false);
    expect(files.has('packages/identity/src/typesThenCode.ts')).toBe(true);
  });

  it('excludes single-line, multi-line, and wildcard re-exports while keeping code that follows them', () => {
    const diff = [
      'diff --git a/packages/identity/src/reexportsOnly.ts b/packages/identity/src/reexportsOnly.ts',
      '+++ b/packages/identity/src/reexportsOnly.ts',
      '@@ -1,0 +2,6 @@',
      "+export { x } from './x.js';",
      '+export {',
      '+  a,',
      '+  b,',
      "+} from './ab.js';",
      "+export * from './y.js';",
      'diff --git a/packages/identity/src/reexportsThenCode.ts b/packages/identity/src/reexportsThenCode.ts',
      '+++ b/packages/identity/src/reexportsThenCode.ts',
      '@@ -1,0 +2,2 @@',
      "+export * from './y.js';",
      '+export const live = 1;',
    ].join('\n');
    const files = collectNonCommentFiles(diff);
    expect(files.has('packages/identity/src/reexportsOnly.ts')).toBe(false);
    expect(files.has('packages/identity/src/reexportsThenCode.ts')).toBe(true);
  });
});

describe('isMutationTarget', () => {
  it.each([
    ['packages/identity/src/personality/PersonalityLoader.ts', true],
    ['packages/identity/src/personality/PersonalityLoader.test.ts', false],
    ['packages/identity/src/personality/PersonalityLoader.d.ts', false],
    ['packages/identity/src/personality/component.tsx', false],
    ['packages/clients/dist/index.ts', false],
    ['packages/identity/src/generated/prisma/client.ts', false],
    ['packages/clients/src/clients/_generated/user-client.ts', false],
    ['docs/notes.ts', true],
  ])('%s → %s', (file, expected) => {
    expect(isMutationTarget(file)).toBe(expected);
  });

  it('excludes the package top-level barrel when the package dir is given', () => {
    expect(isMutationTarget('packages/identity/src/index.ts', 'packages/identity')).toBe(false);
  });

  it('keeps nested index files mutable and leaves the barrel check inert without a package dir', () => {
    expect(isMutationTarget('packages/identity/src/commands/index.ts', 'packages/identity')).toBe(
      true
    );
    expect(isMutationTarget('packages/identity/src/index.ts')).toBe(true);
  });
});

describe('resolveOwningPackage', () => {
  afterEach(() => {
    mockExists.mockReset();
    mockRead.mockReset();
  });

  function stubFs(files: Record<string, string>): void {
    mockExists.mockImplementation((path: PathLike) =>
      Object.prototype.hasOwnProperty.call(files, String(path))
    );
    mockRead.mockImplementation((path: PathOrFileDescriptor) => {
      const content = files[String(path)];
      if (content === undefined) {
        throw new Error(`unexpected readFileSync: ${String(path)}`);
      }
      return content;
    });
  }

  it('walks up to the nearest manifest and reads the Stryker dep off it', () => {
    stubFs({ [`${REPO_ROOT}/packages/identity/package.json`]: IDENTITY_MANIFEST });
    expect(resolveOwningPackage(REPO_ROOT, 'packages/identity/src/a/deep/file.ts')).toEqual({
      name: '@tzurot/identity',
      dir: 'packages/identity',
      stryker: true,
    });
  });

  it('flags a package without the Stryker dep as stryker: false', () => {
    stubFs({ [`${REPO_ROOT}/packages/common-types/package.json`]: COMMON_TYPES_MANIFEST });
    const owner = resolveOwningPackage(REPO_ROOT, 'packages/common-types/src/utils/date.ts');
    expect(owner?.stryker).toBe(false);
  });

  it('returns null when no manifest exists anywhere up the tree', () => {
    stubFs({});
    expect(resolveOwningPackage(REPO_ROOT, 'packages/identity/src/a.ts')).toBeNull();
  });

  it('returns null when the manifest does not parse', () => {
    stubFs({ [`${REPO_ROOT}/packages/identity/package.json`]: '{not json' });
    expect(resolveOwningPackage(REPO_ROOT, 'packages/identity/src/a.ts')).toBeNull();
  });
});

describe('buildPlans', () => {
  const resolved: ResolvedFile[] = [
    {
      file: 'packages/identity/src/b.ts',
      packageName: '@tzurot/identity',
      packageDir: 'packages/identity',
      ranges: [{ start: 5, end: 5 }],
    },
    {
      file: 'packages/identity/src/a.ts',
      packageName: '@tzurot/identity',
      packageDir: 'packages/identity',
      ranges: [
        { start: 2, end: 2 },
        { start: 1, end: 2 },
      ],
    },
    {
      file: 'packages/clients/src/http.ts',
      packageName: '@tzurot/clients',
      packageDir: 'packages/clients',
      ranges: [{ start: 9, end: 12 }],
    },
  ];

  it('groups per package with a comma-joined, package-relative --mutate value and merges overlapping ranges', () => {
    const plans = buildPlans(resolved);
    expect(plans).toHaveLength(2);
    const identity = plans.find(plan => plan.packageName === '@tzurot/identity');
    expect(identity?.mutateArg).toBe('src/a.ts:1-2,src/b.ts:5-5');
    expect(identity?.rangeCount).toBe(2);
    expect(identity?.files).toEqual(['packages/identity/src/a.ts', 'packages/identity/src/b.ts']);
    expect(identity?.hasNonCommentRanges).toBe(true);
  });

  it('merges overlapping and adjacent ranges while keeping separated ranges distinct', () => {
    const plans = buildPlans([
      {
        file: 'packages/identity/src/a.ts',
        packageName: '@tzurot/identity',
        packageDir: 'packages/identity',
        ranges: [
          { start: 10, end: 12 },
          { start: 1, end: 3 },
          { start: 4, end: 5 },
          { start: 2, end: 6 },
        ],
        hasNonCommentRanges: false,
      },
    ]);
    expect(plans[0]?.mutateArg).toBe('src/a.ts:1-6,src/a.ts:10-12');
    expect(plans[0]?.rangeCount).toBe(2);
    expect(plans[0]?.hasNonCommentRanges).toBe(false);
  });

  it('marks a package plan hasNonCommentRanges=true when any contributing file has non-comment ranges', () => {
    const plans = buildPlans([
      {
        file: 'packages/identity/src/comment.ts',
        packageName: '@tzurot/identity',
        packageDir: 'packages/identity',
        ranges: [{ start: 1, end: 2 }],
        hasNonCommentRanges: false,
      },
      {
        file: 'packages/identity/src/code.ts',
        packageName: '@tzurot/identity',
        packageDir: 'packages/identity',
        ranges: [{ start: 3, end: 4 }],
        hasNonCommentRanges: true,
      },
    ]);
    expect(plans[0]?.hasNonCommentRanges).toBe(true);
  });

  it('strips the @tzurot/ scope for the report-path short name', () => {
    expect(buildPlans(resolved).map(plan => plan.shortName)).toEqual(['clients', 'identity']);
  });
});

describe('stryker config negation drift guard', () => {
  // This module hand-repeats the package configs' `mutate` negations as
  // EXCLUDED_SEGMENTS / barrel checks; when a config grows a negation, the
  // hand-copy must grow with it or the scoped `-m` list silently mutates files
  // the full runs exclude. The negation set is closed and small; each entry
  // maps a package-relative negation glob to one concrete example file shape
  // it must exclude.
  const NEGATION_EXAMPLES: Record<string, string> = {
    'src/**/*.test.ts': 'src/utils/dateUtils.test.ts',
    'src/index.ts': 'src/index.ts',
    'src/clients/_generated/**': 'src/clients/_generated/user-client.ts',
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('isMutationTarget excludes an example file for every negation in every real package config', async () => {
    // The file's module-level node:fs mock is for resolveOwningPackage; the
    // drift guard reads the REAL configs, so it uses the real fs and imports
    // each config by absolute URL. Importing a config resolves the resource
    // profile, so the test pins a known profile rather than whatever valid one
    // the shell chose. A malformed shell knob is not covered here: vitest's
    // own config resolves the profile first and aborts the run before this test.
    vi.stubEnv('RESOURCE_PROFILE', 'full');
    vi.stubEnv('LOW_RESOURCE_MODE', undefined);
    vi.stubEnv('TURBO_CONCURRENCY', undefined);
    vi.stubEnv('VITEST_MAX_WORKERS', undefined);
    vi.stubEnv('STRYKER_CONCURRENCY', undefined);
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const packagesDir = path.resolve(__dirname, '../../..');
    const configPaths = realFs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(packagesDir, entry.name, 'stryker.config.mjs'))
      .filter(configPath => realFs.existsSync(configPath));

    expect(configPaths.length).toBeGreaterThan(0);

    for (const configPath of configPaths) {
      const packageDir = path
        .relative(path.resolve(packagesDir, '..'), path.dirname(configPath))
        .split(path.sep)
        .join('/');
      const mod = (await import(pathToFileURL(configPath).href)) as {
        default?: { mutate?: string[] };
        mutate?: string[];
      };
      const negations = ((mod.default ?? mod).mutate ?? []).filter(entry => entry.startsWith('!'));

      expect(negations.length, `${packageDir}/stryker.config.mjs negations found`).toBeGreaterThan(
        0
      );

      for (const negation of negations) {
        const example = NEGATION_EXAMPLES[negation.slice(1)];
        if (example === undefined) {
          throw new Error(
            `${packageDir}/stryker.config.mjs carries negation "${negation}" with no ` +
              'NEGATION_EXAMPLES mapping — add the pattern → example pair here AND the ' +
              'matching exclusion to isMutationTarget, or the scoped -m list will mutate ' +
              'files the full runs exclude'
          );
        }
        expect(
          isMutationTarget(`${packageDir}/${example}`, packageDir),
          `${packageDir}: negation ${negation} must exclude ${example}`
        ).toBe(false);
      }
    }
  });
});
