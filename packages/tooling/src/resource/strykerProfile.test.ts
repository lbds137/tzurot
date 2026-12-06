import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
});
