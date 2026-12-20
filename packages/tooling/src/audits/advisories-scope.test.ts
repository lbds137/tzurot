/**
 * Unit tests for the pure Dependabot advisory scope-classification helpers.
 */

import { describe, it, expect } from 'vitest';
import {
  isExcludedDir,
  isExcludedManifestPath,
  collectResolvedVersions,
  collectVulnerableVersions,
  allVulnerableVersionsAdmittedByDeclarations,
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

describe('collectVulnerableVersions', () => {
  it('normalizes comma-separated ranges and includes prereleases', () => {
    expect(collectVulnerableVersions(['0.9.0', '1.5.0'], '>= 1.0.0, < 2.0.0')).toEqual(['1.5.0']);
    expect(collectVulnerableVersions(['0.9.0', '2.0.0'], '>= 1.0.0, < 2.0.0')).toEqual([]);
    expect(collectVulnerableVersions(['1.5.0-rc.1'], '>= 1.0.0, < 2.0.0')).toEqual(['1.5.0-rc.1']);
    expect(collectVulnerableVersions(['1.1.0', '0.9.0', '1.5.0'], '< 1.2.3')).toEqual([
      '1.1.0',
      '0.9.0',
    ]);
  });

  it('returns an empty list for unparseable vulnerable ranges and ignores malformed versions', () => {
    expect(collectVulnerableVersions(['1.0.0'], 'not a range')).toEqual([]);
    expect(collectVulnerableVersions(['not-a-version', '1.5.0'], '>= 1.0.0, < 2.0.0')).toEqual([
      '1.5.0',
    ]);
  });
});

describe('allVulnerableVersionsAdmittedByDeclarations', () => {
  it('returns true when every vulnerable version satisfies at least one declared range', () => {
    expect(allVulnerableVersionsAdmittedByDeclarations(['5.11.2'], ['^5.11.2'])).toBe(true);
    expect(allVulnerableVersionsAdmittedByDeclarations(['5.11.2'], ['^5.12.0', '^5.11.2'])).toBe(
      true
    );
    expect(allVulnerableVersionsAdmittedByDeclarations(['5.11.2'], ['*'])).toBe(true);
    expect(allVulnerableVersionsAdmittedByDeclarations(['0.35.3'], ['^0.35.3'])).toBe(true);
    expect(allVulnerableVersionsAdmittedByDeclarations(['1.1.0', '1.2.0'], ['^1.0.0'])).toBe(true);
    expect(
      allVulnerableVersionsAdmittedByDeclarations(['1.1.0', '2.1.0'], ['^1.0.0', '^2.0.0'])
    ).toBe(true);
  });

  it('returns false when any vulnerable version is outside every declared range', () => {
    expect(allVulnerableVersionsAdmittedByDeclarations(['5.11.2'], ['^5.12.0'])).toBe(false);
    expect(allVulnerableVersionsAdmittedByDeclarations(['5.11.2'], ['^5.12.0', '>=5.12.1'])).toBe(
      false
    );
    expect(allVulnerableVersionsAdmittedByDeclarations(['0.35.3'], ['^0.35.4'])).toBe(false);
    // Direct patched (1.5.0) + transitive vulnerable (0.9.0) under ^1.0.0: 0.9.0 is not admitted.
    expect(allVulnerableVersionsAdmittedByDeclarations(['0.9.0'], ['^1.0.0'])).toBe(false);
    // Direct stale (1.1.0) + transitive vulnerable (0.9.0) under ^1.0.0: 0.9.0 is not admitted.
    expect(allVulnerableVersionsAdmittedByDeclarations(['1.1.0', '0.9.0'], ['^1.0.0'])).toBe(false);
  });

  it('returns false for empty vulnerable versions and skips non-semver specifiers without throwing', () => {
    expect(allVulnerableVersionsAdmittedByDeclarations([], ['^1.0.0'])).toBe(false);
    expect(allVulnerableVersionsAdmittedByDeclarations(['5.11.2'], ['workspace:*'])).toBe(false);
    expect(
      allVulnerableVersionsAdmittedByDeclarations(['5.11.2'], ['workspace:*', '^5.11.2'])
    ).toBe(true);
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

  it('classifies mixed direct+transitive copies by per-resolved-version admission under a caret floor', () => {
    const directDeps = new Map([['foo', ['^1.0.0']]]);
    // Direct patched (1.5.0) + transitive vulnerable (0.9.0): 0.9.0 is outside ^1.0.0.
    expect(
      classifyScope({ package: 'foo', ecosystem: 'npm', vulnerableRange: '< 1.2.3' }, directDeps, [
        'foo@1.5.0',
        'foo@0.9.0',
      ])
    ).toBe('direct+transitive');
    // Direct stale (1.1.0) + transitive vulnerable (0.9.0): 0.9.0 still needs an override.
    expect(
      classifyScope({ package: 'foo', ecosystem: 'npm', vulnerableRange: '< 1.2.3' }, directDeps, [
        'foo@1.1.0',
        'foo@0.9.0',
      ])
    ).toBe('direct+transitive');
    // Direct patched (1.5.0) + direct stale (1.1.0): only vulnerable copy is 1.1.0, admitted by ^1.0.0.
    expect(
      classifyScope({ package: 'foo', ecosystem: 'npm', vulnerableRange: '< 1.2.3' }, directDeps, [
        'foo@1.5.0',
        'foo@1.1.0',
      ])
    ).toBe('direct-stale-lockfile');
  });
});
