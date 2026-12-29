import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkLockfileKeys, findLockfileKeyViolations } from './check-lockfile-keys.js';

describe('findLockfileKeyViolations', () => {
  it('returns no findings for a valid lockfile snippet', () => {
    const valid = [
      "lockfileVersion: '9.0'",
      'importers:',
      "  '.':",
      '    dependencies:',
      '      tslib:',
      '        specifier: ^2.9.1',
      '        version: 2.9.1',
      'packages:',
      '  tslib@2.9.1:',
      '    resolution: {integrity: sha512-abc}',
      'snapshots:',
      '  tslib@2.9.1: {}',
      '',
    ].join('\n');

    expect(findLockfileKeyViolations(valid)).toEqual([]);
  });

  it('flags the duplicated snapshot key shape from PR #2798 with its exact line', () => {
    const duplicated = [
      "lockfileVersion: '9.0'",
      'snapshots:',
      "  '@tybys/wasm-util@0.10.5':",
      '    dependencies:',
      '      tslib: 2.9.1',
      '',
      "  '@tybys/wasm-util@0.10.5':",
      '    dependencies:',
      '      tslib: 2.9.1',
      '    optional: true',
      '',
    ].join('\n');

    const findings = findLockfileKeyViolations(duplicated);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('DUPLICATE_KEY');
    expect(findings[0]?.line).toBe(7);
    expect(findings[0]?.column).toBe(3);
  });

  it('reports duplicate keys across packages, snapshots, and nested importers', () => {
    const duplicated = [
      "lockfileVersion: '9.0'",
      'importers:',
      "  '.':",
      '    dependencies:',
      '      foo:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      '      foo:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      'packages:',
      '  foo@1.0.0:',
      '    resolution: {integrity: sha512-a}',
      '  foo@1.0.0:',
      '    resolution: {integrity: sha512-b}',
      'snapshots:',
      '  foo@1.0.0: {}',
      '  foo@1.0.0: {}',
      '',
    ].join('\n');

    const findings = findLockfileKeyViolations(duplicated);
    expect(findings.map(f => [f.code, f.line])).toEqual([
      ['DUPLICATE_KEY', 8],
      ['DUPLICATE_KEY', 14],
      ['DUPLICATE_KEY', 18],
    ]);
  });

  it('reports a duplicate top-level section key', () => {
    const duplicated = [
      "lockfileVersion: '9.0'",
      'snapshots:',
      '  a@1.0.0: {}',
      'snapshots:',
      '  b@1.0.0: {}',
      '',
    ].join('\n');

    const findings = findLockfileKeyViolations(duplicated);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('DUPLICATE_KEY');
    expect(findings[0]?.line).toBe(4);
  });

  it('reports malformed YAML syntax errors', () => {
    const malformed = ['snapshots:', '  broken: [unclosed', ''].join('\n');

    const findings = findLockfileKeyViolations(malformed);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every(f => f.code !== 'DUPLICATE_KEY')).toBe(true);
    expect(findings.every(f => f.line !== null)).toBe(true);
  });

  it('reports an empty or whitespace-only lockfile', () => {
    expect(findLockfileKeyViolations('')).toEqual([
      {
        code: 'EMPTY_LOCKFILE',
        message: 'pnpm-lock.yaml is empty',
        line: null,
        column: null,
      },
    ]);
    expect(findLockfileKeyViolations('   \n\t\n')).toEqual([
      {
        code: 'EMPTY_LOCKFILE',
        message: 'pnpm-lock.yaml is empty',
        line: null,
        column: null,
      },
    ]);
  });
});

describe('checkLockfileKeys', () => {
  let tempDir: string;
  let originalExitCode: typeof process.exitCode;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'lockfile-keys-'));
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    process.exitCode = originalExitCode;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('succeeds on a valid lockfile', () => {
    const lockfile = join(tempDir, 'pnpm-lock.yaml');
    writeFileSync(lockfile, "lockfileVersion: '9.0'\nsnapshots: {}\n");

    checkLockfileKeys({ rootDir: tempDir });

    expect(process.exitCode).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(
      '✓ pnpm-lock.yaml has no duplicate mapping keys or YAML parse errors.'
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('sets exitCode 1 and prints line number and fix guidance on duplicate keys', () => {
    const lockfile = join(tempDir, 'pnpm-lock.yaml');
    writeFileSync(
      lockfile,
      [
        "lockfileVersion: '9.0'",
        'snapshots:',
        "  '@tybys/wasm-util@0.10.5':",
        '    dependencies:',
        '      tslib: 2.9.1',
        "  '@tybys/wasm-util@0.10.5':",
        '    dependencies:',
        '      tslib: 2.9.1',
        '    optional: true',
        '',
      ].join('\n')
    );

    checkLockfileKeys({ rootDir: tempDir, lockfilePath: lockfile });

    expect(process.exitCode).toBe(1);
    const stderr = errorSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(stderr).toContain('DUPLICATE_KEY');
    expect(stderr).toContain('line 6:3');
    expect(stderr).toContain('pnpm install --lockfile-only');
    expect(stderr).toContain('pnpm install --frozen-lockfile');
  });

  it('fails closed when pnpm-lock.yaml is missing', () => {
    checkLockfileKeys({ rootDir: tempDir });

    expect(process.exitCode).toBe(1);
    const stderr = errorSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(stderr).toContain('Failed to read pnpm-lock.yaml');
  });

  it('reports EMPTY_LOCKFILE with unknown location when rootDir is omitted', () => {
    const lockfile = join(tempDir, 'pnpm-lock.yaml');
    writeFileSync(lockfile, '');

    checkLockfileKeys({ lockfilePath: lockfile });

    expect(process.exitCode).toBe(1);
    const stderr = errorSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(stderr).toContain('EMPTY_LOCKFILE');
    expect(stderr).toContain('unknown location');
    expect(stderr).toContain('pnpm-lock.yaml is empty');
  });

  it('pluralizes the summary when multiple duplicate keys are found', () => {
    const lockfile = join(tempDir, 'pnpm-lock.yaml');
    writeFileSync(
      lockfile,
      [
        "lockfileVersion: '9.0'",
        'snapshots:',
        '  a@1.0.0: {}',
        '  a@1.0.0: {}',
        '  b@1.0.0: {}',
        '  b@1.0.0: {}',
        '',
      ].join('\n')
    );

    checkLockfileKeys({ rootDir: tempDir });

    expect(process.exitCode).toBe(1);
    const stderr = errorSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(stderr).toContain('Found 2 duplicate mapping key or YAML parse errors');
  });

  it('falls back to targetPath when relative path from rootDir is empty', () => {
    checkLockfileKeys({ rootDir: tempDir, lockfilePath: tempDir });

    expect(process.exitCode).toBe(1);
    const stderr = errorSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(stderr).toContain(`Failed to read ${tempDir}`);
  });
});
