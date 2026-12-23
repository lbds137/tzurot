import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./github-prs.js', () => ({
  discoverPrevTag: vi.fn(),
  tagTimestamp: vi.fn(),
  listMergedPrsSince: vi.fn(),
  listRangeChangedFiles: vi.fn(),
  listTrackedVersionedPackageJsonPaths: vi.fn(),
  DEFAULT_BASE_BRANCH: 'develop',
}));

import {
  releaseRange,
  formatRangeReport,
  classifyPr,
  isNonRuntimeFile,
  rangeCutSignal,
  RELEASE_RANGE_EXIT_OVER_THRESHOLD,
} from './range.js';
import {
  discoverPrevTag,
  tagTimestamp,
  listMergedPrsSince,
  listRangeChangedFiles,
  listTrackedVersionedPackageJsonPaths,
} from './github-prs.js';
import type { MergedPr } from './notes-format.js';

const mockedDiscoverPrevTag = vi.mocked(discoverPrevTag);
const mockedTagTimestamp = vi.mocked(tagTimestamp);
const mockedListMergedPrsSince = vi.mocked(listMergedPrsSince);
const mockedListRangeChangedFiles = vi.mocked(listRangeChangedFiles);
const mockedListTrackedVersionedPackageJsonPaths = vi.mocked(listTrackedVersionedPackageJsonPaths);

const RUNTIME_FILE = 'services/bot-client/src/index.ts';

/** Build `n` distinct changed file paths for diff-size fixtures. */
function filesOf(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `src/file-${i + 1}.ts`);
}

/** Build `n` distinct versioned `package.json` paths, starting with root `package.json`. */
function packageManifestsOf(n: number): string[] {
  return Array.from({ length: n }, (_, i) =>
    i === 0 ? 'package.json' : `packages/pkg-${i}/package.json`
  );
}

/** Build `n` runtime-classified PRs with distinct numbers, titles and merge times. */
function prsOf(n: number): MergedPr[] {
  return Array.from({ length: n }, (_, i) => ({
    number: i + 1,
    title: `feat: pr ${i + 1}`,
    mergedAt: new Date(Date.UTC(2026, 3, 22) + i * 60_000).toISOString(),
    files: [RUNTIME_FILE],
  }));
}

describe('isNonRuntimeFile', () => {
  it('excludes files under the tooling/test-support packages', () => {
    expect(isNonRuntimeFile('packages/tooling/src/release/range.ts')).toBe(true);
    expect(isNonRuntimeFile('packages/test-utils/src/pglite.ts')).toBe(true);
    expect(isNonRuntimeFile('packages/test-factories/src/user.ts')).toBe(true);
  });

  it('excludes .claude/, docs/, backlog/, tracker/, .github/, and .husky/', () => {
    expect(isNonRuntimeFile('.claude/rules/05-tooling.md')).toBe(true);
    expect(isNonRuntimeFile('docs/reference/tooling/OPS_CLI_REFERENCE.md')).toBe(true);
    expect(isNonRuntimeFile('backlog/now.md')).toBe(true);
    expect(isNonRuntimeFile('tracker/tasks/task-1.md')).toBe(true);
    expect(isNonRuntimeFile('.github/workflows/ci.yml')).toBe(true);
    expect(isNonRuntimeFile('.husky/pre-push')).toBe(true);
  });

  it('excludes planning/', () => {
    expect(isNonRuntimeFile('planning/now.md')).toBe(true);
  });

  it('excludes root-level markdown files', () => {
    expect(isNonRuntimeFile('CLAUDE.md')).toBe(true);
    expect(isNonRuntimeFile('CURRENT.md')).toBe(true);
    expect(isNonRuntimeFile('README.md')).toBe(true);
  });

  it('does NOT exclude root package.json or pnpm-lock.yaml — they affect deployed builds', () => {
    expect(isNonRuntimeFile('package.json')).toBe(false);
    expect(isNonRuntimeFile('pnpm-lock.yaml')).toBe(false);
  });

  it('does NOT exclude a runtime service or shared-package file', () => {
    expect(isNonRuntimeFile('services/bot-client/src/index.ts')).toBe(false);
    expect(isNonRuntimeFile('packages/common-types/src/constants/foo.ts')).toBe(false);
  });
});

describe('classifyPr', () => {
  it('classifies non-runtime when every changed file is excluded', () => {
    expect(classifyPr(['docs/README.md', 'planning/now.md'])).toBe('non-runtime');
  });

  it('classifies runtime when at least one changed file is not excluded', () => {
    expect(classifyPr(['docs/README.md', 'services/bot-client/src/index.ts'])).toBe('runtime');
  });

  it('classifies runtime for a root package.json-only change', () => {
    expect(classifyPr(['package.json'])).toBe('runtime');
  });

  it('classifies non-runtime for a .github-only change', () => {
    expect(classifyPr(['.github/workflows/ci.yml'])).toBe('non-runtime');
  });

  it('classifies non-runtime for a tracker/docs-only change', () => {
    expect(classifyPr(['tracker/tasks/task-1.md', 'docs/reference/guides/TESTING.md'])).toBe(
      'non-runtime'
    );
  });

  it('fails toward runtime when the PR reports no files (anomalous for a merged PR)', () => {
    expect(classifyPr(undefined)).toBe('runtime');
    expect(classifyPr([])).toBe('runtime');
  });

  it('fails toward runtime at the gh files-list cap (100 entries), even all-excluded', () => {
    // gh truncates the per-PR files list; unseen files past the cap could be
    // runtime, so a capped list must never classify non-runtime.
    const capped = Array.from({ length: 100 }, (_, i) => `docs/file-${i}.md`);
    expect(classifyPr(capped)).toBe('runtime');
    // One below the cap with the same shape stays honestly non-runtime.
    expect(classifyPr(capped.slice(0, 99))).toBe('non-runtime');
  });
});

describe('formatRangeReport', () => {
  const baseOptions = {
    fromTag: 'v3.0.0-beta.103',
    fromTimestamp: '2026-04-22T10:00:00Z',
    base: 'develop',
  };

  it('renders the header, one line per PR ordered by mergedAt, and the trailer', () => {
    const prs: MergedPr[] = [
      {
        number: 870,
        title: 'feat(api): X',
        mergedAt: '2026-04-22T12:00:00Z',
        files: ['services/api-gateway/src/x.ts'],
      },
      {
        number: 869,
        title: 'docs: Y',
        mergedAt: '2026-04-22T11:00:00Z',
        files: ['docs/README.md'],
      },
    ];

    const { report } = formatRangeReport(prs, baseOptions);
    const lines = report.split('\n');

    expect(lines[0]).toBe('Range: v3.0.0-beta.103 (2026-04-22T10:00:00Z) → develop');
    // #869 (earlier mergedAt) comes before #870 despite appearing second in input.
    const prLines = lines.filter(l => l.startsWith('#'));
    expect(prLines).toEqual([
      '#869  2026-04-22  [non-runtime]  docs: Y',
      '#870  2026-04-22  [runtime]  feat(api): X',
    ]);
    expect(report).toContain('Total: 2 PRs — 1 runtime, 1 non-runtime');
  });

  it('renders an empty-range report with zero counts and no PR lines', () => {
    const { report } = formatRangeReport([], baseOptions);
    const lines = report.split('\n');
    expect(lines[0]).toBe('Range: v3.0.0-beta.103 (2026-04-22T10:00:00Z) → develop');
    expect(lines.some(l => l.startsWith('#'))).toBe(false);
    expect(report).toContain('Total: 0 PRs — 0 runtime, 0 non-runtime');
  });

  it('uses the singular noun for a one-PR range', () => {
    const prs: MergedPr[] = [
      { number: 1, title: 'feat: x', mergedAt: '2026-04-22T11:00:00Z', files: ['services/a.ts'] },
    ];
    const { report } = formatRangeReport(prs, baseOptions);
    expect(report).toContain('Total: 1 PR — 1 runtime, 0 non-runtime');
  });

  it('adds the release-cadence threshold note at exactly 10 runtime PRs', () => {
    const prs: MergedPr[] = Array.from({ length: 10 }, (_, i) => ({
      number: i,
      title: `feat: pr ${i}`,
      mergedAt: `2026-04-22T${String(i).padStart(2, '0')}:00:00Z`,
      files: ['services/bot-client/src/index.ts'],
    }));

    const { report } = formatRangeReport(prs, baseOptions);
    expect(report).toContain('Total: 10 PRs — 10 runtime, 0 non-runtime');
    expect(report).toContain('Runtime count at release-cadence threshold (~10)');
    expect(report).toContain('10-working-posture.md § Ship in bounded units');
  });

  it('omits the threshold note below 10 runtime PRs', () => {
    const prs: MergedPr[] = Array.from({ length: 9 }, (_, i) => ({
      number: i,
      title: `feat: pr ${i}`,
      mergedAt: `2026-04-22T${String(i).padStart(2, '0')}:00:00Z`,
      files: ['services/bot-client/src/index.ts'],
    }));

    const { report } = formatRangeReport(prs, baseOptions);
    expect(report).not.toContain('release-cadence threshold');
  });
  it('reports diff size, the axis the runtime count does not measure', () => {
    // A range can be almost entirely non-runtime and still hand the release
    // reviewer every one of those files. Runtime count answers "how much prod
    // risk"; this answers "how much is there to read".
    const prs: MergedPr[] = [
      { number: 1, title: 'docs: a', mergedAt: '2026-04-22T11:00:00Z', files: ['docs/a.md'] },
    ];

    const { report } = formatRangeReport(prs, { ...baseOptions, changedFiles: 175 });

    expect(report).toContain(
      'Diff size: 175 files changed (GitHub stops rendering a diff at 300).'
    );
    expect(report).not.toContain('review-capacity threshold');
  });

  it('advises a cut on diff size even when the runtime count is nowhere near its own threshold', () => {
    // The whole point of the second trigger: one non-runtime PR, so the
    // runtime trailer stays silent, yet the diff is past what a reviewer can
    // hold. Both trailers must be independently reachable.
    const prs: MergedPr[] = [
      { number: 1, title: 'docs: a', mergedAt: '2026-04-22T11:00:00Z', files: ['docs/a.md'] },
    ];

    const { report } = formatRangeReport(prs, { ...baseOptions, changedFiles: 250 });

    expect(report).toContain('review-capacity threshold');
    expect(report).not.toContain('Runtime count at release-cadence threshold');
  });

  it('does NOT advise at one file below the threshold — pins the >= boundary from below', () => {
    const prs: MergedPr[] = [
      { number: 1, title: 'docs: a', mergedAt: '2026-04-22T11:00:00Z', files: ['docs/a.md'] },
    ];
    const { report } = formatRangeReport(prs, { ...baseOptions, changedFiles: 249 });
    expect(report).toContain('Diff size: 249 files changed');
    expect(report).not.toContain('review-capacity threshold');
  });

  it('omits the diff-size line entirely when the count is unavailable', () => {
    // listRangeChangedFiles returns undefined rather than throwing when git
    // cannot answer; the report must degrade to silence, not to "0 files".
    const prs: MergedPr[] = [
      { number: 1, title: 'docs: a', mergedAt: '2026-04-22T11:00:00Z', files: ['docs/a.md'] },
    ];

    const { report } = formatRangeReport(prs, baseOptions);

    expect(report).not.toContain('Diff size:');
    expect(report).not.toContain('review-capacity threshold');
  });

  it('prints a zero diff size rather than omitting it — 0 is an answer, undefined is not', () => {
    const { report } = formatRangeReport([], { ...baseOptions, changedFiles: 0 });
    expect(report).toContain('Diff size: 0 files changed');
  });

  it('renders the projected diff size and review-capacity advisory when pending bump files push past the ceiling', () => {
    const prs: MergedPr[] = [
      { number: 1, title: 'docs: a', mergedAt: '2026-04-22T11:00:00Z', files: ['docs/a.md'] },
    ];

    const { report, signal } = formatRangeReport(prs, {
      ...baseOptions,
      changedFiles: 288,
      pendingBumpFiles: 16,
    });

    expect(report).toContain(
      'Diff size: 288 files changed (+16 version-bump = 304 projected; GitHub stops rendering a diff at 300).'
    );
    expect(report).toContain('review-capacity threshold');
    expect(signal.overFiles).toBe(true);
    expect(signal.exit).toBe(RELEASE_RANGE_EXIT_OVER_THRESHOLD);
  });

  it('advises a cut when pending bump files push the projected count across the 250 boundary, and stays quiet at 249', () => {
    const prs: MergedPr[] = [
      { number: 1, title: 'docs: a', mergedAt: '2026-04-22T11:00:00Z', files: ['docs/a.md'] },
    ];

    const atBoundary = formatRangeReport(prs, {
      ...baseOptions,
      changedFiles: 234,
      pendingBumpFiles: 16,
    });
    expect(atBoundary.report).toContain(
      'Diff size: 234 files changed (+16 version-bump = 250 projected; GitHub stops rendering a diff at 300).'
    );
    expect(atBoundary.report).toContain('review-capacity threshold');
    expect(atBoundary.signal.overFiles).toBe(true);
    expect(atBoundary.signal.exit).toBe(RELEASE_RANGE_EXIT_OVER_THRESHOLD);

    const belowBoundary = formatRangeReport(prs, {
      ...baseOptions,
      changedFiles: 233,
      pendingBumpFiles: 16,
    });
    expect(belowBoundary.report).toContain(
      'Diff size: 233 files changed (+16 version-bump = 249 projected; GitHub stops rendering a diff at 300).'
    );
    expect(belowBoundary.report).not.toContain('review-capacity threshold');
    expect(belowBoundary.signal.overFiles).toBe(false);
    expect(belowBoundary.signal.exit).toBe(0);
  });

  it('omits the version-bump suffix when pendingBumpFiles is 0', () => {
    const prs: MergedPr[] = [
      { number: 1, title: 'docs: a', mergedAt: '2026-04-22T11:00:00Z', files: ['docs/a.md'] },
    ];

    const { report } = formatRangeReport(prs, {
      ...baseOptions,
      changedFiles: 175,
      pendingBumpFiles: 0,
    });

    expect(report).toContain(
      'Diff size: 175 files changed (GitHub stops rendering a diff at 300).'
    );
    expect(report).not.toContain('version-bump');
  });
});

describe('rangeCutSignal', () => {
  it('exits 3 with 10 runtime PRs — both backstops at threshold (claim A)', () => {
    const signal = rangeCutSignal(prsOf(10), 250);
    expect(signal.overRuntime).toBe(true);
    expect(signal.overFiles).toBe(true);
    expect(signal.exit).toBe(RELEASE_RANGE_EXIT_OVER_THRESHOLD);
  });

  it('exits 3 on the file backstop alone — 2 runtime PRs, 250 files (claim B)', () => {
    const signal = rangeCutSignal(prsOf(2), 250);
    expect(signal.overRuntime).toBe(false);
    expect(signal.overFiles).toBe(true);
    expect(signal.exit).toBe(RELEASE_RANGE_EXIT_OVER_THRESHOLD);
  });

  it('exits 0 with 9 runtime PRs and 249 files — both under (claim C)', () => {
    const signal = rangeCutSignal(prsOf(9), 249);
    expect(signal.overRuntime).toBe(false);
    expect(signal.overFiles).toBe(false);
    expect(signal.exit).toBe(0);
  });

  it('unmeasured diff skips the file check, not the runtime one (claim D)', () => {
    const under = rangeCutSignal(prsOf(2), undefined);
    expect(under.overFiles).toBe(false);
    expect(under.exit).toBe(0);

    const over = rangeCutSignal(prsOf(11), undefined);
    expect(over.overRuntime).toBe(true);
    expect(over.exit).toBe(RELEASE_RANGE_EXIT_OVER_THRESHOLD);
  });

  it('exits 0 for an empty range (claim E)', () => {
    expect(rangeCutSignal([], undefined).exit).toBe(0);
    expect(rangeCutSignal([], 0).exit).toBe(0);
  });

  it('exits 3 at the runtime boundary alone — 10 runtime PRs, 0 files (runtime axis isolated)', () => {
    // changedFiles 0 keeps the file axis measured-and-under, so only the
    // runtime count can trip the exit — pinning the exact 10 boundary the
    // claims C (9-under) and D (11-over) tests bracket around.
    const signal = rangeCutSignal(prsOf(10), 0);
    expect(signal.overRuntime).toBe(true);
    expect(signal.overFiles).toBe(false);
    expect(signal.exit).toBe(RELEASE_RANGE_EXIT_OVER_THRESHOLD);
  });

  it('counts classified runtime PRs only — 9 runtime + 1 docs at 249 files exits 0', () => {
    // A prs.length comparison would read 10 here and trip the runtime
    // backstop on a docs-only PR; only the classified runtime count may
    // drive the signal.
    const prs: MergedPr[] = [
      ...prsOf(9),
      { number: 10, title: 'docs: x', mergedAt: '2026-04-22T23:00:00Z', files: ['docs/x.md'] },
    ];
    const signal = rangeCutSignal(prs, 249);
    expect(signal.exit).toBe(0);
    expect(signal.runtimeCount).toBe(9);
    expect(signal.overRuntime).toBe(false);
    expect(signal.overFiles).toBe(false);
  });

  it('folds pendingBumpFiles into the projected file count at the 250 boundary (234 + 16 = 250)', () => {
    const signal = rangeCutSignal(prsOf(2), 234, 16);
    expect(signal.overRuntime).toBe(false);
    expect(signal.overFiles).toBe(true);
    expect(signal.exit).toBe(RELEASE_RANGE_EXIT_OVER_THRESHOLD);
  });

  it('stays under the file backstop one file below the projected boundary (233 + 16 = 249)', () => {
    const signal = rangeCutSignal(prsOf(2), 233, 16);
    expect(signal.overRuntime).toBe(false);
    expect(signal.overFiles).toBe(false);
    expect(signal.exit).toBe(0);
  });

  it('skips the file check when changedFiles is undefined even if pendingBumpFiles is positive', () => {
    const signal = rangeCutSignal(prsOf(2), undefined, 16);
    expect(signal.overRuntime).toBe(false);
    expect(signal.overFiles).toBe(false);
    expect(signal.exit).toBe(0);
  });
});

describe('releaseRange', () => {
  let stdout: string;
  let stderr: string;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockedListTrackedVersionedPackageJsonPaths.mockReturnValue([]);
    stdout = '';
    stderr = '';
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      stdout += String(chunk);
      return true;
    });
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      stderr += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it('auto-discovers the previous tag and default base when options are empty', () => {
    mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
    mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
    mockedListMergedPrsSince.mockReturnValueOnce([
      {
        number: 869,
        title: 'feat(ai): X',
        mergedAt: '2026-04-22T11:00:00Z',
        files: ['services/ai-worker/x.ts'],
      },
    ]);

    releaseRange({});

    expect(mockedDiscoverPrevTag).toHaveBeenCalledOnce();
    expect(mockedTagTimestamp).toHaveBeenCalledWith('v3.0.0-beta.103');
    expect(mockedListMergedPrsSince).toHaveBeenCalledWith('2026-04-22T10:00:00Z', 'develop');
    expect(stdout).toContain('Range: v3.0.0-beta.103');
    expect(stdout).toContain('#869');
  });

  it('uses --from and --base verbatim, without calling discoverPrevTag', () => {
    mockedTagTimestamp.mockReturnValueOnce('2026-04-20T00:00:00Z');
    mockedListMergedPrsSince.mockReturnValueOnce([]);
    mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(5));

    releaseRange({ from: 'v3.0.0-beta.101', base: 'main' });

    expect(mockedDiscoverPrevTag).not.toHaveBeenCalled();
    expect(mockedTagTimestamp).toHaveBeenCalledWith('v3.0.0-beta.101');
    expect(mockedListMergedPrsSince).toHaveBeenCalledWith('2026-04-20T00:00:00Z', 'main');
    expect(mockedListRangeChangedFiles).toHaveBeenCalledWith('v3.0.0-beta.101', 'main');
    expect(mockedListTrackedVersionedPackageJsonPaths).toHaveBeenCalledWith('main');
  });

  it('threads the range file count into the printed report', () => {
    // The seam: formatRangeReport is unit-tested with changedFiles passed in
    // directly, so only this asserts releaseRange actually calls the lister
    // and forwards its result. Without it the wiring could be dropped and
    // every formatRangeReport test would still pass.
    mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
    mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
    mockedListMergedPrsSince.mockReturnValueOnce([]);
    mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(175));

    releaseRange({});

    expect(mockedListRangeChangedFiles).toHaveBeenCalledWith('v3.0.0-beta.103', 'develop');
    expect(stdout).toContain('Diff size: 175 files changed');
  });

  it('folds untouched versioned package.json files into the projected diff size and trips exit 3 (288 + 16 = 304)', () => {
    const exitCodeBefore = process.exitCode;
    try {
      const manifests = packageManifestsOf(17);
      const changed = ['package.json', ...filesOf(287)];
      mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
      mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
      mockedListMergedPrsSince.mockReturnValueOnce(prsOf(2));
      mockedListRangeChangedFiles.mockReturnValueOnce(changed);
      mockedListTrackedVersionedPackageJsonPaths.mockReturnValueOnce(manifests);

      releaseRange({});

      expect(mockedListTrackedVersionedPackageJsonPaths).toHaveBeenCalledWith('develop');
      expect(stdout).toContain(
        'Diff size: 288 files changed (+16 version-bump = 304 projected; GitHub stops rendering a diff at 300).'
      );
      expect(stdout).toContain('review-capacity threshold');
      expect(process.exitCode).toBe(3);
    } finally {
      process.exitCode = exitCodeBefore;
    }
  });

  it('omits the version-bump suffix post-bump when every versioned package.json is already in the diff', () => {
    const exitCodeBefore = process.exitCode;
    try {
      const manifests = packageManifestsOf(17);
      const changed = [...manifests, ...filesOf(100)];
      mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
      mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
      mockedListMergedPrsSince.mockReturnValueOnce(prsOf(2));
      mockedListRangeChangedFiles.mockReturnValueOnce(changed);
      mockedListTrackedVersionedPackageJsonPaths.mockReturnValueOnce(manifests);

      releaseRange({});

      expect(stdout).toContain(
        'Diff size: 117 files changed (GitHub stops rendering a diff at 300).'
      );
      expect(stdout).not.toContain('version-bump');
      expect(process.exitCode).toBe(exitCodeBefore);
    } finally {
      process.exitCode = exitCodeBefore;
    }
  });

  it('trips exit 3 at the projected boundary (234 + 16 = 250) and leaves exit untouched one below (233 + 16 = 249)', () => {
    const exitCodeBefore = process.exitCode;
    const manifests = packageManifestsOf(16);

    try {
      mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
      mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
      mockedListMergedPrsSince.mockReturnValueOnce(prsOf(2));
      mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(234));
      mockedListTrackedVersionedPackageJsonPaths.mockReturnValueOnce(manifests);

      releaseRange({});
      expect(process.exitCode).toBe(3);
    } finally {
      process.exitCode = exitCodeBefore;
    }

    try {
      mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
      mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
      mockedListMergedPrsSince.mockReturnValueOnce(prsOf(2));
      mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(233));
      mockedListTrackedVersionedPackageJsonPaths.mockReturnValueOnce(manifests);

      releaseRange({});
      expect(process.exitCode).toBe(exitCodeBefore);
    } finally {
      process.exitCode = exitCodeBefore;
    }
  });

  it('degrades cleanly when tracked manifest discovery returns undefined', () => {
    const exitCodeBefore = process.exitCode;
    try {
      mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
      mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
      mockedListMergedPrsSince.mockReturnValueOnce(prsOf(2));
      mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(175));
      mockedListTrackedVersionedPackageJsonPaths.mockReturnValueOnce(undefined);

      releaseRange({});

      expect(stderr).toContain('version-bump projection was SKIPPED');
      expect(stdout).toContain(
        'Diff size: 175 files changed (GitHub stops rendering a diff at 300).'
      );
      expect(stdout).not.toContain('version-bump');
      expect(stdout).toContain('Total: 2 PRs — 2 runtime, 0 non-runtime');
      expect(process.exitCode).toBe(exitCodeBefore);
    } finally {
      process.exitCode = exitCodeBefore;
    }
  });

  it('still prints a report when the file count is unavailable', () => {
    mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
    mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
    mockedListMergedPrsSince.mockReturnValueOnce([]);
    mockedListRangeChangedFiles.mockReturnValueOnce(undefined);

    releaseRange({});

    expect(stdout).toContain('Total: 0 PRs');
    expect(stdout).not.toContain('Diff size:');
  });

  it('warns on stderr and skips manifest discovery when the diff size is unmeasurable', () => {
    mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
    mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
    mockedListMergedPrsSince.mockReturnValueOnce([]);
    mockedListRangeChangedFiles.mockReturnValueOnce(undefined);

    releaseRange({});

    expect(mockedListTrackedVersionedPackageJsonPaths).not.toHaveBeenCalled();
    expect(stderr).toContain('SKIPPED, not passed');
    expect(stdout).not.toContain('Diff size:');
  });

  it('stays quiet on stderr when the diff size IS measurable', () => {
    mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
    mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
    mockedListMergedPrsSince.mockReturnValueOnce([
      { number: 1, title: 'feat: x', mergedAt: '2026-04-22T11:00:00Z', files: ['services/a.ts'] },
    ]);
    mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(12));

    releaseRange({});

    expect(stderr).not.toContain('SKIPPED');
  });

  it('writes a stderr note and still prints the zero-count report when no PRs are in range', () => {
    mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
    mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
    mockedListMergedPrsSince.mockReturnValueOnce([]);

    releaseRange({});

    expect(stderr).toContain('No PRs merged');
    expect(stdout).toContain('Total: 0 PRs — 0 runtime, 0 non-runtime');
  });

  it('sets exit code 3 past a backstop, with the report already printed', () => {
    const exitCodeBefore = process.exitCode;
    try {
      mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
      mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
      mockedListMergedPrsSince.mockReturnValueOnce(prsOf(10));
      mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(250));

      releaseRange({});

      // The report still reaches stdout on a tripped exit. Literal 3 pins
      // the machine-readable contract itself, not just the constant's identity.
      expect(stdout).toContain('Total: 10 PRs — 10 runtime, 0 non-runtime');
      expect(stdout).toContain('Runtime count at release-cadence threshold');
      expect(process.exitCode).toBe(3);
    } finally {
      process.exitCode = exitCodeBefore;
    }
  });

  it('leaves the exit code untouched under both backstops', () => {
    const exitCodeBefore = process.exitCode;
    try {
      mockedDiscoverPrevTag.mockReturnValueOnce('v3.0.0-beta.103');
      mockedTagTimestamp.mockReturnValueOnce('2026-04-22T10:00:00Z');
      mockedListMergedPrsSince.mockReturnValueOnce([
        {
          number: 1,
          title: 'feat: x',
          mergedAt: '2026-04-22T11:00:00Z',
          files: ['services/a.ts'],
        },
      ]);
      mockedListRangeChangedFiles.mockReturnValueOnce(filesOf(12));

      releaseRange({});

      expect(process.exitCode).toBe(exitCodeBefore);
    } finally {
      process.exitCode = exitCodeBefore;
    }
  });
});
