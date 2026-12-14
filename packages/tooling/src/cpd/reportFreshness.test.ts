import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertReportFresh,
  checkReportFreshness,
  createDefaultFreshnessDeps,
  filterScopeCandidates,
  type FreshnessDeps,
  type FreshnessReport,
} from './reportFreshness.js';

const REPORT_MTIME = 1000;

function reportWith(...files: string[]): FreshnessReport {
  const sources: Record<string, unknown> = {};
  for (const f of files) sources[f] = {};
  return { statistics: { formats: { typescript: { sources } } } };
}

function deps(mtimes: Record<string, number>, candidates: string[] = []): FreshnessDeps {
  return {
    statMtimeMs: p => mtimes[p],
    listScopeCandidates: () => candidates,
  };
}

describe('checkReportFreshness', () => {
  it('is fresh when every source is older than the report and no new candidates exist', () => {
    const result = checkReportFreshness(
      reportWith('/r/a.ts', '/r/b.ts'),
      REPORT_MTIME,
      deps({ '/r/a.ts': 500, '/r/b.ts': 1000 }, ['/r/a.ts'])
    );
    expect(result).toEqual({ fresh: true, staleFiles: [], missingFiles: [] });
  });

  it('lists an edited source (mtime newer than the report) as stale', () => {
    const result = checkReportFreshness(
      reportWith('/r/a.ts', '/r/b.ts'),
      REPORT_MTIME,
      deps({ '/r/a.ts': 1001, '/r/b.ts': 500 })
    );
    expect(result.fresh).toBe(false);
    expect(result.staleFiles).toEqual(['/r/a.ts']);
    expect(result.missingFiles).toEqual([]);
  });

  it('lists a deleted source as missing', () => {
    const result = checkReportFreshness(reportWith('/r/gone.ts'), REPORT_MTIME, deps({}));
    expect(result.fresh).toBe(false);
    expect(result.missingFiles).toEqual(['/r/gone.ts']);
    expect(result.staleFiles).toEqual([]);
  });

  it('treats a newer candidate the scan never saw as stale', () => {
    const result = checkReportFreshness(
      reportWith('/r/a.ts'),
      REPORT_MTIME,
      deps({ '/r/a.ts': 500, '/r/new.ts': 2000 }, ['/r/a.ts', '/r/new.ts'])
    );
    expect(result.fresh).toBe(false);
    expect(result.staleFiles).toEqual(['/r/new.ts']);
  });

  it('keeps the report fresh for an unseen candidate older than the report', () => {
    const result = checkReportFreshness(
      reportWith('/r/a.ts'),
      REPORT_MTIME,
      deps({ '/r/a.ts': 500, '/r/old.ts': 900 }, ['/r/old.ts'])
    );
    expect(result.fresh).toBe(true);
  });

  it('does not crash on a report without statistics', () => {
    const result = checkReportFreshness({}, REPORT_MTIME, deps({}));
    expect(result).toEqual({ fresh: true, staleFiles: [], missingFiles: [] });
  });
});

describe('filterScopeCandidates', () => {
  const ignore = ['**/*.d.ts', '**/*.test.ts', '**/test/**', '**/dist/**', 'prisma/**'];

  it('keeps plain source files and drops test, declaration and non-ts paths', () => {
    const kept = filterScopeCandidates(
      [
        'services/x/src/a.ts',
        'services/x/src/foo.test.ts',
        'services/x/test/y.ts',
        'packages/p/src/types.d.ts',
        'packages/p/dist/out.ts',
        'packages/p/README.md',
      ],
      ignore
    );
    expect(kept).toEqual(['services/x/src/a.ts']);
  });
});

describe('createDefaultFreshnessDeps', () => {
  let root: string;

  const git = (args: string[], cwd: string = root): void => {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'freshness-deps-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('lists tracked and untracked in-scope .ts files, skipping ignored globs', () => {
    git(['init', '-q']);
    writeFileSync(join(root, '.jscpd.json'), JSON.stringify({ ignore: ['**/*.test.ts'] }));
    mkdirSync(join(root, 'packages/x/src'), { recursive: true });
    for (const name of ['tracked.ts', 'untracked.ts', 'skip.test.ts']) {
      writeFileSync(join(root, 'packages/x/src', name), '');
    }
    git(['add', 'packages/x/src/tracked.ts']);

    const listed = createDefaultFreshnessDeps(root).listScopeCandidates();
    expect([...listed].sort()).toEqual([
      join(root, 'packages/x/src/tracked.ts'),
      join(root, 'packages/x/src/untracked.ts'),
    ]);
  });

  it('statMtimeMs returns a number for an existing file and undefined for a missing one', () => {
    const file = join(root, 'a.ts');
    writeFileSync(file, '');
    const { statMtimeMs } = createDefaultFreshnessDeps(root);
    expect(typeof statMtimeMs(file)).toBe('number');
    expect(statMtimeMs(join(root, 'missing.ts'))).toBeUndefined();
  });

  it('fails open to [] outside a git repo', () => {
    writeFileSync(join(root, '.jscpd.json'), '{}');
    expect(createDefaultFreshnessDeps(root).listScopeCandidates()).toEqual([]);
  });
});

class ExitCalled extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

describe('assertReportFresh', () => {
  const FUTURE = Date.now() + 10_000_000;
  let root: string;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'report-freshness-'));
    mkdirSync(join(root, 'reports/jscpd'), { recursive: true });
    writeFileSync(join(root, 'reports/jscpd/jscpd-report.json'), '{}');
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitCalled(code ?? 0);
    }) as never);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const errorText = (): string =>
    errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

  it('returns silently for a fresh report', () => {
    const file = join(root, 'src/a.ts');
    expect(() =>
      assertReportFresh(reportWith(file), false, root, deps({ [file]: 0 }))
    ).not.toThrow();
    expect(process.exit).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('exits 1 with the message, a repo-relative path, and a (deleted) suffix when stale', () => {
    const edited = join(root, 'src/edited.ts');
    const gone = join(root, 'src/gone.ts');
    expect(() =>
      assertReportFresh(reportWith(edited, gone), false, root, deps({ [edited]: FUTURE }))
    ).toThrow(ExitCalled);
    expect(process.exit).toHaveBeenCalledWith(1);
    const text = errorText();
    expect(text).toContain('run `pnpm cpd` first');
    expect(text).toContain(join('src', 'edited.ts'));
    expect(text).not.toContain(root);
    expect(text).toContain(`${join('src', 'gone.ts')} (deleted)`);
  });

  it('lists exactly 5 files and summarises the rest', () => {
    const files = Array.from({ length: 7 }, (_, i) => join(root, `src/f${i}.ts`));
    const mtimes = Object.fromEntries(files.map(f => [f, FUTURE]));
    expect(() => assertReportFresh(reportWith(...files), false, root, deps(mtimes))).toThrow(
      ExitCalled
    );
    const text = errorText();
    expect(text.match(/src\/f\d\.ts/g)).toHaveLength(5);
    expect(text).toContain('… and 2 more');
  });

  it('warns instead of exiting under allowStale', () => {
    const file = join(root, 'src/a.ts');
    expect(() =>
      assertReportFresh(reportWith(file), true, root, deps({ [file]: FUTURE }))
    ).not.toThrow();
    expect(process.exit).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('run `pnpm cpd` first'));
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
