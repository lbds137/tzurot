import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { UsageError } from '../utils/errors.js';
import { liveStrykerConcurrency, resolveStrykerConcurrency } from './strykerProfile.js';

const GIB = 1024 ** 3;
const tempDirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sprof-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveStrykerConcurrency', () => {
  it('resolves low on a 14-GiB machine with no env', () => {
    expect(
      resolveStrykerConcurrency({ env: {}, rootDir: makeDir(), cpus: 8, memTotalBytes: 14 * GIB })
    ).toBe(2);
  });

  it('resolves full under CI', () => {
    expect(
      resolveStrykerConcurrency({
        env: { CI: 'true' },
        rootDir: makeDir(),
        cpus: 4,
        memTotalBytes: 32 * GIB,
      })
    ).toBe(4);
  });

  it('resolves cloud (2) on a 4-CPU, 32-GiB machine with no env', () => {
    expect(
      resolveStrykerConcurrency({ env: {}, rootDir: makeDir(), cpus: 4, memTotalBytes: 32 * GIB })
    ).toBe(2);
  });

  it('resolves full (4) on an 8-CPU, 32-GiB non-CI machine', () => {
    expect(
      resolveStrykerConcurrency({ env: {}, rootDir: makeDir(), cpus: 8, memTotalBytes: 32 * GIB })
    ).toBe(4);
  });

  it('an explicit STRYKER_CONCURRENCY overrides the table', () => {
    expect(
      resolveStrykerConcurrency({
        env: { CI: 'true', STRYKER_CONCURRENCY: '3' },
        rootDir: makeDir(),
        cpus: 4,
        memTotalBytes: 32 * GIB,
      })
    ).toBe(3);
  });

  it('an invalid RESOURCE_PROFILE throws rather than falling back', () => {
    expect(() =>
      resolveStrykerConcurrency({
        env: { RESOURCE_PROFILE: 'tiny' },
        rootDir: makeDir(),
        cpus: 8,
        memTotalBytes: 14 * GIB,
      })
    ).toThrow(UsageError);
  });
});

describe('liveStrykerConcurrency', () => {
  it('logs one profile line containing stryker and returns the table value for RESOURCE_PROFILE=full', () => {
    vi.stubEnv('RESOURCE_PROFILE', 'full');
    vi.stubEnv('STRYKER_CONCURRENCY', undefined);
    const log = vi.fn<(line: string) => void>();
    const concurrency = liveStrykerConcurrency(makeDir(), log);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain('stryker');
    expect(concurrency).toBe(4);
  });

  it('reads the .env layer from the rootDir argument, not the process cwd', () => {
    const dir = makeDir();
    // A git repo keeps readEnvFileValues' main-checkout fallback inside this temp dir.
    execFileSync('git', ['init', '--quiet', dir], { stdio: 'ignore' });
    writeFileSync(join(dir, '.env'), 'RESOURCE_PROFILE=full\n');
    vi.stubEnv('RESOURCE_PROFILE', undefined);
    vi.stubEnv('LOW_RESOURCE_MODE', undefined);
    vi.stubEnv('CI', undefined);
    vi.stubEnv('STRYKER_CONCURRENCY', undefined);
    const log = vi.fn<(line: string) => void>();
    const concurrency = liveStrykerConcurrency(dir, log);
    expect(concurrency).toBe(4);
    expect(log.mock.calls[0]?.[0]).toContain('full');
  });

  it('an explicit STRYKER_CONCURRENCY in process.env wins over the table', () => {
    vi.stubEnv('RESOURCE_PROFILE', 'full');
    vi.stubEnv('STRYKER_CONCURRENCY', '3');
    const log = vi.fn<(line: string) => void>();
    expect(liveStrykerConcurrency(makeDir(), log)).toBe(3);
  });

  it('an invalid STRYKER_CONCURRENCY in process.env throws UsageError', () => {
    vi.stubEnv('RESOURCE_PROFILE', 'full');
    vi.stubEnv('STRYKER_CONCURRENCY', 'abc');
    const log = vi.fn<(line: string) => void>();
    expect(() => liveStrykerConcurrency(makeDir(), log)).toThrow(UsageError);
  });
});

describe('liveStrykerConcurrency default log', () => {
  it('writes one profile line to process.stderr when no log is passed', () => {
    vi.stubEnv('RESOURCE_PROFILE', 'full');
    vi.stubEnv('STRYKER_CONCURRENCY', undefined);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      liveStrykerConcurrency(makeDir());
      expect(write).toHaveBeenCalledTimes(1);
      expect(String(write.mock.calls[0]?.[0])).toMatch(/^resource profile: /);
    } finally {
      write.mockRestore();
    }
  });
});

describe('stryker config guard', () => {
  const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

  function strykerConfigs(): string[] {
    const found: string[] = [];
    for (const top of ['packages', 'services']) {
      const dir = join(REPO_ROOT, top);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const config = join(dir, entry.name, 'stryker.config.mjs');
        if (existsSync(config)) found.push(config);
      }
    }
    return found;
  }

  it('every stryker config routes its concurrency through liveStrykerConcurrency', () => {
    const configs = strykerConfigs();
    // Positive control: the glob must find the configs, or the empty offender
    // list below would pass vacuously.
    expect(configs.length).toBeGreaterThan(0);
    const offenders = configs
      .filter(config => !readFileSync(config, 'utf-8').includes('liveStrykerConcurrency('))
      .map(config => relative(REPO_ROOT, config));
    expect(offenders).toEqual([]);
  });
});
