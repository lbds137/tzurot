import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock chalk
vi.mock('chalk', () => ({
  default: {
    cyan: (s: string) => s,
    green: (s: string) => s,
    yellow: (s: string) => s,
    red: (s: string) => s,
    dim: (s: string) => s,
  },
}));

// Mock fs - need to track separately for hoisting
const mockReadFileSync = vi.fn();
const mockReaddirSync = vi.fn();
const mockWriteFileSync = vi.fn();

vi.mock('node:fs', () => ({
  readFileSync: mockReadFileSync,
  readdirSync: mockReaddirSync,
  writeFileSync: mockWriteFileSync,
}));

/**
 * Every bump now runs the CURRENT.md reset gate first (see current-md-gate.ts),
 * so a fixture tree needs a CURRENT.md whose header agrees with the root
 * package.json — otherwise the bump refuses before it discovers a single file.
 * The gate's own cases live in current-md-gate.test.ts; the block at the bottom
 * of this file covers its wiring into bumpVersion.
 */
const currentMdText = (version: string): string =>
  `# Current\n\n> **Version**: v${version} — session notes\n`;

/** `readFileSync` over a tree: package.json content per path, plus CURRENT.md. */
function mockTree(pkgFor: (path: string) => unknown, currentVersion: string): void {
  mockReadFileSync.mockImplementation((path: string) =>
    String(path).endsWith('CURRENT.md')
      ? currentMdText(currentVersion)
      : JSON.stringify(pkgFor(String(path)))
  );
}

/** The common shape: every package.json at `version`, CURRENT.md agreeing. */
function mockPackages(version: string, currentVersion = version): void {
  mockTree(() => ({ version }), currentVersion);
}

/** Distinct package.json paths that were read, gate reads and all. */
function packageJsonPathsRead(): Set<string> {
  return new Set(
    mockReadFileSync.mock.calls
      .map(call => String(call[0]))
      .filter(path => path.endsWith('package.json'))
  );
}

describe('bumpVersion', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    originalExitCode = process.exitCode;
    process.exitCode = undefined;

    // Default: empty directory, and a tree whose CURRENT.md is already reset —
    // every test below is about the bump, not about the gate in front of it.
    mockReaddirSync.mockReturnValue([]);
    mockPackages('0.0.1');
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    process.exitCode = originalExitCode;
  });

  it('should export bumpVersion function', async () => {
    const module = await import('./bump-version.js');
    expect(typeof module.bumpVersion).toBe('function');
  });

  describe('version validation', () => {
    it('should reject invalid version format', async () => {
      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('invalid-version');

      expect(consoleErrorSpy).toHaveBeenCalled();
      const output = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(output).toContain('Invalid version format');
      expect(process.exitCode).toBe(1);
    });

    it('should accept valid semver version', async () => {
      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.2.3');

      expect(process.exitCode).toBeUndefined();
    });

    it('should accept semver with prerelease', async () => {
      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('3.0.0-beta.49');

      expect(process.exitCode).toBeUndefined();
    });

    it('should reject version without dots', async () => {
      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('123');

      expect(process.exitCode).toBe(1);
    });
  });

  describe('file discovery', () => {
    it('should handle empty directory', async () => {
      mockReaddirSync.mockReturnValue([]);

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      // Message goes to console.error, not console.log
      const output = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(output).toContain('No package.json files found');
    });

    it('should skip node_modules directory', async () => {
      mockReaddirSync.mockImplementation((dir: string) => {
        if (dir === process.cwd()) {
          return [
            { name: 'node_modules', isDirectory: () => true, isFile: () => false },
            { name: 'package.json', isDirectory: () => false, isFile: () => true },
          ];
        }
        return [];
      });

      mockPackages('0.0.1');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      // Should only read the root package.json, not anything in node_modules.
      // Asserted over the PATHS rather than the call count: the reset gate reads
      // CURRENT.md and the root package.json before discovery starts, so a count
      // no longer isolates what discovery touched.
      expect(packageJsonPathsRead()).toEqual(new Set([join(process.cwd(), 'package.json')]));
    });

    it('should skip the .claude directory, which holds full agent-worktree checkouts', async () => {
      const worktreeDir = join(process.cwd(), '.claude', 'worktrees', 'agent-x');
      mockReaddirSync.mockImplementation((dir: string) => {
        if (dir === process.cwd()) {
          return [
            { name: '.claude', isDirectory: () => true, isFile: () => false },
            { name: 'package.json', isDirectory: () => false, isFile: () => true },
          ];
        }
        if (dir === join(process.cwd(), '.claude')) {
          return [{ name: 'worktrees', isDirectory: () => true, isFile: () => false }];
        }
        if (dir === join(process.cwd(), '.claude', 'worktrees')) {
          return [{ name: 'agent-x', isDirectory: () => true, isFile: () => false }];
        }
        if (dir === worktreeDir) {
          return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
        }
        return [];
      });

      mockPackages('0.0.1');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      // An agent worktree is a full checkout: without the exclusion the bump
      // rewrites every workspace manifest a second time under .claude/.
      expect(packageJsonPathsRead()).toEqual(new Set([join(process.cwd(), 'package.json')]));
      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('Updated 1 package.json file(s)');
    });

    it('should recursively find package.json files', async () => {
      mockReaddirSync.mockImplementation((dir: string) => {
        if (dir === process.cwd()) {
          return [
            { name: 'package.json', isDirectory: () => false, isFile: () => true },
            { name: 'packages', isDirectory: () => true, isFile: () => false },
          ];
        }
        if (dir.endsWith('packages')) {
          return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
        }
        return [];
      });

      mockPackages('0.0.1');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      expect(packageJsonPathsRead()).toEqual(
        new Set([
          join(process.cwd(), 'package.json'),
          join(process.cwd(), 'packages', 'package.json'),
        ])
      );
    });
  });

  describe('version updates', () => {
    beforeEach(() => {
      mockReaddirSync.mockImplementation((dir: string) => {
        if (dir === process.cwd()) {
          return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
        }
        return [];
      });
    });

    it('should update version in package.json', async () => {
      mockPackages('0.0.1');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      expect(mockWriteFileSync).toHaveBeenCalled();
      const writtenContent = mockWriteFileSync.mock.calls[0][1] as string;
      expect(writtenContent).toContain('"version": "1.0.0"');
    });

    it('should skip packages already at target version', async () => {
      mockPackages('1.0.0');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      expect(mockWriteFileSync).not.toHaveBeenCalled();
      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('already at');
    });

    it('should skip packages without version field', async () => {
      // The versionless package is a NESTED one: the root package.json is what
      // the reset gate compares CURRENT.md against, so a versionless root would
      // be testing the gate's fail-closed path instead of this skip.
      mockReaddirSync.mockImplementation((dir: string) => {
        if (dir === process.cwd()) {
          return [{ name: 'packages', isDirectory: () => true, isFile: () => false }];
        }
        if (dir.endsWith('packages')) {
          return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
        }
        return [];
      });
      mockTree(
        path =>
          path === join(process.cwd(), 'package.json')
            ? { version: '0.0.1' }
            : { name: 'no-version-pkg' },
        '0.0.1'
      );

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      expect(mockWriteFileSync).not.toHaveBeenCalled();
      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('no version field');
    });

    it('should not write in dry-run mode', async () => {
      mockPackages('0.0.1');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0', { dryRun: true });

      expect(mockWriteFileSync).not.toHaveBeenCalled();
      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('DRY RUN');
    });

    it('should show count of updated files', async () => {
      mockPackages('0.0.1');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('1.0.0');

      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('Updated');
      expect(output).toContain('package.json');
    });
  });

  describe('CURRENT.md reset gate', () => {
    beforeEach(() => {
      mockReaddirSync.mockImplementation((dir: string) => {
        if (dir === process.cwd()) {
          return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
        }
        return [];
      });
    });

    it('refuses to bump when CURRENT.md still declares the previous release', async () => {
      // The exact signature of a skipped reset: the file names the release
      // before last while package.json has already moved on.
      mockPackages('3.0.0-beta.196', '3.0.0-beta.195');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('3.0.0-beta.197');

      expect(mockWriteFileSync).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      const output = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(output).toContain('release step 9');
      expect(output).toContain('--allow-stale-current');
    });

    it('refuses when CURRENT.md has no parseable version header', async () => {
      // Fail-closed. An unparseable header cannot establish that the reset
      // happened, and reading it as a pass would silently disarm the gate.
      mockReadFileSync.mockImplementation((path: string) =>
        String(path).endsWith('CURRENT.md')
          ? '# Current\n\nsomebody reformatted the header\n'
          : JSON.stringify({ version: '3.0.0-beta.196' })
      );

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('3.0.0-beta.197');

      expect(mockWriteFileSync).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('proceeds when CURRENT.md agrees with package.json', async () => {
      mockPackages('3.0.0-beta.196');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('3.0.0-beta.197');

      expect(mockWriteFileSync).toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it('proceeds on a stale CURRENT.md when the bypass flag is passed', async () => {
      mockPackages('3.0.0-beta.196', '3.0.0-beta.195');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('3.0.0-beta.197', { allowStaleCurrent: true });

      expect(mockWriteFileSync).toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it('refuses in dry-run too, rather than previewing a bump it would refuse', async () => {
      mockPackages('3.0.0-beta.196', '3.0.0-beta.195');

      const { bumpVersion } = await import('./bump-version.js');
      await bumpVersion('3.0.0-beta.197', { dryRun: true });

      expect(process.exitCode).toBe(1);
      const output = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(output).toContain('release step 9');
    });
  });
});

describe('listVersionedPackageJsonPaths', () => {
  const rootDir = '/repo';

  beforeEach(() => {
    vi.clearAllMocks();
    mockReaddirSync.mockReturnValue([]);
  });

  it('returns sorted POSIX relative paths for root and nested versioned package.json files', async () => {
    mockReaddirSync.mockImplementation((dir: string) => {
      if (dir === rootDir) {
        return [
          { name: 'services', isDirectory: () => true, isFile: () => false },
          { name: 'packages', isDirectory: () => true, isFile: () => false },
          { name: 'package.json', isDirectory: () => false, isFile: () => true },
        ];
      }
      if (dir === join(rootDir, 'services')) {
        return [{ name: 'api-gateway', isDirectory: () => true, isFile: () => false }];
      }
      if (dir === join(rootDir, 'services', 'api-gateway')) {
        return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
      }
      if (dir === join(rootDir, 'packages')) {
        return [{ name: 'tooling', isDirectory: () => true, isFile: () => false }];
      }
      if (dir === join(rootDir, 'packages', 'tooling')) {
        return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
      }
      return [];
    });

    mockReadFileSync.mockReturnValue(JSON.stringify({ name: 'pkg', version: '1.0.0' }));

    const { listVersionedPackageJsonPaths } = await import('./bump-version.js');
    expect(listVersionedPackageJsonPaths(rootDir)).toEqual([
      'package.json',
      'packages/tooling/package.json',
      'services/api-gateway/package.json',
    ]);
  });

  it('skips package.json files with missing, empty, or non-string version fields', async () => {
    mockReaddirSync.mockImplementation((dir: string) => {
      if (dir === rootDir) {
        return [
          { name: 'package.json', isDirectory: () => false, isFile: () => true },
          { name: 'missing', isDirectory: () => true, isFile: () => false },
          { name: 'empty', isDirectory: () => true, isFile: () => false },
          { name: 'numeric', isDirectory: () => true, isFile: () => false },
          { name: 'null-root', isDirectory: () => true, isFile: () => false },
        ];
      }
      if (
        dir === join(rootDir, 'missing') ||
        dir === join(rootDir, 'empty') ||
        dir === join(rootDir, 'numeric') ||
        dir === join(rootDir, 'null-root')
      ) {
        return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
      }
      return [];
    });

    mockReadFileSync.mockImplementation((filePath: string) => {
      if (filePath === join(rootDir, 'package.json')) {
        return JSON.stringify({ version: '1.2.3' });
      }
      if (filePath === join(rootDir, 'missing', 'package.json')) {
        return JSON.stringify({ name: 'no-version' });
      }
      if (filePath === join(rootDir, 'empty', 'package.json')) {
        return JSON.stringify({ name: 'empty-version', version: '' });
      }
      if (filePath === join(rootDir, 'numeric', 'package.json')) {
        return JSON.stringify({ name: 'numeric-version', version: 123 });
      }
      if (filePath === join(rootDir, 'null-root', 'package.json')) {
        return 'null';
      }
      return '{}';
    });

    const { listVersionedPackageJsonPaths } = await import('./bump-version.js');
    expect(listVersionedPackageJsonPaths(rootDir)).toEqual(['package.json']);
  });

  it('excludes node_modules and .claude directories', async () => {
    mockReaddirSync.mockImplementation((dir: string) => {
      if (dir === rootDir) {
        return [
          { name: 'package.json', isDirectory: () => false, isFile: () => true },
          { name: 'node_modules', isDirectory: () => true, isFile: () => false },
          { name: '.claude', isDirectory: () => true, isFile: () => false },
        ];
      }
      if (dir === join(rootDir, 'node_modules') || dir === join(rootDir, '.claude')) {
        return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
      }
      return [];
    });

    mockReadFileSync.mockReturnValue(JSON.stringify({ version: '1.0.0' }));

    const { listVersionedPackageJsonPaths } = await import('./bump-version.js');
    expect(listVersionedPackageJsonPaths(rootDir)).toEqual(['package.json']);
  });

  it('skips unreadable or malformed JSON files without throwing', async () => {
    mockReaddirSync.mockImplementation((dir: string) => {
      if (dir === rootDir) {
        return [
          { name: 'package.json', isDirectory: () => false, isFile: () => true },
          { name: 'broken-json', isDirectory: () => true, isFile: () => false },
          { name: 'unreadable', isDirectory: () => true, isFile: () => false },
        ];
      }
      if (dir === join(rootDir, 'broken-json') || dir === join(rootDir, 'unreadable')) {
        return [{ name: 'package.json', isDirectory: () => false, isFile: () => true }];
      }
      return [];
    });

    mockReadFileSync.mockImplementation((filePath: string) => {
      if (filePath === join(rootDir, 'package.json')) {
        return JSON.stringify({ version: '1.0.0' });
      }
      if (filePath === join(rootDir, 'broken-json', 'package.json')) {
        return '{not valid json';
      }
      throw new Error('EACCES: permission denied');
    });

    const { listVersionedPackageJsonPaths } = await import('./bump-version.js');
    expect(listVersionedPackageJsonPaths(rootDir)).toEqual(['package.json']);
  });
});
