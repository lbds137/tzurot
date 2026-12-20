/**
 * Unit tests for the pure Dependabot advisory scope-classification helpers.
 */

import { describe, it, expect } from 'vitest';
import {
  isExcludedDir,
  isExcludedManifestPath,
  collectResolvedVersions,
  someVersionInVulnerableRange,
  anyDeclaredRangeAdmitsVulnerable,
  classifyScope,
} from './advisories-scope.js';

describe('isExcludedDir', () => {
  it('matches excluded directory basenames and ignores workspace directories', () => {
    expect(isExcludedDir('tzurot-legacy')).toBe(true);
    expect(isExcludedDir('.claude')).toBe(true);
    expect(isExcludedDir('node_modules')).toBe(true);
    expect(isExcludedDir('services')).toBe(false);
    expect(isExcludedDir('packages')).toBe(false);
  });
});

describe('isExcludedManifestPath', () => {
  it('returns true when any directory segment is in EXCLUDED_DIRS', () => {
    expect(isExcludedManifestPath('tzurot-legacy/package.json')).toBe(true);
    expect(isExcludedManifestPath('./tzurot-legacy/sub/package.json')).toBe(true);
    expect(isExcludedManifestPath('/./tzurot-legacy/package.json')).toBe(true);
    expect(isExcludedManifestPath('tzurot-legacy\\sub\\package.json')).toBe(true);
    expect(isExcludedManifestPath('.claude/worktrees/foo/package.json')).toBe(true);
    expect(isExcludedManifestPath('nested/node_modules/pkg/package.json')).toBe(true);
  });

  it('returns false for root manifests, workspace manifests, bare filenames, and missing values', () => {
    expect(isExcludedManifestPath('pnpm-lock.yaml')).toBe(false);
    expect(isExcludedManifestPath('services/ai-worker/package.json')).toBe(false);
    expect(isExcludedManifestPath('tzurot-legacy')).toBe(false);
    expect(isExcludedManifestPath('')).toBe(false);
    expect(isExcludedManifestPath(null)).toBe(false);
    expect(isExcludedManifestPath(undefined)).toBe(false);
  });
});

describe('collectResolvedVersions', () => {
  it('extracts plain, scoped, peer-suffixed, and alias lockfile versions', () => {
    const keys = [
      'sharp@0.35.4',
      'sharp@0.35.3(@types/node@26.4.1)',
      '@huggingface/transformers@4.2.0',
      'foo@npm:bar@1.2.3',
      'foo@npm:@scope/bar@2.0.0',
      '@malformed',
    ];
    expect(collectResolvedVersions(keys, 'sharp')).toEqual(['0.35.4', '0.35.3']);
    expect(collectResolvedVersions(keys, '@huggingface/transformers')).toEqual(['4.2.0']);
    expect(collectResolvedVersions(keys, 'transformers')).toEqual([]);
    expect(collectResolvedVersions(keys, 'bar')).toEqual(['1.2.3']);
    expect(collectResolvedVersions(keys, 'foo')).toEqual([]);
    expect(collectResolvedVersions(keys, '@scope/bar')).toEqual(['2.0.0']);
  });
});

describe('someVersionInVulnerableRange', () => {
  it('normalizes comma-separated ranges and includes prereleases', () => {
    expect(someVersionInVulnerableRange(['0.9.0', '1.5.0'], '>= 1.0.0, < 2.0.0')).toBe(true);
    expect(someVersionInVulnerableRange(['0.9.0', '2.0.0'], '>= 1.0.0, < 2.0.0')).toBe(false);
    expect(someVersionInVulnerableRange(['1.5.0-rc.1'], '>= 1.0.0, < 2.0.0')).toBe(true);
  });

  it('returns false without throwing for unparseable vulnerable ranges', () => {
    expect(someVersionInVulnerableRange(['1.0.0'], 'not a range')).toBe(false);
  });
});

describe('anyDeclaredRangeAdmitsVulnerable', () => {
  it('detects when any declared range intersects the vulnerable range', () => {
    expect(anyDeclaredRangeAdmitsVulnerable(['^5.11.2'], '<= 5.11.2')).toBe(true);
    expect(anyDeclaredRangeAdmitsVulnerable(['^5.12.0', '^5.11.2'], '<= 5.11.2')).toBe(true);
    expect(anyDeclaredRangeAdmitsVulnerable(['*'], '<= 5.11.2')).toBe(true);
    expect(anyDeclaredRangeAdmitsVulnerable(['^0.35.3'], '< 0.35.4')).toBe(true);
  });

  it('returns false when every declared range excludes the vulnerable range', () => {
    expect(anyDeclaredRangeAdmitsVulnerable(['^5.12.0'], '<= 5.11.2')).toBe(false);
    expect(anyDeclaredRangeAdmitsVulnerable(['^5.12.0', '>=5.12.1'], '<= 5.11.2')).toBe(false);
    expect(anyDeclaredRangeAdmitsVulnerable(['^0.35.4'], '< 0.35.4')).toBe(false);
  });

  it('ignores non-semver specifiers and unparseable ranges without throwing', () => {
    expect(anyDeclaredRangeAdmitsVulnerable(['workspace:*'], '<= 5.11.2')).toBe(false);
    expect(anyDeclaredRangeAdmitsVulnerable(['^5.11.2'], 'not a range')).toBe(false);
    expect(anyDeclaredRangeAdmitsVulnerable(['workspace:*', '^5.11.2'], '<= 5.11.2')).toBe(true);
  });
});

describe('classifyScope', () => {
  it('prioritizes legacy-manifest ahead of ecosystem and workspace checks', () => {
    const directDeps = new Map([['shared', ['^2.0.0']]]);
    expect(
      classifyScope(
        {
          package: 'shared',
          ecosystem: 'npm',
          vulnerableRange: '< 2.0.0',
          manifestPath: 'tzurot-legacy/package.json',
        },
        directDeps,
        ['shared@1.0.0']
      )
    ).toBe('legacy-manifest');
    expect(
      classifyScope(
        {
          package: 'requests',
          ecosystem: 'pip',
          vulnerableRange: '< 2.32.0',
          manifestPath: 'tzurot-legacy/requirements.txt',
        },
        directDeps,
        []
      )
    ).toBe('legacy-manifest');
  });

  it('distinguishes direct, direct-stale-lockfile, direct+transitive, and transitive', () => {
    const directDeps = new Map([
      ['patched-only', ['^5.12.0']],
      ['admitting', ['^5.11.2']],
    ]);
    expect(
      classifyScope(
        { package: 'patched-only', ecosystem: 'npm', vulnerableRange: '<= 5.11.2' },
        directDeps,
        ['patched-only@5.12.0']
      )
    ).toBe('direct');
    expect(
      classifyScope(
        { package: 'admitting', ecosystem: 'npm', vulnerableRange: '<= 5.11.2' },
        directDeps,
        ['admitting@5.11.2']
      )
    ).toBe('direct-stale-lockfile');
    expect(
      classifyScope(
        { package: 'patched-only', ecosystem: 'npm', vulnerableRange: '<= 5.11.2' },
        directDeps,
        ['patched-only@5.12.0', 'patched-only@5.11.2']
      )
    ).toBe('direct+transitive');
    expect(
      classifyScope(
        { package: 'unlisted', ecosystem: 'npm', vulnerableRange: '<= 5.11.2' },
        directDeps,
        ['unlisted@5.11.2']
      )
    ).toBe('transitive');
  });
});
