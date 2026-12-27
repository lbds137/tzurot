/**
 * Open-advisory enumeration for the release security-preflight and the weekly
 * health report.
 *
 * Reads the GitHub Dependabot *alerts* API — the same source
 * {@link collectSecuritySurface} counts — and keeps the full per-advisory
 * detail: severity, the first patched version, manifest path, and seven-way
 * actionable scope: `direct`, `direct-stale-lockfile`, `transitive`,
 * `direct+transitive`, `override-ceiling`, `legacy-manifest`, or
 * `fixed-on-develop-pending-release`.
 *
 * The scope is the actionable signal. `fixed-on-develop-pending-release` marks
 * workspace npm alerts that resolve vulnerable in `origin/main`'s lockfile but
 * have no vulnerable copy in `origin/develop`'s lockfile — already fixed on
 * `develop` and closing once merged to `main` (excluded from `--strict`).
 * `override-ceiling` marks workspace npm alerts whose `firstPatched` version
 * crosses an upper-bound ceiling in root `package.json`'s `pnpm.overrides` —
 * `pnpm install` stays pinned below the fix until that cap is manually raised.
 * Dependabot opens PRs for `direct` deps automatically (including unparseable
 * ranges, which fall back to name-based `direct` so they remain `--strict`-
 * gating), and `direct-stale-lockfile` means every vulnerable lockfile copy
 * satisfies at least one workspace declaration (so a normal direct bump or
 * lockfile refresh resolves all vulnerable copies; no override needed).
 * `legacy-manifest` marks alerts under an excluded directory (such as
 * `tzurot-legacy/package.json`) that root `pnpm.overrides` cannot reach — edit
 * that manifest directly. Dependabot CANNOT PR a pure `transitive` advisory
 * (it can't edit a dependency it doesn't directly control), and
 * `direct+transitive` is the case where at least one vulnerable lockfile copy
 * is not admitted by any workspace declaration (a transitive copy remains
 * outside direct control) — both of those need a manual `pnpm.overrides` bump.
 */

import { execFileSync } from 'node:child_process';
import chalk from 'chalk';
import { PLANNING_DIR } from '../dev/boardPaths.js';
import { GH_TIMEOUT_MS, describeGhFailure } from './health-extras.js';
import { type BlockingOverride, findBlockingOverrides } from './advisories-overrides.js';
import {
  type AdvisoryScope,
  type BranchLockfileKeys,
  DIRECT_AND_TRANSITIVE,
  DIRECT_STALE_LOCKFILE,
  FIXED_ON_DEVELOP_PENDING_RELEASE,
  LEGACY_MANIFEST,
  OVERRIDE_CEILING,
  classifyScope,
  collectResolvedVersions,
  collectVulnerableVersions,
  derivePendingRelease,
  isExcludedManifestPath,
  parseLockfilePackageKeys,
} from './advisories-scope.js';
import {
  collectDirectDependencies,
  readLockfilePackageKeys,
  readRootPnpmOverrides,
} from './advisories-workspace.js';

/** One open Dependabot advisory, enriched with its seven-way actionable scope. */
export interface Advisory {
  /** Vulnerable package name (e.g. `protobufjs`). */
  package: string;
  /**
   * Dependabot ecosystem: `npm` | `pip` | `actions` | … The alerts API returns
   * advisories for EVERY ecosystem GitHub scans (this repo has a Python service
   * and github-actions deps), so the npm-specific classification below is gated
   * on this — a pip advisory must not get "needs a pnpm.overrides bump."
   */
  ecosystem: string;
  /**
   * Alerts-API severity: `low` | `medium` | `high` | `critical`. `moderate`
   * (npm-audit / GHSA vocabulary) is ranked defensively but the alerts API
   * emits `medium`, so it should not occur from this source.
   */
  severity: string;
  /** The advisory's vulnerable version range (e.g. `>= 7.5.0, <= 7.6.4`). */
  vulnerableRange: string;
  /** First patched version, or `null` when no fix has been published yet. */
  firstPatched: string | null;
  /** GHSA identifier (e.g. `GHSA-v422-hmwv-36x6`). */
  ghsaId: string;
  /** Manifest path reported by Dependabot (omitted when null or empty). */
  manifestPath?: string;
  /**
   * Pending release name when `scope` is `fixed-on-develop-pending-release`
   * and derivable from `origin/develop` metadata (omitted otherwise). Either a
   * `v`-prefixed semver from bumped `origin/develop:package.json` (e.g.
   * `v3.0.0-beta.261`) or the raw `Next Release` heading label from `now.md`
   * (e.g. `beta.261` or `v3.0.0-beta.262`).
   */
  pendingRelease?: string;
  /**
   * Root `pnpm.overrides` entries whose upper bound blocks `firstPatched`.
   * Populated when `scope` is `override-ceiling` and omitted otherwise.
   */
  blockingOverrides?: BlockingOverride[];
  /**
   * Seven-way actionable scope:
   * - `legacy-manifest`: alert manifest sits under an excluded directory (e.g.
   *   `tzurot-legacy/package.json`) — edit that manifest directly; root
   *   `pnpm.overrides` cannot reach it.
   * - `fixed-on-develop-pending-release`: workspace npm alert vulnerable in
   *   `origin/main`'s lockfile with no vulnerable copy in `origin/develop`'s
   *   lockfile — already fixed on `develop`, closes once merged to `main`, and
   *   excluded from `--strict`.
   * - `override-ceiling`: workspace npm alert whose `firstPatched` version
   *   crosses an upper-bound ceiling in root `package.json`'s `pnpm.overrides`
   *   — `pnpm install` stays pinned below the fix until the cap is manually
   *   raised.
   * - `direct`: npm dep declared in the workspace, and no resolved lockfile
   *   version falls in the vulnerable range (or the vulnerable range does not
   *   parse — deliberate fallback so the alert stays open and `--strict`-gating
   *   without claiming a transitive copy) — Dependabot can PR it.
   * - `direct-stale-lockfile`: npm dep declared in the workspace where every
   *   vulnerable lockfile copy satisfies at least one workspace declaration —
   *   normal direct bump / lockfile refresh resolves all vulnerable copies; no
   *   override needed.
   * - `direct+transitive`: npm dep declared in the workspace where at least one
   *   vulnerable lockfile copy is not admitted by any workspace declaration — a
   *   transitive copy remains outside direct control; needs a manual
   *   `pnpm.overrides` bump.
   * - `transitive`: npm dep not declared in any workspace manifest (needs a
   *   manual `pnpm.overrides` bump), or non-npm ecosystem outside excluded
   *   directories (reported by {@link ecosystem} instead).
   */
  scope: AdvisoryScope;
}

/** Per-call availability: the alerts API is legitimately unreadable in some environments. */
export type AdvisorySurface =
  { available: true; advisories: Advisory[] } | { available: false; reason: string };

/** Shape emitted by the `gh api ... --jq` projection below, before enrichment. */
interface RawAdvisory {
  package: string;
  ecosystem: string;
  severity: string;
  vulnerableRange: string;
  firstPatched: string | null;
  ghsaId: string;
  manifestPath?: string | null;
}

/** Severity rank for descending sort — unknown labels sort last. */
const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  moderate: 2,
  low: 3,
};

/**
 * Fetch open Dependabot alerts as newline-delimited JSON objects.
 *
 * `--paginate` with a streaming `.[]` jq projection yields one JSON object per
 * line across all pages (a wrapping `[...]` projection would emit one array
 * per page — invalid as a single document). Kept separate from the parse so a
 * test can mock `execFileSync` and exercise the mapping.
 */
function fetchOpenAlertsNdjson(): string {
  return execFileSync(
    'gh',
    [
      'api',
      'repos/{owner}/{repo}/dependabot/alerts',
      '--paginate',
      '--jq',
      '.[] | select(.state=="open") | {' +
        'package: .dependency.package.name, ' +
        'ecosystem: .dependency.package.ecosystem, ' +
        'manifestPath: .dependency.manifest_path, ' +
        'severity: .security_advisory.severity, ' +
        'vulnerableRange: .security_vulnerability.vulnerable_version_range, ' +
        'firstPatched: .security_vulnerability.first_patched_version.identifier, ' +
        'ghsaId: .security_advisory.ghsa_id}',
    ],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GH_TIMEOUT_MS }
  );
}

/**
 * Narrow an unknown parsed line to a well-formed raw advisory. Every required
 * field and optional `manifestPath` is checked: a partially-shaped or
 * wrong-typed line would otherwise flow through as `undefined` or leak invalid
 * types. Dropping it entirely matches the "a malformed line must not poison
 * the report" contract.
 */
function isRawAdvisory(value: unknown): value is RawAdvisory {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.package === 'string' &&
    typeof candidate.ecosystem === 'string' &&
    typeof candidate.severity === 'string' &&
    typeof candidate.vulnerableRange === 'string' &&
    (typeof candidate.firstPatched === 'string' || candidate.firstPatched === null) &&
    typeof candidate.ghsaId === 'string' &&
    (candidate.manifestPath === undefined ||
      candidate.manifestPath === null ||
      typeof candidate.manifestPath === 'string')
  );
}

/**
 * Parse the NDJSON stream into raw advisories, skipping blank lines and any
 * line that doesn't shape up as an advisory. Malformed entries are dropped
 * rather than propagated — a single odd line must not poison the whole report.
 */
function parseAlertNdjson(ndjson: string): RawAdvisory[] {
  const advisories: RawAdvisory[] = [];
  for (const line of ndjson.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // A non-JSON line (a stray gh warning on stdout, a truncated page) drops
      // just that line — a single odd line must not poison the whole report.
      continue;
    }
    if (isRawAdvisory(parsed)) {
      advisories.push(parsed);
    }
  }
  return advisories;
}

const GIT_SHOW_TIMEOUT_MS = 10_000;
const GIT_SHOW_MAX_BUFFER = 10 * 1024 * 1024;

/** Bounded fail-soft reader for a file at a git ref (`<ref>:<path>`). */
function readGitRefFile(rootDir: string, refSpec: string): string | null {
  try {
    return execFileSync('git', ['-C', rootDir, 'show', refSpec], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_SHOW_TIMEOUT_MS,
      maxBuffer: GIT_SHOW_MAX_BUFFER,
    });
  } catch {
    return null;
  }
}

/**
 * Read `origin/develop:pnpm-lock.yaml` and `origin/main:pnpm-lock.yaml` so
 * workspace npm alerts already fixed on `develop` can be labeled pending
 * release. Fails soft to `undefined` when either ref is unavailable or empty.
 */
function readBranchLockfiles(rootDir: string): BranchLockfileKeys | undefined {
  const developRaw = readGitRefFile(rootDir, 'origin/develop:pnpm-lock.yaml');
  const mainRaw = readGitRefFile(rootDir, 'origin/main:pnpm-lock.yaml');
  if (developRaw === null || mainRaw === null) {
    return undefined;
  }
  const developPackageKeys = parseLockfilePackageKeys(developRaw);
  const mainPackageKeys = parseLockfilePackageKeys(mainRaw);
  return developPackageKeys.length > 0 && mainPackageKeys.length > 0
    ? { developPackageKeys, mainPackageKeys }
    : undefined;
}

/**
 * Enumerate open Dependabot advisories, enriched with their seven-way
 * actionable scope. Never throws — the alerts API is unreadable under the
 * Actions token (no workflow scope grants the Dependabot-alerts read;
 * `security-events` is code and secret scanning only) and in local checkouts
 * without `gh` auth, and the caller (health report, preflight) must degrade
 * rather than break.
 */
export function collectOpenAdvisories(rootDir: string): AdvisorySurface {
  try {
    const ndjson = fetchOpenAlertsNdjson();
    const rawAdvisories = parseAlertNdjson(ndjson);
    if (rawAdvisories.length === 0) {
      return { available: true, advisories: [] };
    }
    const directDeps = collectDirectDependencies(rootDir);
    const packageKeys = readLockfilePackageKeys(rootDir);
    const overrides = readRootPnpmOverrides(rootDir);
    const needsBranchCheck = rawAdvisories.some(
      raw => raw.ecosystem === 'npm' && !isExcludedManifestPath(raw.manifestPath)
    );
    const branchLockfiles = needsBranchCheck ? readBranchLockfiles(rootDir) : undefined;
    const advisories = rawAdvisories.map(raw => {
      const scope = classifyScope(raw, directDeps, packageKeys, branchLockfiles, overrides);
      const enriched: Advisory = {
        package: raw.package,
        ecosystem: raw.ecosystem,
        severity: raw.severity,
        vulnerableRange: raw.vulnerableRange,
        firstPatched: raw.firstPatched,
        ghsaId: raw.ghsaId,
        scope,
      };
      if (typeof raw.manifestPath === 'string' && raw.manifestPath.length > 0) {
        enriched.manifestPath = raw.manifestPath;
      }
      if (scope === OVERRIDE_CEILING) {
        const versions = collectResolvedVersions(packageKeys, raw.package);
        const vulnerableVersions = collectVulnerableVersions(versions, raw.vulnerableRange);
        enriched.blockingOverrides = findBlockingOverrides(
          raw,
          overrides,
          versions,
          vulnerableVersions
        );
      }
      return enriched;
    });
    if (advisories.some(a => a.scope === FIXED_ON_DEVELOP_PENDING_RELEASE)) {
      const pendingRelease = derivePendingRelease(
        readGitRefFile(rootDir, 'origin/develop:package.json'),
        readGitRefFile(rootDir, 'origin/main:package.json'),
        // Either place the file can be on the ref. `??` falls through on a
        // failed read only, so an empty file at the first place still counts.
        readGitRefFile(rootDir, `origin/develop:${PLANNING_DIR}/now.md`) ??
          readGitRefFile(rootDir, 'origin/develop:backlog/now.md')
      );
      for (const advisory of advisories) {
        if (pendingRelease !== undefined && advisory.scope === FIXED_ON_DEVELOP_PENDING_RELEASE) {
          advisory.pendingRelease = pendingRelease;
        }
      }
    }
    advisories.sort(compareAdvisories);
    return { available: true, advisories };
  } catch (error) {
    // Fetch failure, a malformed response line, or an unreadable workspace all
    // degrade to unavailable — the contract is "never throws," so the health
    // report and preflight surface a reason instead of crashing.
    return { available: false, reason: describeGhFailure(error) };
  }
}

/** Sort actionable advisories before pending-release, then critical→low, then package name. */
function compareAdvisories(a: Advisory, b: Advisory): number {
  const pendingA = a.scope === FIXED_ON_DEVELOP_PENDING_RELEASE ? 1 : 0;
  const pendingB = b.scope === FIXED_ON_DEVELOP_PENDING_RELEASE ? 1 : 0;
  if (pendingA !== pendingB) {
    return pendingA - pendingB;
  }
  const rankA = SEVERITY_RANK[a.severity.toLowerCase()] ?? 99;
  const rankB = SEVERITY_RANK[b.severity.toLowerCase()] ?? 99;
  return rankA !== rankB ? rankA - rankB : a.package.localeCompare(b.package);
}

/**
 * The one-line action a maintainer should take for an advisory. Advisories
 * already fixed on `develop` (`fixed-on-develop-pending-release`) report their
 * pending-release notice ahead of `firstPatched === null` (removing an unfixed
 * package on `develop` still resolves it). Excluded manifests
 * (`legacy-manifest`) must be edited directly regardless of ecosystem; for
 * workspace npm advisories, `override-ceiling` requires raising the blocking
 * `pnpm.overrides` upper bound after reviewing breaking changes, `direct`
 * defers to Dependabot, `direct-stale-lockfile` needs a normal direct bump or
 * lockfile refresh, and `transitive` / `direct+transitive` need a manual
 * `pnpm.overrides` bump. Non-npm workspace advisories get a generic pointer
 * without `pnpm.overrides`.
 */
export function recommendedAction(advisory: Advisory): string {
  if (advisory.scope === FIXED_ON_DEVELOP_PENDING_RELEASE) {
    return advisory.pendingRelease !== undefined
      ? `Fixed on develop — pending release (${advisory.pendingRelease}); alert closes once merged to main`
      : 'Fixed on develop — pending next release; alert closes once merged to main';
  }
  if (advisory.firstPatched === null) {
    return 'No fix published yet — track the upstream advisory';
  }
  if (advisory.scope === LEGACY_MANIFEST) {
    const manifest = advisory.manifestPath ?? 'the excluded manifest';
    if (advisory.ecosystem === 'npm') {
      return `Edit ${manifest} range (>=${advisory.firstPatched}) — excluded from workspace; pnpm.overrides cannot reach it`;
    }
    return `Edit ${manifest} (>=${advisory.firstPatched}) — excluded from workspace`;
  }
  if (advisory.ecosystem !== 'npm') {
    return `Fix available (>=${advisory.firstPatched}) — update via the ${advisory.ecosystem} manifest`;
  }
  if (advisory.scope === OVERRIDE_CEILING) {
    const entries =
      advisory.blockingOverrides !== undefined && advisory.blockingOverrides.length > 0
        ? advisory.blockingOverrides.map(o => `${o.key}: "${o.range}"`).join(', ')
        : 'root pnpm.overrides';
    return `Raise override ceiling to allow >=${advisory.firstPatched} (blocked by ${entries}; review breaking changes before raising the cap)`;
  }
  if (advisory.scope === 'direct') {
    return `Dependabot PR expected (bump to >=${advisory.firstPatched})`;
  }
  if (advisory.scope === DIRECT_STALE_LOCKFILE) {
    return `Normal bump to >=${advisory.firstPatched} (direct declaration still admits a vulnerable version; bump declaration or refresh lockfile, then re-run security:advisories to confirm) — override not needed`;
  }
  if (advisory.scope === DIRECT_AND_TRANSITIVE) {
    return `Manual override needed (>=${advisory.firstPatched}) — a vulnerable copy resolves outside workspace declarations (and bump any direct declaration that still admits a vulnerable version)`;
  }
  return `Manual override needed (>=${advisory.firstPatched}) — transitive, Dependabot can't PR`;
}

/**
 * Whether `--strict` should fail: an actionable high/critical advisory that
 * HAS a published fix and is NOT already fixed on `develop`. Fix-unavailable
 * and pending-release advisories never fail the gate.
 */
const STRICT_FAIL_SEVERITIES = new Set(['high', 'critical']);
export function hasActionableStrictAdvisory(advisories: Advisory[]): boolean {
  return advisories.some(
    a =>
      a.scope !== FIXED_ON_DEVELOP_PENDING_RELEASE &&
      a.firstPatched !== null &&
      STRICT_FAIL_SEVERITIES.has(a.severity.toLowerCase())
  );
}

/** Colorize a severity label for the terminal report. */
function severityBadge(severity: string): string {
  const label = severity.toUpperCase().padEnd(8);
  switch (severity.toLowerCase()) {
    case 'critical':
      // Same width as the other badges (no extra leading space) so the column aligns.
      return chalk.bgRed.white(label);
    case 'high':
      return chalk.red(label);
    case 'medium':
    case 'moderate':
      return chalk.yellow(label);
    default:
      return chalk.gray(label);
  }
}

/** Build the summary header line for the terminal advisory report. */
function formatReportHeader(actionableCount: number, pendingCount: number): string {
  if (pendingCount === 0) {
    return `⚠️  ${actionableCount} open Dependabot advisor${actionableCount === 1 ? 'y' : 'ies'}:`;
  }
  if (actionableCount === 0) {
    return `ℹ️  0 actionable open Dependabot advisories (${pendingCount} fixed on develop, pending release):`;
  }
  return `⚠️  ${actionableCount} open Dependabot advisor${actionableCount === 1 ? 'y' : 'ies'} (+ ${pendingCount} fixed on develop, pending release):`;
}

/** Render the human-readable advisory report (degradation-aware). */
export function formatAdvisoriesReport(surface: AdvisorySurface): string {
  if (!surface.available) {
    return `⚠️  Dependabot advisories: unavailable (${surface.reason})`;
  }
  if (surface.advisories.length === 0) {
    return '✅ No open Dependabot advisories.';
  }
  const pendingCount = surface.advisories.filter(
    a => a.scope === FIXED_ON_DEVELOP_PENDING_RELEASE
  ).length;
  const actionableCount = surface.advisories.length - pendingCount;
  const lines: string[] = [formatReportHeader(actionableCount, pendingCount), ''];
  for (const a of surface.advisories) {
    if (a.scope === FIXED_ON_DEVELOP_PENDING_RELEASE) {
      lines.push(
        `  ${chalk.cyan('PENDING'.padEnd(8))} ${chalk.bold(a.package)}  (${a.scope})  ${a.ghsaId}`,
        `      vulnerable: ${a.vulnerableRange}  (open on main as ${a.severity.toUpperCase()})`,
        `      ${recommendedAction(a)}`,
        ''
      );
      continue;
    }
    // Excluded manifests report `legacy-manifest` across all ecosystems;
    // workspace npm advisories report their npm scope and non-npm advisories
    // are labeled by ecosystem.
    const scope = a.scope === LEGACY_MANIFEST || a.ecosystem === 'npm' ? a.scope : a.ecosystem;
    lines.push(
      `  ${severityBadge(a.severity)} ${chalk.bold(a.package)}  (${scope})  ${a.ghsaId}`,
      `      vulnerable: ${a.vulnerableRange}`,
      `      ${recommendedAction(a)}`,
      ''
    );
  }
  // Only workspace `transitive` and `direct+transitive` npm advisories need a
  // manual pnpm.overrides bump — `direct`, `direct-stale-lockfile`,
  // `legacy-manifest`, and `fixed-on-develop-pending-release` are handled
  // without overrides, and `override-ceiling` has its own summary line below.
  const needsOverride = surface.advisories.filter(
    a =>
      a.ecosystem === 'npm' &&
      (a.scope === 'transitive' || a.scope === DIRECT_AND_TRANSITIVE) &&
      a.firstPatched !== null
  ).length;
  if (needsOverride > 0) {
    lines.push(
      chalk.dim(
        `${needsOverride} npm advisor${needsOverride === 1 ? 'y needs' : 'ies need'} a manual ` +
          `pnpm.overrides bump (Dependabot can't PR a transitive-only advisory, or one where a vulnerable copy resolves outside workspace declarations).`
      )
    );
  }
  const crossesCeiling = surface.advisories.filter(
    a => a.ecosystem === 'npm' && a.scope === OVERRIDE_CEILING && a.firstPatched !== null
  ).length;
  if (crossesCeiling > 0) {
    lines.push(
      chalk.dim(
        `${crossesCeiling} npm advisor${crossesCeiling === 1 ? 'y crosses' : 'ies cross'} a pnpm.overrides ceiling ` +
          `(pnpm install stays pinned below the fix until the cap is raised).`
      )
    );
  }
  return lines.join('\n').trimEnd();
}

interface AdvisoriesCommandOptions {
  json?: boolean;
  strict?: boolean;
  rootDir?: string;
}

/**
 * `security:advisories` entry point. Prints the report (or JSON), and under
 * `--strict` sets a nonzero exit code ONLY for actionable high/critical
 * advisories while the API is available — it fails open on an unreadable API
 * (CI without alerts scope) rather than blocking on a query it can't run.
 */
export function runAdvisoriesCommand(options: AdvisoriesCommandOptions = {}): void {
  const surface = collectOpenAdvisories(options.rootDir ?? process.cwd());
  if (options.json === true) {
    console.log(JSON.stringify(surface, null, 2));
  } else {
    console.log(formatAdvisoriesReport(surface));
  }
  if (
    options.strict === true &&
    surface.available &&
    hasActionableStrictAdvisory(surface.advisories)
  ) {
    process.exitCode = 1;
  }
}
