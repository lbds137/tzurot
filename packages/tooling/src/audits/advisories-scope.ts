/**
 * Pure scope-classification helpers for Dependabot advisory enrichment.
 *
 * Classifies an open advisory into one of five actionable scopes:
 * - `legacy-manifest`: alert manifest sits under an excluded directory (e.g.
 *   `tzurot-legacy/package.json`) that root `pnpm.overrides` cannot reach.
 * - `direct`: declared in a workspace manifest and no resolved lockfile copy
 *   falls in the vulnerable range (Dependabot auto-PRs the fix).
 * - `direct-stale-lockfile`: declared in a workspace manifest, at least one
 *   resolved lockfile copy falls in the vulnerable range, and every vulnerable
 *   lockfile copy satisfies at least one workspace declaration (a normal direct
 *   bump or lockfile refresh resolves all vulnerable copies; no override
 *   needed).
 * - `direct+transitive`: declared in a workspace manifest and at least one
 *   vulnerable lockfile copy is not admitted by any workspace declaration (a
 *   transitive copy remains outside direct control; needs a manual
 *   `pnpm.overrides` bump).
 * - `transitive`: not declared in any workspace manifest (or non-npm ecosystem
 *   outside excluded directories).
 */

import { satisfies, validRange } from 'semver';

/** Five-way actionable scope for an open Dependabot advisory. */
export type AdvisoryScope =
  'direct' | 'direct-stale-lockfile' | 'transitive' | 'direct+transitive' | 'legacy-manifest';

/** Direct dependency where every vulnerable lockfile copy satisfies at least one workspace declaration. */
export const DIRECT_STALE_LOCKFILE = 'direct-stale-lockfile' as const;

/** Direct dependency where at least one vulnerable lockfile copy is outside every workspace declaration. */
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
 * Return the subset of resolved lockfile versions that fall inside the
 * advisory's vulnerable range. `includePrerelease: true` is the conservative
 * choice for a security tool: a resolved prerelease of an otherwise-vulnerable
 * version counts as vulnerable.
 *
 * An unparseable range returns an empty list so the caller keeps the name-based
 * `direct` classification rather than crashing.
 */
export function collectVulnerableVersions(versions: string[], vulnerableRange: string): string[] {
  const normalized = vulnerableRange.replaceAll(',', ' ');
  if (validRange(normalized) === null) {
    return [];
  }
  return versions.filter(version => satisfies(version, normalized, { includePrerelease: true }));
}

/**
 * Whether every vulnerable lockfile version satisfies at least one valid
 * declared workspace range.
 */
export function allVulnerableVersionsAdmittedByDeclarations(
  vulnerableVersions: string[],
  declaredRanges: string[]
): boolean {
  if (vulnerableVersions.length === 0) {
    return false;
  }
  // Skip non-semver specifiers (such as workspace:*) so they fail closed to direct+transitive rather than suppressing override advice.
  const validDeclaredRanges = declaredRanges.filter(range => validRange(range) !== null);
  if (validDeclaredRanges.length === 0) {
    return false;
  }
  return vulnerableVersions.every(version =>
    validDeclaredRanges.some(range => satisfies(version, range, { includePrerelease: true }))
  );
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
  const vulnerableVersions = collectVulnerableVersions(versions, raw.vulnerableRange);
  if (vulnerableVersions.length === 0) {
    return 'direct';
  }
  return allVulnerableVersionsAdmittedByDeclarations(vulnerableVersions, declaredRanges)
    ? DIRECT_STALE_LOCKFILE
    : DIRECT_AND_TRANSITIVE;
}
