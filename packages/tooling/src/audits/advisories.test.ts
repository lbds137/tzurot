/**
 * Tests for the open-advisory enumeration used by `security:advisories` and the
 * health report. `gh` (execFileSync) and the workspace package.json walk (fs)
 * are mocked so the mapping, direct/transitive classification, severity sort,
 * and degradation are all exercised without a live GitHub token.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

vi.mock('node:fs', () => ({
  readdirSync: vi.fn(),
  readFileSync: vi.fn(),
  statSync: vi.fn(),
}));

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import {
  collectOpenAdvisories,
  recommendedAction,
  hasActionableStrictAdvisory,
  formatAdvisoriesReport,
  runAdvisoriesCommand,
  type Advisory,
} from './advisories.js';

/** Build an Advisory with sensible defaults for the pure-function tests. */
function advisory(overrides: Partial<Advisory> = {}): Advisory {
  return {
    package: 'example',
    ecosystem: 'npm',
    severity: 'medium',
    vulnerableRange: '>= 1.0.0, < 2.0.0',
    firstPatched: '2.0.0',
    ghsaId: 'GHSA-xxxx-xxxx-xxxx',
    scope: 'transitive',
    ...overrides,
  };
}

/** One alert as the `gh api --jq` projection emits it (before enrichment). Defaults to npm. */
function rawAlertLine(fields: {
  package: string;
  ecosystem?: string;
  manifestPath?: string | null;
  severity: string;
  vulnerableRange: string;
  firstPatched: string | null;
  ghsaId: string;
}): string {
  return JSON.stringify({ ecosystem: 'npm', ...fields });
}

describe('recommendedAction', () => {
  it('flags a transitive fix-available advisory as needing a manual override', () => {
    const action = recommendedAction(advisory({ scope: 'transitive', firstPatched: '7.6.5' }));
    expect(action).toContain('Manual override');
    expect(action).toContain('>=7.6.5');
    expect(action).toContain("Dependabot can't PR");
  });

  it('defers a direct fix-available advisory to Dependabot', () => {
    const action = recommendedAction(advisory({ scope: 'direct', firstPatched: '2.0.0' }));
    expect(action).toContain('Dependabot PR expected');
    expect(action).toContain('>=2.0.0');
  });

  it('flags a direct+transitive advisory with a manual-override action naming outside-declaration resolution', () => {
    const action = recommendedAction(
      advisory({ scope: 'direct+transitive', firstPatched: '0.35.4' })
    );
    expect(action).toContain('Manual override needed (>=0.35.4)');
    expect(action).toContain('a vulnerable copy resolves outside workspace declarations');
    expect(action).toContain('bump any direct declaration that still admits a vulnerable version');
  });

  it('flags a direct-stale-lockfile advisory as a normal bump without an override', () => {
    const action = recommendedAction(
      advisory({ scope: 'direct-stale-lockfile', firstPatched: '5.12.0' })
    );
    expect(action).toContain('Normal bump to >=5.12.0');
    expect(action).toContain('then re-run security:advisories to confirm');
    expect(action).toContain('override not needed');
    expect(action).not.toContain('Manual override');
  });

  it('reports pending-release wording for fixed-on-develop-pending-release with or without pendingRelease and even when firstPatched is null', () => {
    const named = recommendedAction(
      advisory({
        scope: 'fixed-on-develop-pending-release',
        pendingRelease: 'beta.261',
        firstPatched: '7.0.5',
      })
    );
    expect(named).toBe(
      'Fixed on develop — pending release (beta.261); alert closes once merged to main'
    );

    const unnamed = recommendedAction(
      advisory({
        scope: 'fixed-on-develop-pending-release',
        firstPatched: '7.0.5',
      })
    );
    expect(unnamed).toBe(
      'Fixed on develop — pending next release; alert closes once merged to main'
    );

    const unfixedRemoved = recommendedAction(
      advisory({
        scope: 'fixed-on-develop-pending-release',
        pendingRelease: 'v3.0.0-beta.261',
        firstPatched: null,
      })
    );
    expect(unfixedRemoved).toBe(
      'Fixed on develop — pending release (v3.0.0-beta.261); alert closes once merged to main'
    );
  });

  it('points an npm legacy-manifest advisory at its manifest without pnpm.overrides', () => {
    const action = recommendedAction(
      advisory({
        scope: 'legacy-manifest',
        manifestPath: 'tzurot-legacy/package.json',
        firstPatched: '4.17.23',
      })
    );
    expect(action).toContain('tzurot-legacy/package.json');
    expect(action).toContain('>=4.17.23');
    expect(action).toContain('pnpm.overrides cannot reach it');
    expect(action).not.toContain('Manual override');
  });

  it('points a non-npm legacy-manifest advisory at its manifest and omits pnpm.overrides', () => {
    const action = recommendedAction(
      advisory({
        ecosystem: 'pip',
        scope: 'legacy-manifest',
        manifestPath: 'tzurot-legacy/requirements.txt',
        firstPatched: '2.32.0',
      })
    );
    expect(action).toContain('tzurot-legacy/requirements.txt');
    expect(action).toContain('>=2.32.0');
    expect(action).toContain('excluded from workspace');
    expect(action).not.toContain('pnpm.overrides');
    expect(action).not.toContain('Manual override');
  });

  it('falls back to a generic manifest label when legacy-manifest omits manifestPath', () => {
    const action = recommendedAction(advisory({ scope: 'legacy-manifest', firstPatched: '1.2.3' }));
    expect(action).toContain('the excluded manifest');
    expect(action).toContain('>=1.2.3');
  });

  it('marks a no-fix advisory as upstream-tracked regardless of scope', () => {
    expect(recommendedAction(advisory({ firstPatched: null, scope: 'direct' }))).toContain(
      'No fix published yet'
    );
    expect(recommendedAction(advisory({ firstPatched: null, scope: 'transitive' }))).toContain(
      'No fix published yet'
    );
    expect(
      recommendedAction(
        advisory({
          firstPatched: null,
          scope: 'legacy-manifest',
          manifestPath: 'tzurot-legacy/package.json',
        })
      )
    ).toContain('No fix published yet');
  });

  it('gives a non-npm advisory a generic action, NOT the npm pnpm.overrides text', () => {
    const action = recommendedAction(
      advisory({ ecosystem: 'pip', scope: 'transitive', firstPatched: '1.2.3' })
    );
    expect(action).toContain('pip manifest');
    expect(action).not.toContain('pnpm.overrides');
    expect(action).not.toContain("Dependabot can't PR");
  });

  it('instructs raising the override ceiling for override-ceiling advisories with or without blockingOverrides', () => {
    const withEntries = recommendedAction(
      advisory({
        package: 'protobufjs',
        scope: 'override-ceiling',
        firstPatched: '8.0.0',
        blockingOverrides: [{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }],
      })
    );
    expect(withEntries).toBe(
      'Raise override ceiling to allow >=8.0.0 (blocked by protobufjs@<7.6.5: ">=7.6.5 <8.0.0"; review breaking changes before raising the cap)'
    );

    const fallback = recommendedAction(
      advisory({
        package: 'protobufjs',
        scope: 'override-ceiling',
        firstPatched: '8.0.0',
      })
    );
    expect(fallback).toBe(
      'Raise override ceiling to allow >=8.0.0 (blocked by root pnpm.overrides; review breaking changes before raising the cap)'
    );

    const emptyEntries = recommendedAction(
      advisory({
        package: 'protobufjs',
        scope: 'override-ceiling',
        firstPatched: '8.0.0',
        blockingOverrides: [],
      })
    );
    expect(emptyEntries).toBe(
      'Raise override ceiling to allow >=8.0.0 (blocked by root pnpm.overrides; review breaking changes before raising the cap)'
    );
  });
});

describe('hasActionableStrictAdvisory', () => {
  it('is true only for high/critical advisories that have a published fix', () => {
    expect(
      hasActionableStrictAdvisory([advisory({ severity: 'high', firstPatched: '2.0.0' })])
    ).toBe(true);
    expect(
      hasActionableStrictAdvisory([advisory({ severity: 'critical', firstPatched: '1.2.3' })])
    ).toBe(true);
  });

  it('is false for a high/critical advisory with NO fix (unactionable — never fail the gate)', () => {
    expect(
      hasActionableStrictAdvisory([advisory({ severity: 'critical', firstPatched: null })])
    ).toBe(false);
  });

  it('is false for a low/medium advisory even with a fix', () => {
    expect(
      hasActionableStrictAdvisory([advisory({ severity: 'low', firstPatched: '2.0.0' })])
    ).toBe(false);
    expect(
      hasActionableStrictAdvisory([advisory({ severity: 'medium', firstPatched: '2.0.0' })])
    ).toBe(false);
  });

  it('is false for an empty advisory list', () => {
    expect(hasActionableStrictAdvisory([])).toBe(false);
  });

  it('is false when the only high/critical advisories are fixed-on-develop-pending-release, and true when mixed with an actionable high advisory', () => {
    expect(
      hasActionableStrictAdvisory([
        advisory({
          severity: 'critical',
          scope: 'fixed-on-develop-pending-release',
          firstPatched: '7.0.5',
        }),
        advisory({
          severity: 'high',
          scope: 'fixed-on-develop-pending-release',
          firstPatched: '2.0.0',
        }),
      ])
    ).toBe(false);

    expect(
      hasActionableStrictAdvisory([
        advisory({
          severity: 'critical',
          scope: 'fixed-on-develop-pending-release',
          firstPatched: '7.0.5',
        }),
        advisory({
          severity: 'high',
          scope: 'transitive',
          firstPatched: '2.0.0',
        }),
      ])
    ).toBe(true);
  });

  it('is true for high or critical override-ceiling advisories with a published fix', () => {
    expect(
      hasActionableStrictAdvisory([
        advisory({
          severity: 'high',
          scope: 'override-ceiling',
          firstPatched: '8.0.0',
          blockingOverrides: [{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }],
        }),
      ])
    ).toBe(true);
    expect(
      hasActionableStrictAdvisory([
        advisory({
          severity: 'critical',
          scope: 'override-ceiling',
          firstPatched: '8.0.0',
        }),
      ])
    ).toBe(true);
  });
});

describe('formatAdvisoriesReport', () => {
  it('reports degradation with the reason', () => {
    expect(formatAdvisoriesReport({ available: false, reason: 'gh not authenticated' })).toContain(
      'unavailable (gh not authenticated)'
    );
  });

  it('reports the clean state when there are no advisories', () => {
    expect(formatAdvisoriesReport({ available: true, advisories: [] })).toContain(
      'No open Dependabot advisories'
    );
  });

  it('lists each advisory with package, scope, range, and action + a transitive footer', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'protobufjs',
          severity: 'medium',
          scope: 'transitive',
          firstPatched: '7.6.5',
        }),
      ],
    });
    expect(report).toContain('protobufjs');
    expect(report).toContain('transitive');
    expect(report).toContain('>= 1.0.0, < 2.0.0');
    expect(report).toContain('Manual override');
    // The footer summarizes the transitive-needs-override action.
    expect(report).toContain('pnpm.overrides bump');
    expect(report).toContain(
      "Dependabot can't PR a transitive-only advisory, or one where a vulnerable copy resolves outside workspace declarations)."
    );
  });

  it('omits the transitive footer when every advisory is direct', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [advisory({ package: 'express', scope: 'direct' })],
    });
    expect(report).not.toContain('need a manual');
    expect(report).not.toContain('needs a manual');
  });

  it('labels a non-npm advisory by ecosystem and excludes it from the npm footer', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        // A pip advisory that is NOT direct-npm: must not be counted as an npm
        // transitive needing a pnpm.overrides bump.
        advisory({
          package: 'requests',
          ecosystem: 'pip',
          scope: 'transitive',
          firstPatched: '2.32.0',
        }),
      ],
    });
    expect(report).toContain('(pip)');
    expect(report).not.toContain('pnpm.overrides');
    expect(report).not.toContain('needs a manual');
  });

  it('renders the direct+transitive scope verbatim in the report line', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'sharp',
          scope: 'direct+transitive',
          firstPatched: '0.35.4',
        }),
      ],
    });
    expect(report).toContain('(direct+transitive)');
  });

  it('counts a direct+transitive advisory in the manual-override footer', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'sharp',
          scope: 'direct+transitive',
          firstPatched: '0.35.4',
        }),
      ],
    });
    expect(report).toContain('pnpm.overrides bump');
    expect(report).toContain('1 npm advisory needs');
  });

  it('renders direct-stale-lockfile verbatim and omits the manual-override footer', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'fast-xml-parser',
          scope: 'direct-stale-lockfile',
          firstPatched: '5.12.0',
        }),
      ],
    });
    expect(report).toContain('(direct-stale-lockfile)');
    expect(report).toContain('Normal bump to >=5.12.0');
    expect(report).not.toContain('pnpm.overrides bump');
    expect(report).not.toContain('needs a manual');
  });

  it('renders legacy-manifest verbatim and omits the manual-override footer for npm and non-npm', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'lodash',
          scope: 'legacy-manifest',
          manifestPath: 'tzurot-legacy/package.json',
          firstPatched: '4.17.23',
        }),
        advisory({
          package: 'requests',
          ecosystem: 'pip',
          scope: 'legacy-manifest',
          manifestPath: 'tzurot-legacy/requirements.txt',
          firstPatched: '2.32.0',
        }),
      ],
    });
    expect(report).toContain('lodash');
    expect(report).toContain('requests');
    expect(report).toContain('(legacy-manifest)');
    expect(report).not.toContain('(pip)');
    expect(report).not.toContain('pnpm.overrides bump');
    expect(report).not.toContain('needs a manual');
  });

  it('renders a pending-only report with info header, PENDING badge, main severity, and no override footer', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'cross-spawn',
          severity: 'critical',
          vulnerableRange: '< 7.0.5',
          firstPatched: '7.0.5',
          ghsaId: 'GHSA-cross',
          scope: 'fixed-on-develop-pending-release',
          pendingRelease: 'beta.261',
        }),
      ],
    });
    expect(report).toContain(
      'ℹ️  0 actionable open Dependabot advisories (1 fixed on develop, pending release):'
    );
    expect(report).toContain('PENDING');
    expect(report).toContain('(fixed-on-develop-pending-release)');
    expect(report).toContain('(open on main as CRITICAL)');
    expect(report).toContain('pending release (beta.261)');
    expect(report).not.toContain('pnpm.overrides bump');
    expect(report).not.toContain('needs a manual');
  });

  it('renders mixed actionable and pending advisories with combined header and override footer for actionable entries only', () => {
    const report = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'glob',
          severity: 'high',
          vulnerableRange: '< 10.5.0',
          firstPatched: '10.5.0',
          ghsaId: 'GHSA-glob',
          scope: 'transitive',
        }),
        advisory({
          package: 'cross-spawn',
          severity: 'critical',
          vulnerableRange: '< 7.0.5',
          firstPatched: '7.0.5',
          ghsaId: 'GHSA-cross',
          scope: 'fixed-on-develop-pending-release',
          pendingRelease: 'beta.261',
        }),
      ],
    });
    expect(report).toContain(
      '⚠️  1 open Dependabot advisory (+ 1 fixed on develop, pending release):'
    );
    expect(report.indexOf('glob')).toBeLessThan(report.indexOf('cross-spawn'));
    expect(report).toContain('1 npm advisory needs a manual pnpm.overrides bump');
    expect(report).toContain('PENDING');
    expect(report).toContain('(open on main as CRITICAL)');
  });

  it('renders override-ceiling verbatim with singular/plural ceiling footer separate from needsOverride', () => {
    const single = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'protobufjs',
          severity: 'high',
          scope: 'override-ceiling',
          firstPatched: '8.0.0',
          blockingOverrides: [{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }],
        }),
      ],
    });
    expect(single).toContain('(override-ceiling)');
    expect(single).toContain('Raise override ceiling to allow >=8.0.0');
    expect(single).toContain('1 npm advisory crosses a pnpm.overrides ceiling');
    expect(single).not.toContain('pnpm.overrides bump');

    const mixed = formatAdvisoriesReport({
      available: true,
      advisories: [
        advisory({
          package: 'protobufjs',
          severity: 'high',
          scope: 'override-ceiling',
          firstPatched: '8.0.0',
          blockingOverrides: [{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }],
        }),
        advisory({
          package: 'undici',
          severity: 'high',
          scope: 'override-ceiling',
          firstPatched: '7.0.0',
          blockingOverrides: [{ key: 'undici', range: '^6.29.1' }],
        }),
        advisory({
          package: 'glob',
          severity: 'medium',
          scope: 'transitive',
          firstPatched: '10.5.0',
        }),
      ],
    });
    expect(mixed).toContain('1 npm advisory needs a manual pnpm.overrides bump');
    expect(mixed).toContain('2 npm advisories cross a pnpm.overrides ceiling');
  });
});

describe('collectOpenAdvisories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A minimal workspace: one package.json declaring body-parser as a direct dep.
    vi.mocked(readdirSync).mockReturnValue(['package.json'] as never);
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ dependencies: { 'body-parser': '^2.3.0' } }) as never
    );
  });

  it('classifies direct vs transitive from the workspace dependency set', () => {
    vi.mocked(execFileSync).mockReturnValue(
      [
        rawAlertLine({
          package: 'body-parser',
          severity: 'low',
          vulnerableRange: '>= 2.0.0, < 2.3.0',
          firstPatched: '2.3.0',
          ghsaId: 'GHSA-body',
        }),
        rawAlertLine({
          package: 'protobufjs',
          severity: 'medium',
          vulnerableRange: '>= 7.5.0, <= 7.6.4',
          firstPatched: '7.6.5',
          ghsaId: 'GHSA-proto',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;

    // Sorted medium(protobufjs) before low(body-parser).
    expect(surface.advisories.map(a => a.package)).toEqual(['protobufjs', 'body-parser']);
    const byName = Object.fromEntries(surface.advisories.map(a => [a.package, a]));
    // The lockfile read (also routed through the shared readFileSync mock)
    // returns the package.json JSON, which yaml-parses to an object with no
    // `packages` key — so no resolved versions are found, and a declared
    // package with no lockfile match classifies purely 'direct'.
    expect(byName['body-parser'].scope).toBe('direct'); // declared in package.json
    expect(byName['protobufjs'].scope).toBe('transitive'); // transitive-only
  });

  it('classifies a declared package as direct when the lockfile resolves only patched versions', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  sharp@0.35.4:\n    resolution: {integrity: sha1}\n';
      }
      return JSON.stringify({ dependencies: { sharp: '^0.35.4' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'sharp',
        severity: 'high',
        vulnerableRange: '< 0.35.4',
        firstPatched: '0.35.4',
        ghsaId: 'GHSA-sharp',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('direct');
  });

  it('classifies declared + still-vulnerable-in-lockfile as direct+transitive', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  sharp@0.35.4:\n    resolution: {integrity: sha1}\n  sharp@0.35.3:\n    resolution: {integrity: sha2}\n';
      }
      return JSON.stringify({ dependencies: { sharp: '^0.35.4' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'sharp',
        severity: 'high',
        vulnerableRange: '< 0.35.4',
        firstPatched: '0.35.4',
        ghsaId: 'GHSA-sharp',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('classifies direct+transitive when a resolved version falls inside a comma-separated vulnerable range', () => {
    // 1.5.0 is inside both comma-separated bounds; 0.9.0 is below the lower
    // bound — proves the normalized range AND-composes rather than only
    // checking the first clause.
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  widget@0.9.0:\n    resolution: {integrity: sha1}\n  widget@1.5.0:\n    resolution: {integrity: sha2}\n';
      }
      return JSON.stringify({ dependencies: { widget: '^2.0.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'widget',
        severity: 'high',
        vulnerableRange: '>= 1.0.0, < 2.0.0',
        firstPatched: '2.0.0',
        ghsaId: 'GHSA-widget',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('classifies direct when no resolved version falls inside a comma-separated vulnerable range', () => {
    // Same resolved versions (0.9.0, 1.5.0), but the vulnerable range's lower
    // bound (2.0.0) is above both — neither resolves inside it.
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  widget@0.9.0:\n    resolution: {integrity: sha1}\n  widget@1.5.0:\n    resolution: {integrity: sha2}\n';
      }
      return JSON.stringify({ dependencies: { widget: '^1.5.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'widget',
        severity: 'high',
        vulnerableRange: '>= 2.0.0, < 3.0.0',
        firstPatched: '3.0.0',
        ghsaId: 'GHSA-widget-2',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('direct');
  });

  it('falls back to direct scope when the vulnerable range does not parse, without throwing', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  sharp@0.35.3:\n    resolution: {integrity: sha1}\n';
      }
      return JSON.stringify({ dependencies: { sharp: '^0.35.4' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'sharp',
        severity: 'high',
        vulnerableRange: 'not a real range',
        firstPatched: '0.35.4',
        ghsaId: 'GHSA-sharp',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories[0].scope).toBe('direct');
  });

  it('queries the Dependabot alerts API with pagination + open-state filter + manifestPath', () => {
    vi.mocked(execFileSync).mockReturnValue('' as never);
    collectOpenAdvisories('/repo');
    const [cmd, args] = vi.mocked(execFileSync).mock.calls[0];
    expect(cmd).toBe('gh');
    expect(args).toContain('--paginate');
    expect((args as string[]).join(' ')).toContain('dependabot/alerts');
    expect((args as string[]).join(' ')).toContain('state=="open"');
    expect((args as string[]).join(' ')).toContain('manifestPath: .dependency.manifest_path');
  });

  it('returns an empty list (available) when no alerts are open', () => {
    vi.mocked(execFileSync).mockReturnValue('\n  \n' as never);
    const surface = collectOpenAdvisories('/repo');
    expect(surface).toEqual({ available: true, advisories: [] });
  });

  it('skips a non-JSON line but keeps the valid advisories around it', () => {
    // A stray gh warning or a truncated page must drop only that line — the
    // whole report must NOT degrade to unavailable (its documented contract).
    vi.mocked(execFileSync).mockReturnValue(
      [
        rawAlertLine({
          package: 'protobufjs',
          severity: 'medium',
          vulnerableRange: '>= 7.5.0, <= 7.6.4',
          firstPatched: '7.6.5',
          ghsaId: 'GHSA-proto',
        }),
        'gh: a warning leaked onto stdout', // not valid JSON
        rawAlertLine({
          package: 'body-parser',
          severity: 'low',
          vulnerableRange: '>= 2.0.0, < 2.3.0',
          firstPatched: '2.3.0',
          ghsaId: 'GHSA-body',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories.map(a => a.package).sort()).toEqual(['body-parser', 'protobufjs']);
  });

  it('counts peer and optional dependencies as direct, not just deps/devDeps', () => {
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        peerDependencies: { 'peer-pkg': '^1' },
        optionalDependencies: { 'optional-pkg': '^1' },
      }) as never
    );
    vi.mocked(execFileSync).mockReturnValue(
      [
        rawAlertLine({
          package: 'peer-pkg',
          severity: 'high',
          vulnerableRange: '< 1.0.0',
          firstPatched: '1.0.0',
          ghsaId: 'GHSA-peer',
        }),
        rawAlertLine({
          package: 'optional-pkg',
          severity: 'low',
          vulnerableRange: '< 1.0.0',
          firstPatched: '1.0.0',
          ghsaId: 'GHSA-opt',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const byName = Object.fromEntries(surface.advisories.map(a => [a.package, a]));
    expect(byName['peer-pkg'].scope).toBe('direct');
    expect(byName['optional-pkg'].scope).toBe('direct');
  });

  it('degrades to unavailable-with-reason when gh throws', () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      const err = new Error('HTTP 403') as Error & { stderr: string };
      err.stderr = 'gh: You must have admin access to view security alerts';
      throw err;
    });
    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(false);
    if (surface.available) return;
    expect(surface.reason).toContain('admin access');
  });

  it('never classifies a non-npm advisory as direct, even if the name matches an npm dep', () => {
    // `requests` is in the npm dep set here, but the advisory is a pip one — the
    // npm dep set says nothing about pip, so it must stay non-direct + pip-scoped.
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ dependencies: { requests: '^2' } }) as never
    );
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'requests',
        ecosystem: 'pip',
        severity: 'high',
        vulnerableRange: '< 2.32.0',
        firstPatched: '2.32.0',
        ghsaId: 'GHSA-pip',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].ecosystem).toBe('pip');
    expect(surface.advisories[0].scope).toBe('transitive');
  });

  it('skips an unstattable entry (dangling symlink) without degrading the report', () => {
    vi.mocked(readdirSync).mockReturnValue(['package.json', 'broken-symlink'] as never);
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ dependencies: { somepkg: '^1' } }) as never
    );
    vi.mocked(statSync).mockImplementation(() => {
      throw new Error('ENOENT: no such file or directory');
    });
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'somepkg',
        severity: 'high',
        vulnerableRange: '< 1.0.0',
        firstPatched: '1.0.0',
        ghsaId: 'GHSA-x',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    // A broken symlink must NOT mask the whole advisory list behind "unavailable".
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories[0].scope).toBe('direct'); // package.json was still read
  });

  it('skips the .claude directory, so an agent worktree manifest adds no direct deps', () => {
    // An agent worktree is a full checkout; its manifests are copies, and
    // letting them into the direct set misclassifies transitive advisories.
    vi.mocked(readdirSync).mockImplementation(((dir: string) =>
      String(dir).includes('.claude') ? ['package.json'] : ['package.json', '.claude']) as never);
    vi.mocked(statSync).mockReturnValue({ isDirectory: () => true } as never);
    vi.mocked(readFileSync).mockImplementation(((path: string) =>
      String(path).includes('.claude')
        ? JSON.stringify({ dependencies: { 'worktree-only-pkg': '^1' } })
        : JSON.stringify({ dependencies: { 'root-pkg': '^1' } })) as never);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'worktree-only-pkg',
        severity: 'high',
        vulnerableRange: '< 1.0.0',
        firstPatched: '1.0.0',
        ghsaId: 'GHSA-wt',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories[0].scope).toBe('transitive');
  });

  it('skips a malformed package.json without discarding the fetched advisory list', () => {
    // A mid-merge-conflict / WIP package.json must not throw away real advisories
    // that were already fetched — the bad file just contributes no dep names.
    vi.mocked(readFileSync).mockReturnValue('{ <<<<<<< HEAD not valid json' as never);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'somepkg',
        severity: 'high',
        vulnerableRange: '< 1.0.0',
        firstPatched: '1.0.0',
        ghsaId: 'GHSA-x',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories.map(a => a.package)).toEqual(['somepkg']);
    expect(surface.advisories[0].scope).toBe('transitive'); // no dep names from the bad file
  });

  it('classifies direct, without throwing, when the package is declared but the lockfile read throws', () => {
    // package.json parses fine and declares the package, so directDeps.has()
    // is true; the lockfile read itself throws (unreadable, not just malformed
    // content) and must be swallowed rather than propagate out of
    // collectOpenAdvisories, leaving no resolved versions to check.
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        throw new Error('EACCES');
      }
      return JSON.stringify({ dependencies: { somepkg: '^1.0.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'somepkg',
        severity: 'high',
        vulnerableRange: '< 1.0.0',
        firstPatched: '1.0.0',
        ghsaId: 'GHSA-x',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories[0].scope).toBe('direct');
  });

  it('classifies a scoped package name from a scoped lockfile key (its own leading @ is not the separator)', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return "packages:\n  '@huggingface/transformers@4.2.0':\n    resolution: {integrity: sha1}\n";
      }
      return JSON.stringify({ dependencies: { '@huggingface/transformers': '^4.3.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: '@huggingface/transformers',
        severity: 'high',
        vulnerableRange: '< 4.3.0',
        firstPatched: '4.3.0',
        ghsaId: 'GHSA-scoped',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    // direct+transitive proves both the scoped name matched AND its resolved
    // version (4.2.0) parsed correctly against the vulnerable range.
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('does not match a scoped lockfile key against an unrelated declared package name', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return "packages:\n  '@huggingface/transformers@4.2.0':\n    resolution: {integrity: sha1}\n";
      }
      return JSON.stringify({ dependencies: { transformers: '^4.2.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'transformers',
        severity: 'high',
        vulnerableRange: '< 4.3.0',
        firstPatched: '4.3.0',
        ghsaId: 'GHSA-unrelated',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    // The scoped key `@huggingface/transformers@4.2.0` must not resolve any
    // version for the unscoped `transformers` package — declared but no
    // matching lockfile version found still-vulnerable classifies 'direct'.
    expect(surface.advisories[0].scope).toBe('direct');
  });

  it('still yields the bare version from a peer-suffixed lockfile key (defensive-shape regression guard)', () => {
    // The current lockfile carries no peer-suffixed keys under `packages:`
    // (that shape lives only under `snapshots:`, which collectResolvedVersions
    // never reads) — this pins the strip against a future pnpm lockfile that
    // does carry one there.
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  sharp@0.35.3(@types/node@26.4.1):\n    resolution: {integrity: sha1}\n';
      }
      return JSON.stringify({ dependencies: { sharp: '^0.35.4' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'sharp',
        severity: 'high',
        vulnerableRange: '< 0.35.4',
        firstPatched: '0.35.4',
        ghsaId: 'GHSA-sharp-peer',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    // direct+transitive can only hold if the peer suffix was stripped AND the
    // bare version (0.35.3) parsed out of the remainder to match the range.
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('attributes an npm-alias lockfile key version to the real package name', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return "packages:\n  'foo@npm:bar@1.2.3':\n    resolution: {integrity: sha1}\n";
      }
      return JSON.stringify({ dependencies: { bar: '^2.0.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'bar',
        severity: 'high',
        vulnerableRange: '< 2.0.0',
        firstPatched: '2.0.0',
        ghsaId: 'GHSA-alias-real',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    // direct+transitive can only hold if the alias key's version (1.2.3) was
    // attributed to `bar`, the real package name, not to the local alias `foo`.
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('does not attribute an npm-alias lockfile key version to the local alias name', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return "packages:\n  'foo@npm:bar@1.2.3':\n    resolution: {integrity: sha1}\n";
      }
      return JSON.stringify({ dependencies: { foo: '^1.0.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'foo',
        severity: 'high',
        vulnerableRange: '< 2.0.0',
        firstPatched: '2.0.0',
        ghsaId: 'GHSA-alias-local',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    // `foo` is declared directly, but no lockfile version resolves for `foo`
    // itself (the version under the alias key belongs to `bar`) — stays
    // `direct`, never escalates to `direct+transitive`.
    expect(surface.advisories[0].scope).toBe('direct');
  });

  it('attributes a scoped npm-alias lockfile key version to the real scoped package name', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return "packages:\n  'foo@npm:@scope/bar@2.0.0':\n    resolution: {integrity: sha1}\n";
      }
      return JSON.stringify({ dependencies: { '@scope/bar': '^3.0.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: '@scope/bar',
        severity: 'high',
        vulnerableRange: '< 3.0.0',
        firstPatched: '3.0.0',
        ghsaId: 'GHSA-alias-scoped',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    // The scoped real name's own leading `@` must not be mistaken for the
    // name/version separator when splitting the alias target.
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('classifies a direct dep whose declared range still admits the vulnerable version as direct-stale-lockfile', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  fast-xml-parser@5.11.2:\n    resolution: {integrity: sha1}\n';
      }
      return JSON.stringify({ dependencies: { 'fast-xml-parser': '^5.11.2' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'fast-xml-parser',
        severity: 'high',
        vulnerableRange: '<= 5.11.2',
        firstPatched: '5.12.0',
        ghsaId: 'GHSA-xml',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const [adv] = surface.advisories;
    expect(adv.scope).toBe('direct-stale-lockfile');
    const action = recommendedAction(adv);
    expect(action).toContain('Normal bump to >=5.12.0');
    expect(action).toContain('override not needed');
    expect(action).not.toContain('Manual override');
    const report = formatAdvisoriesReport(surface);
    expect(report).toContain('(direct-stale-lockfile)');
    expect(report).not.toContain('pnpm.overrides bump');
  });

  it('classifies direct-stale-lockfile when one workspace manifest is patched but another still admits the vulnerable version', () => {
    vi.mocked(readdirSync).mockImplementation(((dir: string) => {
      const normalized = String(dir);
      if (normalized === '/repo') return ['package.json', 'pkg-a', 'pkg-b'];
      if (normalized.endsWith('pkg-a') || normalized.endsWith('pkg-b')) return ['package.json'];
      return [];
    }) as never);
    vi.mocked(statSync).mockReturnValue({ isDirectory: () => true } as never);
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      const normalized = String(path);
      if (normalized.endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  fast-xml-parser@5.11.2:\n    resolution: {integrity: sha1}\n';
      }
      if (normalized.includes('pkg-a')) {
        return JSON.stringify({ dependencies: { 'fast-xml-parser': '^5.12.0' } });
      }
      if (normalized.includes('pkg-b')) {
        return JSON.stringify({ dependencies: { 'fast-xml-parser': '^5.11.2' } });
      }
      return JSON.stringify({});
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'fast-xml-parser',
        severity: 'high',
        vulnerableRange: '<= 5.11.2',
        firstPatched: '5.12.0',
        ghsaId: 'GHSA-xml-multi',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('direct-stale-lockfile');
  });

  it('classifies direct+transitive when every workspace manifest declares a patched range but the lockfile resolves vulnerable', () => {
    vi.mocked(readdirSync).mockImplementation(((dir: string) => {
      const normalized = String(dir);
      if (normalized === '/repo') return ['package.json', 'pkg-a', 'pkg-b'];
      if (normalized.endsWith('pkg-a') || normalized.endsWith('pkg-b')) return ['package.json'];
      return [];
    }) as never);
    vi.mocked(statSync).mockReturnValue({ isDirectory: () => true } as never);
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      const normalized = String(path);
      if (normalized.endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  fast-xml-parser@5.11.2:\n    resolution: {integrity: sha1}\n';
      }
      if (normalized.includes('pkg-a')) {
        return JSON.stringify({ dependencies: { 'fast-xml-parser': '^5.12.0' } });
      }
      if (normalized.includes('pkg-b')) {
        return JSON.stringify({ dependencies: { 'fast-xml-parser': '>=5.12.1' } });
      }
      return JSON.stringify({});
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'fast-xml-parser',
        severity: 'high',
        vulnerableRange: '<= 5.11.2',
        firstPatched: '5.12.0',
        ghsaId: 'GHSA-xml-patched',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const [adv] = surface.advisories;
    expect(adv.scope).toBe('direct+transitive');
    expect(recommendedAction(adv)).toContain('Manual override needed (>=5.12.0)');
  });

  it('classifies mixed direct-patched and transitive-vulnerable copies under a caret range as direct+transitive', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return (
          'packages:\n' +
          '  foo@1.5.0:\n' +
          '    resolution: {integrity: sha1}\n' +
          '  foo@0.9.0:\n' +
          '    resolution: {integrity: sha2}\n'
        );
      }
      return JSON.stringify({ dependencies: { foo: '^1.0.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'foo',
        severity: 'high',
        vulnerableRange: '< 1.2.3',
        firstPatched: '1.2.3',
        ghsaId: 'GHSA-foo-mixed',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const [adv] = surface.advisories;
    expect(adv.scope).toBe('direct+transitive');
    expect(recommendedAction(adv)).toContain('Manual override needed');
    expect(formatAdvisoriesReport(surface)).toContain('pnpm.overrides bump');
  });

  it('classifies dual-vulnerable copies as direct+transitive when any vulnerable copy is outside declared ranges', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return (
          'packages:\n' +
          '  foo@1.1.0:\n' +
          '    resolution: {integrity: sha1}\n' +
          '  foo@0.9.0:\n' +
          '    resolution: {integrity: sha2}\n'
        );
      }
      return JSON.stringify({ dependencies: { foo: '^1.0.0' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'foo',
        severity: 'high',
        vulnerableRange: '< 1.2.3',
        firstPatched: '1.2.3',
        ghsaId: 'GHSA-foo-dual',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('handles non-semver declared specifiers (such as workspace:*) beside a vulnerable lockfile version without throwing', () => {
    // Failing closed to direct+transitive is deliberate so non-semver
    // specifiers do not suppress override advice (unpublished workspace
    // packages do not receive Dependabot alerts).
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  internal-pkg@1.0.0:\n    resolution: {integrity: sha1}\n';
      }
      return JSON.stringify({ dependencies: { 'internal-pkg': 'workspace:*' } });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'internal-pkg',
        severity: 'medium',
        vulnerableRange: '<= 1.0.0',
        firstPatched: '1.1.0',
        ghsaId: 'GHSA-ws',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories[0].scope).toBe('direct+transitive');
  });

  it('classifies an excluded-directory manifestPath as legacy-manifest and omits the override footer', () => {
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'legacy-only-pkg',
        manifestPath: 'tzurot-legacy/package.json',
        severity: 'high',
        vulnerableRange: '< 4.17.23',
        firstPatched: '4.17.23',
        ghsaId: 'GHSA-legacy',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const [adv] = surface.advisories;
    expect(adv.scope).toBe('legacy-manifest');
    expect(adv.manifestPath).toBe('tzurot-legacy/package.json');
    const action = recommendedAction(adv);
    expect(action).toContain('tzurot-legacy/package.json');
    expect(action).toContain('>=4.17.23');
    expect(action).not.toContain('Manual override');
    const report = formatAdvisoriesReport(surface);
    expect(report).toContain('(legacy-manifest)');
    expect(report).not.toContain('pnpm.overrides bump');
  });

  it('classifies an excluded-directory manifestPath as legacy-manifest even when the package is also declared in root package.json', () => {
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ dependencies: { 'shared-pkg': '^2.0.0' } }) as never
    );
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'shared-pkg',
        manifestPath: 'tzurot-legacy/package.json',
        severity: 'high',
        vulnerableRange: '< 2.0.0',
        firstPatched: '2.0.0',
        ghsaId: 'GHSA-legacy-shared',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('legacy-manifest');
  });

  it('classifies a non-npm alert under an excluded directory as legacy-manifest without pnpm.overrides advice', () => {
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'requests',
        ecosystem: 'pip',
        manifestPath: 'tzurot-legacy/requirements.txt',
        severity: 'medium',
        vulnerableRange: '< 2.32.0',
        firstPatched: '2.32.0',
        ghsaId: 'GHSA-legacy-pip',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const [adv] = surface.advisories;
    expect(adv.scope).toBe('legacy-manifest');
    const action = recommendedAction(adv);
    expect(action).toContain('tzurot-legacy/requirements.txt');
    expect(action).not.toContain('pnpm.overrides');
  });

  it('does not classify normal workspace manifestPaths as legacy-manifest', () => {
    vi.mocked(execFileSync).mockReturnValue(
      [
        rawAlertLine({
          package: 'protobufjs',
          manifestPath: 'pnpm-lock.yaml',
          severity: 'medium',
          vulnerableRange: '<= 7.6.4',
          firstPatched: '7.6.5',
          ghsaId: 'GHSA-root-lock',
        }),
        rawAlertLine({
          package: 'body-parser',
          manifestPath: 'services/ai-worker/package.json',
          severity: 'low',
          vulnerableRange: '< 2.3.0',
          firstPatched: '2.3.0',
          ghsaId: 'GHSA-svc-pkg',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const byName = Object.fromEntries(surface.advisories.map(a => [a.package, a]));
    expect(byName['protobufjs'].scope).toBe('transitive');
    expect(byName['body-parser'].scope).toBe('direct');
  });

  it('omits manifestPath from the Advisory object when raw manifestPath is null or empty', () => {
    vi.mocked(execFileSync).mockReturnValue(
      [
        rawAlertLine({
          package: 'pkg-null',
          manifestPath: null,
          severity: 'low',
          vulnerableRange: '< 1.0.0',
          firstPatched: '1.0.0',
          ghsaId: 'GHSA-null',
        }),
        rawAlertLine({
          package: 'pkg-empty',
          manifestPath: '',
          severity: 'low',
          vulnerableRange: '< 1.0.0',
          firstPatched: '1.0.0',
          ghsaId: 'GHSA-empty',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    for (const adv of surface.advisories) {
      expect(Object.hasOwn(adv, 'manifestPath')).toBe(false);
    }
  });

  it('drops a line with a non-string manifestPath without poisoning valid sibling lines', () => {
    const malformedLine = JSON.stringify({
      package: 'bad-manifest',
      ecosystem: 'npm',
      manifestPath: 123,
      severity: 'high',
      vulnerableRange: '< 1.0.0',
      firstPatched: '1.0.0',
      ghsaId: 'GHSA-bad',
    });
    vi.mocked(execFileSync).mockReturnValue(
      [
        malformedLine,
        rawAlertLine({
          package: 'body-parser',
          manifestPath: 'pnpm-lock.yaml',
          severity: 'low',
          vulnerableRange: '< 2.3.0',
          firstPatched: '2.3.0',
          ghsaId: 'GHSA-good',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories.map(a => a.package)).toEqual(['body-parser']);
  });

  it('labels only the alert fixed on origin/develop as fixed-on-develop-pending-release with pendingRelease from now.md and sorts actionable first', () => {
    const ndjson = [
      rawAlertLine({
        package: 'cross-spawn',
        severity: 'critical',
        vulnerableRange: '< 7.0.5',
        firstPatched: '7.0.5',
        ghsaId: 'GHSA-cross',
      }),
      rawAlertLine({
        package: 'glob',
        severity: 'medium',
        vulnerableRange: '< 10.5.0',
        firstPatched: '10.5.0',
        ghsaId: 'GHSA-glob',
      }),
    ].join('\n');

    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd === 'gh') {
        return ndjson;
      }
      const refSpec = args[3];
      if (refSpec === 'origin/main:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.3:\n    resolution: {}\n  glob@10.0.0:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.6:\n    resolution: {}\n  glob@10.0.0:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:package.json' || refSpec === 'origin/main:package.json') {
        return JSON.stringify({ version: '3.0.0-beta.260' });
      }
      if (refSpec === 'origin/develop:planning/now.md') {
        return '## Now\n\n### 🚢 Next Release — beta.261 (theme: stream watchdog)\n';
      }
      throw new Error(`unexpected refSpec: ${refSpec}`);
    }) as unknown as typeof execFileSync);

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    // Actionable `glob` (medium) sorts before pending-release `cross-spawn` (critical).
    expect(surface.advisories.map(a => a.package)).toEqual(['glob', 'cross-spawn']);
    const [globAdv, crossAdv] = surface.advisories;
    expect(globAdv.scope).toBe('transitive');
    expect(globAdv.pendingRelease).toBeUndefined();
    expect(Object.hasOwn(globAdv, 'pendingRelease')).toBe(false);
    expect(crossAdv.scope).toBe('fixed-on-develop-pending-release');
    expect(crossAdv.pendingRelease).toBe('beta.261');
  });

  it('classifies transitive and direct-declared advisories blocked by root pnpm.overrides as override-ceiling with blockingOverrides populated', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return (
          'packages:\n' +
          '  protobufjs@7.6.5:\n' +
          '    resolution: {}\n' +
          '  sharp@0.35.5:\n' +
          '    resolution: {}\n'
        );
      }
      return JSON.stringify({
        dependencies: { sharp: '^0.35.5' },
        pnpm: {
          overrides: {
            'protobufjs@<7.6.5': '>=7.6.5 <8.0.0',
            'sharp@<0.35.5': '>=0.35.5 <0.36.0',
          },
        },
      });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      [
        rawAlertLine({
          package: 'protobufjs',
          severity: 'high',
          vulnerableRange: '< 8.0.0',
          firstPatched: '8.0.0',
          ghsaId: 'GHSA-proto-cap',
        }),
        rawAlertLine({
          package: 'sharp',
          severity: 'high',
          vulnerableRange: '< 0.36.0',
          firstPatched: '0.36.0',
          ghsaId: 'GHSA-sharp-cap',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const byName = Object.fromEntries(surface.advisories.map(a => [a.package, a]));

    expect(byName['protobufjs'].scope).toBe('override-ceiling');
    expect(byName['protobufjs'].blockingOverrides).toEqual([
      { key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' },
    ]);
    expect(byName['sharp'].scope).toBe('override-ceiling');
    expect(byName['sharp'].blockingOverrides).toEqual([
      { key: 'sharp@<0.35.5', range: '>=0.35.5 <0.36.0' },
    ]);
  });

  it('classifies an advisory blocked by a >= selector root pnpm.overrides key as override-ceiling', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  minimatch@11.0.10:\n    resolution: {}\n';
      }
      return JSON.stringify({
        pnpm: {
          overrides: {
            'minimatch@>=7.0.0 <11.0.10': '>=11.0.10 <12.0.0',
          },
        },
      });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'minimatch',
        severity: 'high',
        vulnerableRange: '>= 7.0.0, < 12.0.0',
        firstPatched: '12.0.0',
        ghsaId: 'GHSA-minimatch-ge',
      }) as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('override-ceiling');
    expect(surface.advisories[0].blockingOverrides).toEqual([
      { key: 'minimatch@>=7.0.0 <11.0.10', range: '>=11.0.10 <12.0.0' },
    ]);
  });

  it('keeps advisories whose firstPatched fits inside the ceiling as transitive or direct+transitive and omits blockingOverrides', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return (
          'packages:\n' +
          '  protobufjs@7.6.5:\n' +
          '    resolution: {}\n' +
          '  sharp@0.35.5:\n' +
          '    resolution: {}\n'
        );
      }
      return JSON.stringify({
        dependencies: { sharp: '^0.35.6' },
        pnpm: {
          overrides: {
            'protobufjs@<7.6.5': '>=7.6.5 <8.0.0',
            'sharp@<0.35.5': '>=0.35.5 <0.36.0',
          },
        },
      });
    }) as unknown as typeof readFileSync);
    vi.mocked(execFileSync).mockReturnValue(
      [
        rawAlertLine({
          package: 'protobufjs',
          severity: 'medium',
          vulnerableRange: '< 7.9.0',
          firstPatched: '7.9.0',
          ghsaId: 'GHSA-proto-in-cap',
        }),
        rawAlertLine({
          package: 'sharp',
          severity: 'high',
          vulnerableRange: '< 0.35.6',
          firstPatched: '0.35.6',
          ghsaId: 'GHSA-sharp-in-cap',
        }),
      ].join('\n') as never
    );

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const byName = Object.fromEntries(surface.advisories.map(a => [a.package, a]));

    expect(byName['protobufjs'].scope).toBe('transitive');
    expect(Object.hasOwn(byName['protobufjs'], 'blockingOverrides')).toBe(false);
    expect(byName['sharp'].scope).toBe('direct+transitive');
    expect(Object.hasOwn(byName['sharp'], 'blockingOverrides')).toBe(false);
  });

  it('gives legacy-manifest, non-npm, and fixed-on-develop-pending-release precedence over override-ceiling and omits blockingOverrides', () => {
    vi.mocked(readFileSync).mockImplementation(((path: string) => {
      if (String(path).endsWith('pnpm-lock.yaml')) {
        return 'packages:\n  protobufjs@7.6.5:\n    resolution: {}\n';
      }
      return JSON.stringify({
        pnpm: {
          overrides: {
            'protobufjs@<7.6.5': '>=7.6.5 <8.0.0',
          },
        },
      });
    }) as unknown as typeof readFileSync);

    const ndjson = [
      rawAlertLine({
        package: 'protobufjs',
        manifestPath: 'tzurot-legacy/package.json',
        severity: 'high',
        vulnerableRange: '< 8.0.0',
        firstPatched: '8.0.0',
        ghsaId: 'GHSA-legacy-cap',
      }),
      rawAlertLine({
        package: 'protobufjs',
        ecosystem: 'pip',
        severity: 'high',
        vulnerableRange: '< 8.0.0',
        firstPatched: '8.0.0',
        ghsaId: 'GHSA-pip-cap',
      }),
      rawAlertLine({
        package: 'protobufjs',
        severity: 'critical',
        vulnerableRange: '< 8.0.0',
        firstPatched: '8.0.0',
        ghsaId: 'GHSA-pending-cap',
      }),
    ].join('\n');

    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd === 'gh') return ndjson;
      const refSpec = args[3];
      if (refSpec === 'origin/main:pnpm-lock.yaml') {
        return 'packages:\n  protobufjs@7.6.5:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:pnpm-lock.yaml') {
        return 'packages:\n  protobufjs@8.0.0:\n    resolution: {}\n';
      }
      throw new Error('ref missing');
    }) as unknown as typeof execFileSync);

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    const byId = Object.fromEntries(surface.advisories.map(a => [a.ghsaId, a]));

    expect(byId['GHSA-legacy-cap'].scope).toBe('legacy-manifest');
    expect(Object.hasOwn(byId['GHSA-legacy-cap'], 'blockingOverrides')).toBe(false);
    expect(byId['GHSA-pip-cap'].scope).toBe('transitive');
    expect(Object.hasOwn(byId['GHSA-pip-cap'], 'blockingOverrides')).toBe(false);
    expect(byId['GHSA-pending-cap'].scope).toBe('fixed-on-develop-pending-release');
    expect(Object.hasOwn(byId['GHSA-pending-cap'], 'blockingOverrides')).toBe(false);
  });

  it('skips git show pnpm-lock.yaml calls when alerts are zero, non-npm-only, or legacy-manifest-only', () => {
    const cases = [
      '',
      rawAlertLine({
        package: 'requests',
        ecosystem: 'pip',
        severity: 'high',
        vulnerableRange: '< 2.32.0',
        firstPatched: '2.32.0',
        ghsaId: 'GHSA-pip-only',
      }),
      rawAlertLine({
        package: 'lodash',
        manifestPath: 'tzurot-legacy/package.json',
        severity: 'high',
        vulnerableRange: '< 4.17.23',
        firstPatched: '4.17.23',
        ghsaId: 'GHSA-legacy-only',
      }),
    ];

    for (const ndjson of cases) {
      vi.clearAllMocks();
      vi.mocked(readdirSync).mockReturnValue(['package.json'] as never);
      vi.mocked(readFileSync).mockReturnValue(JSON.stringify({}) as never);
      vi.mocked(execFileSync).mockReturnValue(ndjson as never);

      const surface = collectOpenAdvisories('/repo');
      expect(surface.available).toBe(true);
      expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(execFileSync).mock.calls[0][0]).toBe('gh');
    }
  });

  const releaseFromNowMd = (nowMd: Record<string, string>): string | undefined => {
    const ndjson = rawAlertLine({
      package: 'cross-spawn',
      severity: 'critical',
      vulnerableRange: '< 7.0.5',
      firstPatched: '7.0.5',
      ghsaId: 'GHSA-cross',
    });

    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd === 'gh') return ndjson;
      const refSpec = args[3];
      if (refSpec === 'origin/main:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.3:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.6:\n    resolution: {}\n';
      }
      if (refSpec in nowMd) return nowMd[refSpec];
      throw new Error('ref missing');
    }) as unknown as typeof execFileSync);

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    return surface.advisories[0].pendingRelease;
  };
  const nextRelease = (version: string): string => `### 🚢 Next Release — ${version} (theme: x)\n`;

  it('reads now.md from planning/ on the ref', () => {
    expect(releaseFromNowMd({ 'origin/develop:planning/now.md': nextRelease('beta.270') })).toBe(
      'beta.270'
    );
  });

  it('falls back to backlog/now.md for a ref that has no planning/ file', () => {
    expect(releaseFromNowMd({ 'origin/develop:backlog/now.md': nextRelease('beta.269') })).toBe(
      'beta.269'
    );
  });

  it('does not fall back when planning/now.md reads as empty', () => {
    expect(
      releaseFromNowMd({
        'origin/develop:planning/now.md': '',
        'origin/develop:backlog/now.md': nextRelease('beta.269'),
      })
    ).toBeUndefined();
  });

  it('derives pendingRelease from origin/develop:package.json when bumped ahead of origin/main:package.json', () => {
    const ndjson = rawAlertLine({
      package: 'cross-spawn',
      severity: 'critical',
      vulnerableRange: '< 7.0.5',
      firstPatched: '7.0.5',
      ghsaId: 'GHSA-cross',
    });

    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd === 'gh') return ndjson;
      const refSpec = args[3];
      if (refSpec === 'origin/main:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.3:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.6:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:package.json') {
        return JSON.stringify({ version: '3.0.0-beta.261' });
      }
      if (refSpec === 'origin/main:package.json') {
        return JSON.stringify({ version: '3.0.0-beta.260' });
      }
      return '';
    }) as unknown as typeof execFileSync);

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('fixed-on-develop-pending-release');
    expect(surface.advisories[0].pendingRelease).toBe('v3.0.0-beta.261');
  });

  it('omits pendingRelease when release metadata is not derivable', () => {
    const ndjson = rawAlertLine({
      package: 'cross-spawn',
      severity: 'critical',
      vulnerableRange: '< 7.0.5',
      firstPatched: '7.0.5',
      ghsaId: 'GHSA-cross',
    });

    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd === 'gh') return ndjson;
      const refSpec = args[3];
      if (refSpec === 'origin/main:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.3:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.6:\n    resolution: {}\n';
      }
      throw new Error('ref missing');
    }) as unknown as typeof execFileSync);

    const surface = collectOpenAdvisories('/repo');
    if (!surface.available) throw new Error('expected available');
    expect(surface.advisories[0].scope).toBe('fixed-on-develop-pending-release');
    expect(Object.hasOwn(surface.advisories[0], 'pendingRelease')).toBe(false);
  });

  it('fails soft without throwing when git show fails for origin/develop or origin/main', () => {
    const ndjson = rawAlertLine({
      package: 'cross-spawn',
      severity: 'critical',
      vulnerableRange: '< 7.0.5',
      firstPatched: '7.0.5',
      ghsaId: 'GHSA-cross',
    });

    vi.mocked(execFileSync).mockImplementation(((cmd: string) => {
      if (cmd === 'gh') return ndjson;
      throw new Error('fatal: invalid object name origin/develop');
    }) as unknown as typeof execFileSync);

    const surface = collectOpenAdvisories('/repo');
    expect(surface.available).toBe(true);
    if (!surface.available) return;
    expect(surface.advisories[0].scope).toBe('transitive');
    expect(Object.hasOwn(surface.advisories[0], 'pendingRelease')).toBe(false);
  });
});

describe('runAdvisoriesCommand', () => {
  const highAlertNdjson = rawAlertLine({
    package: 'somepkg',
    severity: 'high',
    vulnerableRange: '< 2.0.0',
    firstPatched: '2.0.0',
    ghsaId: 'GHSA-high',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
    // No direct deps → the advisory classifies transitive, which is irrelevant
    // to the command-level branches under test (json / strict / exit-code).
    vi.mocked(readdirSync).mockReturnValue(['package.json'] as never);
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ dependencies: {} }) as never);
  });

  function loggedOutput(): string {
    return vi
      .mocked(console.log)
      .mock.calls.flat()
      .map(arg => String(arg))
      .join('\n');
  }

  it('emits the advisory surface as JSON under --json', () => {
    vi.mocked(execFileSync).mockReturnValue(highAlertNdjson as never);
    runAdvisoriesCommand({ json: true, rootDir: '/repo' });
    const output = loggedOutput();
    expect(output).toContain('"available": true');
    expect(output).toContain('"package": "somepkg"');
  });

  it('prints the text report (not JSON) by default', () => {
    vi.mocked(execFileSync).mockReturnValue(highAlertNdjson as never);
    runAdvisoriesCommand({ rootDir: '/repo' });
    const output = loggedOutput();
    expect(output).toContain('somepkg');
    expect(output).not.toContain('"available"');
  });

  it('--strict sets a nonzero exit code on an actionable high/critical advisory', () => {
    vi.mocked(execFileSync).mockReturnValue(highAlertNdjson as never);
    runAdvisoriesCommand({ strict: true, rootDir: '/repo' });
    expect(process.exitCode).toBe(1);
  });

  it('--strict leaves the exit code clean for a low-severity advisory', () => {
    vi.mocked(execFileSync).mockReturnValue(
      rawAlertLine({
        package: 'lowpkg',
        severity: 'low',
        vulnerableRange: '< 2.0.0',
        firstPatched: '2.0.0',
        ghsaId: 'GHSA-low',
      }) as never
    );
    runAdvisoriesCommand({ strict: true, rootDir: '/repo' });
    expect(process.exitCode).toBeUndefined();
  });

  it('--strict fails open (no exit code) when the alerts API is unreadable', () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error('gh: 403 forbidden');
    });
    runAdvisoriesCommand({ strict: true, rootDir: '/repo' });
    expect(process.exitCode).toBeUndefined();
  });

  it('--strict leaves the exit code clean when the only critical alert is fixed-on-develop-pending-release', () => {
    const criticalAlert = rawAlertLine({
      package: 'cross-spawn',
      severity: 'critical',
      vulnerableRange: '< 7.0.5',
      firstPatched: '7.0.5',
      ghsaId: 'GHSA-cross',
    });
    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd === 'gh') return criticalAlert;
      const refSpec = args[3];
      if (refSpec === 'origin/main:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.3:\n    resolution: {}\n';
      }
      if (refSpec === 'origin/develop:pnpm-lock.yaml') {
        return 'packages:\n  cross-spawn@7.0.6:\n    resolution: {}\n';
      }
      return '';
    }) as unknown as typeof execFileSync);

    runAdvisoriesCommand({ strict: true, rootDir: '/repo' });
    expect(process.exitCode).toBeUndefined();
  });
});
