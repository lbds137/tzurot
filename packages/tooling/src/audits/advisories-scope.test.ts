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
  isFixedOnDevelopPendingRelease,
  parsePendingReleaseFromNowMd,
  derivePendingRelease,
  classifyAdvisoryScope,
  classifyScope,
  FIXED_ON_DEVELOP_PENDING_RELEASE,
  OVERRIDE_CEILING,
} from './advisories-scope.js';
import type { OverrideEntry } from './advisories-overrides.js';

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

  it('reclassifies deduplicated-lockfile-key overlap from direct-stale-lockfile to direct+transitive once the direct declaration is bumped', () => {
    // pnpm-lock.yaml deduplicates packages by name@version, so a direct dep
    // (^1.0.0) and a pinned transitive dependent sharing foo@1.1.0 initially
    // classify direct-stale-lockfile; bumping the direct range to ^1.2.0 while
    // foo@1.1.0 remains pinned reclassifies it as direct+transitive.
    expect(
      classifyScope(
        { package: 'foo', ecosystem: 'npm', vulnerableRange: '< 1.2.0' },
        new Map([['foo', ['^1.0.0']]]),
        ['foo@1.1.0']
      )
    ).toBe('direct-stale-lockfile');
    expect(
      classifyScope(
        { package: 'foo', ecosystem: 'npm', vulnerableRange: '< 1.2.0' },
        new Map([['foo', ['^1.2.0']]]),
        ['foo@1.2.0', 'foo@1.1.0']
      )
    ).toBe('direct+transitive');
  });

  it('classifies workspace npm alerts fixed on develop as fixed-on-develop-pending-release while preserving legacy-manifest, non-npm, and still-vulnerable scopes', () => {
    const branchLockfiles = {
      mainPackageKeys: ['cross-spawn@7.0.3', 'direct-pkg@1.0.0', 'glob@10.0.0', 'shared@1.0.0'],
      developPackageKeys: ['cross-spawn@7.0.6', 'direct-pkg@2.0.0', 'glob@10.0.0', 'shared@2.0.0'],
    };
    const directDeps = new Map([
      ['direct-pkg', ['^1.0.0']],
      ['shared', ['^2.0.0']],
    ]);

    expect(
      classifyScope(
        { package: 'cross-spawn', ecosystem: 'npm', vulnerableRange: '< 7.0.5' },
        directDeps,
        ['cross-spawn@7.0.3'],
        branchLockfiles
      )
    ).toBe(FIXED_ON_DEVELOP_PENDING_RELEASE);

    expect(
      classifyScope(
        { package: 'direct-pkg', ecosystem: 'npm', vulnerableRange: '< 2.0.0' },
        directDeps,
        ['direct-pkg@1.0.0'],
        branchLockfiles
      )
    ).toBe(FIXED_ON_DEVELOP_PENDING_RELEASE);

    // Excluded manifest stays legacy-manifest even if root develop lockfile fixed the same name.
    expect(
      classifyScope(
        {
          package: 'shared',
          ecosystem: 'npm',
          vulnerableRange: '< 2.0.0',
          manifestPath: 'tzurot-legacy/package.json',
        },
        directDeps,
        ['shared@1.0.0'],
        branchLockfiles
      )
    ).toBe('legacy-manifest');

    // Non-npm stays transitive even if npm lockfile keys happen to match the package name.
    expect(
      classifyScope(
        { package: 'cross-spawn', ecosystem: 'pip', vulnerableRange: '< 7.0.5' },
        directDeps,
        [],
        branchLockfiles
      )
    ).toBe('transitive');

    // Still-vulnerable sibling on develop remains actionable.
    expect(
      classifyScope(
        { package: 'glob', ecosystem: 'npm', vulnerableRange: '< 10.5.0' },
        directDeps,
        ['glob@10.0.0'],
        branchLockfiles
      )
    ).toBe('transitive');
  });

  it('prioritizes override-ceiling ahead of direct, direct-stale-lockfile, direct+transitive, and transitive', () => {
    const overrides: OverrideEntry[] = [
      {
        key: 'protobufjs@<7.6.5',
        packageName: 'protobufjs',
        selectorRange: '<7.6.5',
        targetRange: '>=7.6.5 <8.0.0',
      },
      {
        key: 'direct-pkg',
        packageName: 'direct-pkg',
        targetRange: '^1.0.0',
      },
      {
        key: 'stale-pkg@<5.0.0',
        packageName: 'stale-pkg',
        selectorRange: '<5.0.0',
        targetRange: '>=5.0.0 <6.0.0',
      },
      {
        key: 'both-pkg@<2.0.0',
        packageName: 'both-pkg',
        selectorRange: '<2.0.0',
        targetRange: '>=2.0.0 <3.0.0',
      },
    ];
    const directDeps = new Map([
      ['direct-pkg', ['^1.0.0']],
      ['stale-pkg', ['^5.0.0']],
      ['both-pkg', ['^3.0.0']],
    ]);

    // Ahead of transitive
    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
        },
        directDeps,
        ['protobufjs@7.6.5'],
        undefined,
        overrides
      )
    ).toBe(OVERRIDE_CEILING);

    // Ahead of direct (lockfile absent -> range intersection matches)
    expect(
      classifyScope(
        {
          package: 'direct-pkg',
          ecosystem: 'npm',
          vulnerableRange: '< 2.0.0',
          firstPatched: '2.0.0',
        },
        directDeps,
        [],
        undefined,
        overrides
      )
    ).toBe(OVERRIDE_CEILING);

    // Ahead of direct-stale-lockfile
    expect(
      classifyScope(
        {
          package: 'stale-pkg',
          ecosystem: 'npm',
          vulnerableRange: '< 6.0.0',
          firstPatched: '6.0.0',
        },
        directDeps,
        ['stale-pkg@5.1.0'],
        undefined,
        overrides
      )
    ).toBe(OVERRIDE_CEILING);

    // Ahead of direct+transitive
    expect(
      classifyScope(
        {
          package: 'both-pkg',
          ecosystem: 'npm',
          vulnerableRange: '< 3.0.0',
          firstPatched: '3.0.0',
        },
        directDeps,
        ['both-pkg@2.5.0'],
        undefined,
        overrides
      )
    ).toBe(OVERRIDE_CEILING);
  });

  it('keeps legacy-manifest, non-npm, and fixed-on-develop-pending-release ahead of override-ceiling', () => {
    const overrides: OverrideEntry[] = [
      {
        key: 'protobufjs@<7.6.5',
        packageName: 'protobufjs',
        selectorRange: '<7.6.5',
        targetRange: '>=7.6.5 <8.0.0',
      },
    ];
    const branchLockfiles = {
      mainPackageKeys: ['protobufjs@7.6.5'],
      developPackageKeys: ['protobufjs@8.0.0'],
    };

    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
          manifestPath: 'tzurot-legacy/package.json',
        },
        new Map(),
        ['protobufjs@7.6.5'],
        undefined,
        overrides
      )
    ).toBe('legacy-manifest');

    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'pip',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
        },
        new Map(),
        ['protobufjs@7.6.5'],
        undefined,
        overrides
      )
    ).toBe('transitive');

    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
        },
        new Map(),
        ['protobufjs@7.6.5'],
        branchLockfiles,
        overrides
      )
    ).toBe(FIXED_ON_DEVELOP_PENDING_RELEASE);
  });

  it('stays non-ceiling when firstPatched fits inside the cap or overrides are omitted or empty', () => {
    const overrides: OverrideEntry[] = [
      {
        key: 'protobufjs@<7.6.5',
        packageName: 'protobufjs',
        selectorRange: '<7.6.5',
        targetRange: '>=7.6.5 <8.0.0',
      },
    ];
    const directDeps = new Map([['protobufjs', ['^8.0.0']]]);

    // Inside cap -> transitive (no direct dep) or direct+transitive (with direct dep)
    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 7.9.0',
          firstPatched: '7.9.0',
        },
        new Map(),
        ['protobufjs@7.6.5'],
        undefined,
        overrides
      )
    ).toBe('transitive');

    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 7.9.0',
          firstPatched: '7.9.0',
        },
        directDeps,
        ['protobufjs@7.6.5'],
        undefined,
        overrides
      )
    ).toBe('direct+transitive');

    // Omitted or empty overrides -> stays transitive
    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
        },
        new Map(),
        ['protobufjs@7.6.5']
      )
    ).toBe('transitive');

    expect(
      classifyScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
        },
        new Map(),
        ['protobufjs@7.6.5'],
        undefined,
        []
      )
    ).toBe('transitive');
  });
});

describe('classifyAdvisoryScope', () => {
  it('returns blockingOverrides for a ceiling advisory and omits the field otherwise', () => {
    const overrides: OverrideEntry[] = [
      {
        key: 'protobufjs@<7.6.5',
        packageName: 'protobufjs',
        selectorRange: '<7.6.5',
        targetRange: '>=7.6.5 <8.0.0',
      },
    ];

    expect(
      classifyAdvisoryScope(
        {
          package: 'protobufjs',
          ecosystem: 'npm',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
        },
        new Map(),
        ['protobufjs@7.6.5'],
        undefined,
        overrides
      )
    ).toEqual({
      scope: OVERRIDE_CEILING,
      blockingOverrides: [{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }],
    });

    const nonCeiling = classifyAdvisoryScope(
      {
        package: 'protobufjs',
        ecosystem: 'npm',
        vulnerableRange: '< 7.9.0',
        firstPatched: '7.9.0',
      },
      new Map(),
      ['protobufjs@7.6.5'],
      undefined,
      overrides
    );
    expect(nonCeiling).toEqual({ scope: 'transitive' });
    expect(Object.hasOwn(nonCeiling, 'blockingOverrides')).toBe(false);
  });
});

describe('isFixedOnDevelopPendingRelease', () => {
  it('returns true when vulnerable on main and patched or removed on develop', () => {
    expect(
      isFixedOnDevelopPendingRelease('cross-spawn', '< 7.0.5', {
        mainPackageKeys: ['cross-spawn@7.0.3'],
        developPackageKeys: ['cross-spawn@7.0.6'],
      })
    ).toBe(true);

    // Removed entirely on develop (still non-empty lockfile with another package).
    expect(
      isFixedOnDevelopPendingRelease('cross-spawn', '< 7.0.5', {
        mainPackageKeys: ['cross-spawn@7.0.3', 'other@1.0.0'],
        developPackageKeys: ['other@1.0.0'],
      })
    ).toBe(true);
  });

  it('returns false when still vulnerable on develop or not vulnerable on main', () => {
    expect(
      isFixedOnDevelopPendingRelease('glob', '< 10.5.0', {
        mainPackageKeys: ['glob@10.0.0'],
        developPackageKeys: ['glob@10.0.0'],
      })
    ).toBe(false);

    // Not vulnerable on main — develop did not fix it relative to main.
    expect(
      isFixedOnDevelopPendingRelease('cross-spawn', '< 7.0.5', {
        mainPackageKeys: ['cross-spawn@7.0.6'],
        developPackageKeys: ['cross-spawn@7.0.6'],
      })
    ).toBe(false);
  });

  it('fails closed on empty lockfile keys or an unparseable vulnerable range', () => {
    expect(
      isFixedOnDevelopPendingRelease('cross-spawn', '< 7.0.5', {
        mainPackageKeys: [],
        developPackageKeys: ['cross-spawn@7.0.6'],
      })
    ).toBe(false);
    expect(
      isFixedOnDevelopPendingRelease('cross-spawn', '< 7.0.5', {
        mainPackageKeys: ['cross-spawn@7.0.3'],
        developPackageKeys: [],
      })
    ).toBe(false);
    expect(
      isFixedOnDevelopPendingRelease('cross-spawn', 'not a valid range', {
        mainPackageKeys: ['cross-spawn@7.0.3'],
        developPackageKeys: ['cross-spawn@7.0.6'],
      })
    ).toBe(false);
  });
});

describe('parsePendingReleaseFromNowMd', () => {
  it('extracts the release label from a Next Release heading with or without emoji or parenthetical', () => {
    expect(
      parsePendingReleaseFromNowMd(
        '## Now\n\n### 🚢 Next Release — beta.261 (theme: stream watchdog)\n'
      )
    ).toBe('beta.261');
    expect(parsePendingReleaseFromNowMd('## Next Release - v3.0.0-beta.262\n')).toBe(
      'v3.0.0-beta.262'
    );
    expect(parsePendingReleaseFromNowMd('#### Next Release – beta.263\n')).toBe('beta.263');
  });

  it('returns undefined when no Next Release heading is present', () => {
    expect(parsePendingReleaseFromNowMd('## Now\n\n### Current Focus\n')).toBeUndefined();
    expect(parsePendingReleaseFromNowMd('')).toBeUndefined();
  });
});

describe('derivePendingRelease', () => {
  it('prefers a bumped develop package.json version over now.md and prefixes v when missing', () => {
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.0.0-beta.261' }),
        JSON.stringify({ version: '3.0.0-beta.260' }),
        '### 🚢 Next Release — beta.999\n'
      )
    ).toBe('v3.0.0-beta.261');
    expect(
      derivePendingRelease(
        JSON.stringify({ version: 'v3.0.0-beta.261' }),
        JSON.stringify({ version: 'v3.0.0-beta.260' }),
        null
      )
    ).toBe('v3.0.0-beta.261');
  });

  it('falls back to now.md when package.json versions match or fail to parse', () => {
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.0.0-beta.260' }),
        JSON.stringify({ version: '3.0.0-beta.260' }),
        '### 🚢 Next Release — beta.261 (theme: watchdog)\n'
      )
    ).toBe('beta.261');
    expect(
      derivePendingRelease(
        '{ invalid json',
        JSON.stringify({ version: '3.0.0-beta.260' }),
        '### 🚢 Next Release — beta.261\n'
      )
    ).toBe('beta.261');
  });

  it('returns undefined when neither source yields a release label', () => {
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.0.0-beta.260' }),
        JSON.stringify({ version: '3.0.0-beta.260' }),
        '## Now\n'
      )
    ).toBeUndefined();
    expect(derivePendingRelease(null, null, null)).toBeUndefined();
  });

  it('does not treat a behind develop version as pending release when main is ahead (prerelease or stable)', () => {
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.0.0-beta.260' }),
        JSON.stringify({ version: '3.0.0-beta.261' }),
        '### 🚢 Next Release — beta.262\n'
      )
    ).toBe('beta.262');
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.0.0-beta.260' }),
        JSON.stringify({ version: '3.0.0-beta.261' }),
        null
      )
    ).toBeUndefined();
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.5.1' }),
        JSON.stringify({ version: '3.5.2' }),
        null
      )
    ).toBeUndefined();
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.5.1' }),
        JSON.stringify({ version: '3.5.2' }),
        '### 🚢 Next Release — v3.5.3\n'
      )
    ).toBe('v3.5.3');
  });

  it('falls back to now.md when package.json version strings are not valid semver', () => {
    expect(
      derivePendingRelease(
        JSON.stringify({ version: 'next' }),
        JSON.stringify({ version: '3.5.2' }),
        '### 🚢 Next Release — beta.265\n'
      )
    ).toBe('beta.265');
    expect(
      derivePendingRelease(
        JSON.stringify({ version: '3.5.3' }),
        JSON.stringify({ version: 'not-semver' }),
        '### 🚢 Next Release — beta.265\n'
      )
    ).toBe('beta.265');
  });
});
