/**
 * Unit tests for workspace filesystem helpers used by `security:advisories`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:fs', () => ({
  readdirSync: vi.fn(),
  readFileSync: vi.fn(),
  statSync: vi.fn(),
}));

import { readdirSync, readFileSync, statSync } from 'node:fs';
import {
  collectDirectDependencies,
  readLockfilePackageKeys,
  readRootPnpmOverrides,
} from './advisories-workspace.js';

describe('collectDirectDependencies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('collects dependencies, devDependencies, peerDependencies, and optionalDependencies while skipping excluded dirs', () => {
    vi.mocked(readdirSync).mockImplementation(((dir: string) => {
      const normalized = String(dir);
      if (normalized === '/repo') return ['package.json', 'packages', 'node_modules', '.claude'];
      if (normalized === '/repo/packages') return ['app'];
      if (normalized === '/repo/packages/app') return ['package.json'];
      return [];
    }) as never);
    vi.mocked(statSync).mockReturnValue({ isDirectory: () => true } as never);
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path) === '/repo/package.json') {
        return JSON.stringify({
          dependencies: { express: '^5.0.0' },
          devDependencies: { vitest: '^4.0.0' },
        });
      }
      if (String(path) === '/repo/packages/app/package.json') {
        return JSON.stringify({
          dependencies: { express: '^5.1.0' },
          peerDependencies: { zod: '^4.0.0' },
          optionalDependencies: { sharp: '^0.35.5' },
        });
      }
      throw new Error(`unexpected read: ${String(path)}`);
    }) as never);

    const deps = collectDirectDependencies('/repo');
    expect(deps.get('express')).toEqual(['^5.0.0', '^5.1.0']);
    expect(deps.get('vitest')).toEqual(['^4.0.0']);
    expect(deps.get('zod')).toEqual(['^4.0.0']);
    expect(deps.get('sharp')).toEqual(['^0.35.5']);
    expect(vi.mocked(readdirSync)).not.toHaveBeenCalledWith('/repo/node_modules');
    expect(vi.mocked(readdirSync)).not.toHaveBeenCalledWith('/repo/.claude');
  });

  it('skips malformed package.json files and dangling symlinks without throwing', () => {
    vi.mocked(readdirSync).mockImplementation(((dir: string) => {
      if (String(dir) === '/repo') return ['package.json', 'broken-link', 'good'];
      if (String(dir) === '/repo/good') return ['package.json'];
      return [];
    }) as never);
    vi.mocked(statSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('broken-link')) {
        throw new Error('ENOENT');
      }
      return { isDirectory: () => true };
    }) as never);
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path) === '/repo/package.json') return '{ bad json';
      return JSON.stringify({ dependencies: { ok: '^1.0.0' } });
    }) as never);

    const deps = collectDirectDependencies('/repo');
    expect(deps.get('ok')).toEqual(['^1.0.0']);
  });
});

describe('readLockfilePackageKeys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns parsed package keys from pnpm-lock.yaml', () => {
    vi.mocked(readFileSync).mockReturnValue(
      'packages:\n  protobufjs@7.6.5:\n    resolution: {}\n  sharp@0.35.5:\n    resolution: {}\n' as never
    );

    expect(readLockfilePackageKeys('/repo')).toEqual(['protobufjs@7.6.5', 'sharp@0.35.5']);
    expect(vi.mocked(readFileSync)).toHaveBeenCalledWith('/repo/pnpm-lock.yaml', 'utf-8');
  });

  it('fails soft to an empty array when pnpm-lock.yaml cannot be read', () => {
    vi.mocked(readFileSync).mockImplementation(() => {
      throw new Error('EACCES');
    });

    expect(readLockfilePackageKeys('/repo')).toEqual([]);
  });
});

describe('readRootPnpmOverrides', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads pnpm.overrides entries from root package.json', () => {
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pnpm: {
          overrides: {
            'protobufjs@<7.6.5': '>=7.6.5 <8.0.0',
            undici: '^6.29.1',
          },
        },
      }) as never
    );

    expect(readRootPnpmOverrides('/repo')).toEqual([
      {
        key: 'protobufjs@<7.6.5',
        packageName: 'protobufjs',
        selectorRange: '<7.6.5',
        targetRange: '>=7.6.5 <8.0.0',
      },
      {
        key: 'undici',
        packageName: 'undici',
        targetRange: '^6.29.1',
      },
    ]);
    expect(vi.mocked(readFileSync)).toHaveBeenCalledWith('/repo/package.json', 'utf-8');
  });

  it('fails soft to an empty array when root package.json is missing, unreadable, or malformed', () => {
    vi.mocked(readFileSync).mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(readRootPnpmOverrides('/repo')).toEqual([]);

    vi.mocked(readFileSync).mockReturnValue('{ invalid' as never);
    expect(readRootPnpmOverrides('/repo')).toEqual([]);
  });
});
