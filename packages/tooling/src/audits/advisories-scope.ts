/**
 * Pure scope-classification helpers for Dependabot advisory enrichment.
 *
 * Classifies an open advisory into one of seven actionable scopes:
 * - `legacy-manifest`: alert manifest sits under an excluded directory (e.g.
 *   `tzurot-legacy/package.json`) that root `pnpm.overrides` cannot reach.
 * - `fixed-on-develop-pending-release`: workspace npm alert whose vulnerable
 *   range resolves in `origin/main`'s lockfile but is absent from
 *   `origin/develop`'s lockfile — already fixed on `develop` and closes once
 *   merged to `main` (excluded from `--strict` failures).
 * - `override-ceiling`: workspace npm alert whose `firstPatched` version
 *   crosses an upper-bound ceiling in root `package.json`'s `pnpm.overrides`
 *   that applies to the vulnerable versions (`pnpm install` stays pinned below
 *   the fix until the cap is manually raised; scope is per advisory, so other
 *   vulnerable copies of the same package not under the cap may still need
 *   their own fix once the cap is raised).
 * - `direct`: declared in a workspace manifest and no resolved lockfile copy
 *   falls in the vulnerable range (or the vulnerable range does not parse — a
 *   deliberate fallback to name-based `direct` so the alert stays open and
 *   `--strict`-gating without claiming a transitive copy; Dependabot auto-PRs
 *   the fix).
 * - `direct-stale-lockfile`: declared in a workspace manifest, at least one
 *   resolved lockfile copy falls in the vulnerable range, and every vulnerable
 *   lockfile copy satisfies at least one workspace declaration (a normal direct
 *   bump or lockfile refresh resolves all vulnerable copies; no override
 *   needed). Because `pnpm-lock.yaml`'s `packages:` map deduplicates by
 *   `name@version`, a direct dep and a pinned transitive dependent sharing the
 *   same `name@version` classify `direct-stale-lockfile` until the direct bump
 *   leaves the pinned transitive copy behind, at which point re-running
 *   `security:advisories` reclassifies it as `direct+transitive`.
 * - `direct+transitive`: declared in a workspace manifest and at least one
 *   vulnerable lockfile copy is not admitted by any workspace declaration (a
 *   transitive copy remains outside direct control; needs a manual
 *   `pnpm.overrides` bump).
 * - `transitive`: not declared in any workspace manifest (or non-npm ecosystem
 *   outside excluded directories).
 */

import { gt, satisfies, valid, validRange } from 'semver';
import { parse } from 'yaml';
import {
  type BlockingOverride,
  type OverrideEntry,
  findBlockingOverrides,
} from './advisories-overrides.js';

/** Seven-way actionable scope for an open Dependabot advisory. */
export type AdvisoryScope =
  | 'direct'
  | 'direct-stale-lockfile'
  | 'transitive'
  | 'direct+transitive'
  | 'legacy-manifest'
  | 'fixed-on-develop-pending-release'
  | 'override-ceiling';

/** Direct dependency where every vulnerable lockfile copy satisfies at least one workspace declaration. */
export const DIRECT_STALE_LOCKFILE = 'direct-stale-lockfile' as const;

/** Direct dependency where at least one vulnerable lockfile copy is outside every workspace declaration. */
export const DIRECT_AND_TRANSITIVE = 'direct+transitive' as const;

/** Advisory targeting a manifest inside an excluded directory outside the active workspace. */
export const LEGACY_MANIFEST = 'legacy-manifest' as const;

/** Advisory open on main whose vulnerable range is absent from origin/develop's lockfile. */
export const FIXED_ON_DEVELOP_PENDING_RELEASE = 'fixed-on-develop-pending-release' as const;

/** Workspace npm advisory whose firstPatched version crosses a root pnpm.overrides upper bound. */
export const OVERRIDE_CEILING = 'override-ceiling' as const;

/** Resolved `packages:` keys from `origin/develop` and `origin/main` lockfiles. */
export interface BranchLockfileKeys {
  developPackageKeys: string[];
  mainPackageKeys: string[];
}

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
  firstPatched?: string | null;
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

/** Parse the `packages:` map keys from raw `pnpm-lock.yaml` YAML content. */
export function parseLockfilePackageKeys(content: string): string[] {
  try {
    const doc: unknown = parse(content);
    if (typeof doc !== 'object' || doc === null) {
      return [];
    }
    const packages = (doc as Record<string, unknown>).packages;
    if (typeof packages !== 'object' || packages === null) {
      return [];
    }
    return Object.keys(packages);
  } catch {
    return [];
  }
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
 *
 * Defensive-shape note: the repository's `pnpm-lock.yaml` has 0 peer-suffixed
 * and 0 `@npm:` alias keys under `packages:` (peer-suffixed keys live under
 * `snapshots:`), so both parses are defensive guards against lockfile shapes
 * that may appear in future pnpm releases (pinned by "extracts plain, scoped,
 * peer-suffixed, and alias lockfile versions" in `advisories-scope.test.ts`
 * and "still yields the bare version from a peer-suffixed lockfile key
 * (defensive-shape regression guard)", "attributes an npm-alias lockfile key
 * version to the real package name", and "attributes a scoped npm-alias
 * lockfile key version to the real scoped package name" in
 * `advisories.test.ts`).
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
 * Returning `[]` on an unparseable range is a deliberate fallback to
 * name-based `direct` in {@link classifyScope} (the alert stays open and
 * `--strict`-gating without claiming a transitive copy), whereas
 * {@link isFixedOnDevelopPendingRelease} explicitly checks `validRange` so an
 * unparseable range never suppresses an alert (pinned by "normalizes
 * comma-separated ranges and includes prereleases" and "returns an empty list
 * for unparseable vulnerable ranges and ignores malformed versions" in
 * `advisories-scope.test.ts`, plus "falls back to direct scope when the
 * vulnerable range does not parse, without throwing" in `advisories.test.ts`).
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
 *
 * Deduplicated-lockfile-key blind spot: `pnpm-lock.yaml`'s `packages:` map
 * deduplicates by `name@version`, so a direct dep and a pinned transitive
 * dependent sharing the same `name@version` classify `direct-stale-lockfile`
 * until the direct bump leaves the pinned transitive copy behind, at which
 * point re-running `security:advisories` reclassifies it as
 * `direct+transitive`.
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
 * Whether a workspace npm advisory is vulnerable in `origin/main`'s lockfile
 * and has no vulnerable version resolved in `origin/develop`'s lockfile
 * (patched/overridden or removed on `develop`).
 *
 * Fails closed (`false`) when either lockfile key list is empty, when
 * `vulnerableRange` does not parse as valid semver, or when `origin/main`'s
 * lockfile resolves no vulnerable copy (so `develop` did not fix it relative
 * to `main`).
 */
export function isFixedOnDevelopPendingRelease(
  packageName: string,
  vulnerableRange: string,
  branchLockfiles: BranchLockfileKeys
): boolean {
  if (
    branchLockfiles.developPackageKeys.length === 0 ||
    branchLockfiles.mainPackageKeys.length === 0
  ) {
    return false;
  }
  if (validRange(vulnerableRange.replaceAll(',', ' ')) === null) {
    return false;
  }
  const mainVulnerable = collectVulnerableVersions(
    collectResolvedVersions(branchLockfiles.mainPackageKeys, packageName),
    vulnerableRange
  );
  if (mainVulnerable.length === 0) {
    return false;
  }
  const developVulnerable = collectVulnerableVersions(
    collectResolvedVersions(branchLockfiles.developPackageKeys, packageName),
    vulnerableRange
  );
  return developVulnerable.length === 0;
}

const NEXT_RELEASE_HEADING_RE = /^#{2,4}\s*(?:🚢\s*)?Next Release\s*[—–-]\s*([^\s(]+)/m;

/** Extract the next release label from `planning/now.md` (e.g. `beta.261`), or `undefined`. */
export function parsePendingReleaseFromNowMd(content: string): string | undefined {
  const match = NEXT_RELEASE_HEADING_RE.exec(content);
  const label = match?.[1]?.trim();
  return label !== undefined && label.length > 0 ? label : undefined;
}

/** Parse a non-empty `version` string from raw `package.json` text, failing soft to `undefined`. */
function parsePackageJsonVersion(raw: string | null): string | undefined {
  if (raw === null) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return undefined;
    }
    const version = (parsed as Record<string, unknown>).version;
    if (typeof version !== 'string') {
      return undefined;
    }
    const trimmed = version.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Derive the pending release label for advisories fixed on `develop`.
 *
 * Emits one of two formats depending on the source:
 * - A `v`-prefixed semver string (e.g. `v3.0.0-beta.261`) when
 *   `origin/develop:package.json` carries a valid semver version strictly
 *   greater than `origin/main:package.json`.
 * - Otherwise, the raw `Next Release` heading label parsed from `now.md` on
 *   `origin/develop` (e.g. `beta.261` or `v3.0.0-beta.262`).
 */
export function derivePendingRelease(
  devPackageJson: string | null,
  mainPackageJson: string | null,
  devNowMd: string | null
): string | undefined {
  const devVersion = parsePackageJsonVersion(devPackageJson);
  const mainVersion = parsePackageJsonVersion(mainPackageJson);
  if (
    devVersion !== undefined &&
    mainVersion !== undefined &&
    valid(devVersion) !== null &&
    valid(mainVersion) !== null &&
    gt(devVersion, mainVersion)
  ) {
    return devVersion.startsWith('v') ? devVersion : `v${devVersion}`;
  }
  if (devNowMd !== null) {
    return parsePendingReleaseFromNowMd(devNowMd);
  }
  return undefined;
}

/** Result of classifying one advisory, carrying blocking override entries when applicable. */
export interface ScopeClassificationResult {
  scope: AdvisoryScope;
  blockingOverrides?: BlockingOverride[];
}

/**
 * Classify one raw advisory into its seven-way scope and, when the scope is
 * `override-ceiling`, return the blocking `pnpm.overrides` entries in the same
 * pass so callers do not recompute override matching. Excluded-directory
 * manifests classify `legacy-manifest` ahead of ecosystem, branch-lockfile,
 * override-ceiling, and workspace checks; non-npm advisories outside excluded
 * directories classify `transitive` here and are reported by ecosystem instead.
 *
 * When `pnpm-lock.yaml` is unreadable (`packageKeys` is empty),
 * override-ceiling relevance falls back to semver range intersection against
 * `vulnerableRange` (staying `--strict`-gating rather than falling back to
 * `direct`).
 */
export function classifyAdvisoryScope(
  raw: ScopeClassificationInput,
  directDeps: Map<string, string[]>,
  packageKeys: string[],
  branchLockfiles?: BranchLockfileKeys,
  overrides?: readonly OverrideEntry[]
): ScopeClassificationResult {
  if (isExcludedManifestPath(raw.manifestPath)) {
    return { scope: LEGACY_MANIFEST };
  }
  if (raw.ecosystem !== 'npm') {
    return { scope: 'transitive' };
  }
  if (
    branchLockfiles !== undefined &&
    isFixedOnDevelopPendingRelease(raw.package, raw.vulnerableRange, branchLockfiles)
  ) {
    return { scope: FIXED_ON_DEVELOP_PENDING_RELEASE };
  }
  const versions = collectResolvedVersions(packageKeys, raw.package);
  const vulnerableVersions = collectVulnerableVersions(versions, raw.vulnerableRange);
  if (overrides !== undefined && overrides.length > 0) {
    const blockingOverrides = findBlockingOverrides(
      {
        package: raw.package,
        vulnerableRange: raw.vulnerableRange,
        firstPatched: raw.firstPatched ?? null,
      },
      overrides,
      versions,
      vulnerableVersions
    );
    if (blockingOverrides.length > 0) {
      return { scope: OVERRIDE_CEILING, blockingOverrides };
    }
  }
  const declaredRanges = directDeps.get(raw.package);
  if (declaredRanges === undefined) {
    return { scope: 'transitive' };
  }
  if (vulnerableVersions.length === 0) {
    return { scope: 'direct' };
  }
  return {
    scope: allVulnerableVersionsAdmittedByDeclarations(vulnerableVersions, declaredRanges)
      ? DIRECT_STALE_LOCKFILE
      : DIRECT_AND_TRANSITIVE,
  };
}

/**
 * Classify one raw advisory into its seven-way scope against excluded manifest
 * paths, `origin/develop` vs `origin/main` lockfile resolution, root
 * `pnpm.overrides` ceilings, the workspace declaration map, and the resolved
 * lockfile tree. Excluded-directory manifests classify `legacy-manifest` ahead
 * of ecosystem, branch-lockfile, override-ceiling, and workspace checks;
 * non-npm advisories outside excluded directories classify `transitive` here
 * and are reported by ecosystem instead.
 *
 * When `pnpm-lock.yaml` is unreadable (`packageKeys` is empty),
 * override-ceiling relevance falls back to semver range intersection against
 * `vulnerableRange` (staying `--strict`-gating rather than falling back to
 * `direct`).
 */
export function classifyScope(
  raw: ScopeClassificationInput,
  directDeps: Map<string, string[]>,
  packageKeys: string[],
  branchLockfiles?: BranchLockfileKeys,
  overrides?: readonly OverrideEntry[]
): AdvisoryScope {
  return classifyAdvisoryScope(raw, directDeps, packageKeys, branchLockfiles, overrides).scope;
}
