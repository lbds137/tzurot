/**
 * Pure scope-classification helpers for Dependabot advisory enrichment.
 *
 * Classifies an open advisory into one of five actionable scopes:
 * - `legacy-manifest`: alert manifest sits under an excluded directory (e.g.
 *   `tzurot-legacy/package.json`) that root `pnpm.overrides` cannot reach.
 * - `direct`: declared in a workspace manifest and no resolved lockfile copy
 *   falls in the vulnerable range (Dependabot auto-PRs the fix).
 * - `direct-stale-lockfile`: declared in a workspace manifest, a vulnerable
 *   copy still resolves in the lockfile, and at least one workspace
 *   declaration range still admits the vulnerable range (normal bump or
 *   lockfile refresh; no override needed).
 * - `direct+transitive`: declared in a workspace manifest, every workspace
 *   declaration range excludes the vulnerable range, yet a vulnerable copy
 *   still resolves transitively in the lockfile (needs a manual
 *   `pnpm.overrides` bump).
 * - `transitive`: not declared in any workspace manifest (or non-npm ecosystem
 *   outside excluded directories).
 */

import { intersects, satisfies, validRange } from 'semver';

/** Five-way actionable scope for an open Dependabot advisory. */
export type AdvisoryScope =
  'direct' | 'direct-stale-lockfile' | 'transitive' | 'direct+transitive' | 'legacy-manifest';

/** Direct dependency whose declaration range still admits a vulnerable lockfile version. */
export const DIRECT_STALE_LOCKFILE = 'direct-stale-lockfile' as const;

/** Direct dependency whose declarations are patched while a transitive copy still resolves vulnerable. */
export const DIRECT_AND_TRANSITIVE = 'direct+transitive' as const;

/** Advisory targeting a manifest inside an excluded directory outside the active workspace. */
export const LEGACY_MANIFEST = 'legacy-manifest' as const;

/**
 * Directories never worth walking for package.json files (deps + build/output
 * dirs). `.claude` holds agent worktrees, which are full checkouts — their
 * manifests are copies of the workspace's own and must not enter the
 * direct-dependency map.
 */
const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.pnpm-store',
  'tzurot-legacy',
  '.git',
  'dist',
  'coverage',
  'reports',
  '.venv',
  '.claude',
]);

/** Whether a single directory basename is excluded from workspace manifest scans. */
export function isExcludedDir(dirName: string): boolean {
  return EXCLUDED_DIRS.has(dirName);
}

/** Minimal raw advisory fields required for scope classification. */
export interface ScopeClassificationInput {
  package: string;
  ecosystem: string;
  vulnerableRange: string;
  manifestPath?: string | null;
}

/**
 * Whether an alert's `manifestPath` sits inside one of {@link EXCLUDED_DIRS}.
 * Only directory segments are checked (a bare filename with no directory
 * prefix returns `false`).
 */
export function isExcludedManifestPath(manifestPath: string | null | undefined): boolean {
  if (typeof manifestPath !== 'string' || manifestPath.length === 0) {
    return false;
  }
  let normalized = manifestPath.replaceAll('\\', '/');
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }
  const segments = normalized.split('/').filter(segment => segment.length > 0);
  return segments.slice(0, -1).some(segment => EXCLUDED_DIRS.has(segment));
}

/**
 * Extract every resolved version of `packageName` from the lockfile's
 * `packages:` key list. A key may carry a peer-dependency suffix in
 * parentheses (e.g. `sharp@0.35.4(@types/node@26.4.1)`) — that suffix is
 * stripped BEFORE splitting on `@`, because the suffix's own `@` would
 * otherwise be the rightmost one and `lastIndexOf('@')` would split there
 * instead of at the real name/version boundary. Keys are `<name>@<version>`
 * once the suffix is gone — `lastIndexOf('@')` then finds the real split
 * point rather than the first `@`, so a scoped name's own leading `@` is
 * never mistaken for the separator (guarded by `at > 0`).
 *
 * A pnpm alias key has the shape `alias@npm:realname@version` — when the
 * (peer-suffix-stripped) key contains `@npm:`, the substring after it is used
 * as the `realname@version` pair for the name/version split so the resolved
 * version is attributed to the real package rather than to the local alias.
 */
export function collectResolvedVersions(packageKeys: string[], packageName: string): string[] {
  const versions: string[] = [];
  for (const key of packageKeys) {
    const parenIndex = key.indexOf('(');
    const withoutPeerSuffix = parenIndex === -1 ? key : key.slice(0, parenIndex);
    const npmAliasMarker = '@npm:';
    const aliasIndex = withoutPeerSuffix.indexOf(npmAliasMarker);
    const target =
      aliasIndex === -1
        ? withoutPeerSuffix
        : withoutPeerSuffix.slice(aliasIndex + npmAliasMarker.length);
    const at = target.lastIndexOf('@');
    if (at <= 0) {
      continue;
    }
    if (target.slice(0, at) !== packageName) {
      continue;
    }
    versions.push(target.slice(at + 1));
  }
  return versions;
}

/**
 * Whether some resolved lockfile version of the package still falls inside
 * the advisory's vulnerable range. `includePrerelease: true` is the
 * conservative choice for a security tool: a resolved prerelease of an
 * otherwise-vulnerable version counts as vulnerable.
 *
 * An unparseable range returns `false` so the caller keeps the name-based
 * `direct` classification rather than crashing.
 */
export function someVersionInVulnerableRange(versions: string[], vulnerableRange: string): boolean {
  const normalized = vulnerableRange.replaceAll(',', ' ');
  if (validRange(normalized) === null) {
    return false;
  }
  return versions.some(version => {
    try {
      return satisfies(version, normalized, { includePrerelease: true });
    } catch {
      return false;
    }
  });
}

/**
 * Whether at least one declared workspace range intersects the advisory's
 * vulnerable range. Non-semver specifiers (such as `workspace:*`) and
 * unparseable ranges fail open to `false` without throwing.
 */
export function anyDeclaredRangeAdmitsVulnerable(
  declaredRanges: string[],
  vulnerableRange: string
): boolean {
  const normalized = vulnerableRange.replaceAll(',', ' ');
  if (validRange(normalized) === null) {
    return false;
  }
  return declaredRanges.some(range => {
    if (validRange(range) === null) {
      return false;
    }
    try {
      return intersects(range, normalized, { includePrerelease: true });
    } catch {
      return false;
    }
  });
}

/**
 * Classify one raw advisory's scope against excluded manifest paths, the
 * workspace declaration map, and the resolved lockfile tree. Excluded-directory
 * manifests classify `legacy-manifest` ahead of ecosystem and workspace checks;
 * non-npm advisories outside excluded directories classify `transitive` here
 * and are reported by ecosystem instead.
 */
export function classifyScope(
  raw: ScopeClassificationInput,
  directDeps: Map<string, string[]>,
  packageKeys: string[]
): AdvisoryScope {
  if (isExcludedManifestPath(raw.manifestPath)) {
    return LEGACY_MANIFEST;
  }
  if (raw.ecosystem !== 'npm') {
    return 'transitive';
  }
  const declaredRanges = directDeps.get(raw.package);
  if (declaredRanges === undefined) {
    return 'transitive';
  }
  const versions = collectResolvedVersions(packageKeys, raw.package);
  const stillVulnerable = someVersionInVulnerableRange(versions, raw.vulnerableRange);
  if (!stillVulnerable) {
    return 'direct';
  }
  return anyDeclaredRangeAdmitsVulnerable(declaredRanges, raw.vulnerableRange)
    ? DIRECT_STALE_LOCKFILE
    : DIRECT_AND_TRANSITIVE;
}
