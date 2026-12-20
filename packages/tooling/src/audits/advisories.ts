/**
 * Open-advisory enumeration for the release security-preflight and the weekly
 * health report.
 *
 * Reads the GitHub Dependabot *alerts* API — the same source
 * {@link collectSecuritySurface} counts — and keeps the full per-advisory
 * detail: severity, the first patched version, manifest path, and five-way
 * actionable scope: `direct`, `direct-stale-lockfile`, `transitive`,
 * `direct+transitive`, or `legacy-manifest`.
 *
 * The scope is the actionable signal. Dependabot opens PRs for direct deps
 * automatically, and `direct-stale-lockfile` means every vulnerable lockfile
 * copy satisfies at least one workspace declaration (so a normal direct bump
 * or lockfile refresh resolves all vulnerable copies; no override needed).
 * `legacy-manifest` marks alerts under an excluded directory (such as
 * `tzurot-legacy/package.json`) that root `pnpm.overrides` cannot reach — edit
 * that manifest directly. Dependabot CANNOT PR a pure `transitive` advisory
 * (it can't edit a dependency it doesn't directly control), and
 * `direct+transitive` is the case where at least one vulnerable lockfile copy
 * is not admitted by any workspace declaration (a transitive copy remains
 * outside direct control) — both of those need a manual `pnpm.overrides` bump.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { parse } from 'yaml';
import { GH_TIMEOUT_MS, describeGhFailure } from './health-extras.js';
import {
  type AdvisoryScope,
  DIRECT_AND_TRANSITIVE,
  DIRECT_STALE_LOCKFILE,
  LEGACY_MANIFEST,
  classifyScope,
  isExcludedDir,
} from './advisories-scope.js';

/** One open Dependabot advisory, enriched with its five-way actionable scope. */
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
   * Five-way actionable scope:
   * - `legacy-manifest`: alert manifest sits under an excluded directory (e.g.
   *   `tzurot-legacy/package.json`) — edit that manifest directly; root
   *   `pnpm.overrides` cannot reach it.
   * - `direct`: npm dep declared in the workspace, and no resolved lockfile
   *   version falls in the vulnerable range — Dependabot can PR it.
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

/** Merge one package.json dependency block into the workspace declaration map. */
function addDependencyBlock(
  deps: Map<string, string[]>,
  block: Record<string, unknown> | undefined
): void {
  if (block === undefined) {
    return;
  }
  for (const [name, range] of Object.entries(block)) {
    const ranges = deps.get(name) ?? [];
    if (typeof range === 'string') {
      ranges.push(range);
    }
    deps.set(name, ranges);
  }
}

/**
 * Collect every dependency name and its declared version ranges across all
 * workspace package.json files. The declaration map records dependency KEYS,
 * not resolved package names — a package.json-level npm alias
 * (`"foo": "npm:realname@^1"`) is recorded under `foo`, so an advisory against
 * `realname` classifies `transitive` even though the alias pins it directly.
 */
function collectDirectDependencies(rootDir: string): Map<string, string[]> {
  const deps = new Map<string, string[]>();
  for (const file of findPackageJsonFiles(rootDir)) {
    let pkg: {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      peerDependencies?: Record<string, unknown>;
      optionalDependencies?: Record<string, unknown>;
    };
    try {
      pkg = JSON.parse(readFileSync(file, 'utf-8')) as typeof pkg;
    } catch {
      // A malformed/unreadable package.json (mid-merge-conflict, a WIP file, a
      // permission hiccup) contributes no dep entries — skip it rather than let
      // the throw discard the already-fetched advisory list (fail visible-not-blank).
      continue;
    }
    for (const block of [
      pkg.dependencies,
      pkg.devDependencies,
      pkg.peerDependencies,
      pkg.optionalDependencies,
    ]) {
      addDependencyBlock(deps, block);
    }
  }
  return deps;
}

/** Recursively find package.json files under the monorepo, skipping excluded dirs. */
function findPackageJsonFiles(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // unreadable dir — skip, never throw the whole collection
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      if (entry === 'package.json') {
        results.push(full);
        continue;
      }
      if (isExcludedDir(entry)) {
        continue;
      }
      let isDirectory: boolean;
      try {
        isDirectory = statSync(full).isDirectory();
      } catch {
        continue; // dangling symlink / race — skip this entry, don't mask the report
      }
      if (isDirectory) {
        walk(full);
      }
    }
  };
  walk(rootDir);
  return results;
}

/**
 * Read the `packages:` map of `pnpm-lock.yaml` and return the resolved
 * version keys, once per {@link collectOpenAdvisories} call — every advisory
 * looks up its versions from this same list rather than re-reading the file.
 *
 * Fail-soft by design: an unreadable or unparseable lockfile (a WIP file, a
 * merge-conflict marker) must not abort the whole advisory report — it simply
 * contributes no version keys, the same "fail visible-not-blank" contract
 * {@link collectDirectDependencies} already applies to package.json reads
 * (pinned by "classifies direct, without throwing, when the package is
 * declared but the lockfile read throws").
 */
function readLockfilePackageKeys(rootDir: string): string[] {
  try {
    const content = readFileSync(join(rootDir, 'pnpm-lock.yaml'), 'utf-8');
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
 * Enumerate open Dependabot advisories, enriched with their five-way actionable
 * scope. Never throws — the alerts API is unreadable under the Actions token
 * (no workflow scope grants the Dependabot-alerts read; `security-events` is
 * code and secret scanning only) and in local checkouts without `gh` auth, and
 * the caller (health report, preflight) must degrade rather than break.
 */
export function collectOpenAdvisories(rootDir: string): AdvisorySurface {
  try {
    const ndjson = fetchOpenAlertsNdjson();
    const directDeps = collectDirectDependencies(rootDir);
    const packageKeys = readLockfilePackageKeys(rootDir);
    const advisories = parseAlertNdjson(ndjson)
      .map(raw => {
        const enriched: Advisory = {
          package: raw.package,
          ecosystem: raw.ecosystem,
          severity: raw.severity,
          vulnerableRange: raw.vulnerableRange,
          firstPatched: raw.firstPatched,
          ghsaId: raw.ghsaId,
          scope: classifyScope(raw, directDeps, packageKeys),
        };
        if (typeof raw.manifestPath === 'string' && raw.manifestPath.length > 0) {
          enriched.manifestPath = raw.manifestPath;
        }
        return enriched;
      })
      .sort(compareAdvisories);
    return { available: true, advisories };
  } catch (error) {
    // Fetch failure, a malformed response line, or an unreadable workspace all
    // degrade to unavailable — the contract is "never throws," so the health
    // report and preflight surface a reason instead of crashing.
    return { available: false, reason: describeGhFailure(error) };
  }
}

/** Sort critical→low, then alphabetically by package for a stable report. */
function compareAdvisories(a: Advisory, b: Advisory): number {
  const rankA = SEVERITY_RANK[a.severity.toLowerCase()] ?? 99;
  const rankB = SEVERITY_RANK[b.severity.toLowerCase()] ?? 99;
  return rankA !== rankB ? rankA - rankB : a.package.localeCompare(b.package);
}

/**
 * The one-line action a maintainer should take for an advisory. Excluded
 * manifests (`legacy-manifest`) must be edited directly regardless of
 * ecosystem; for workspace npm advisories, `direct` defers to Dependabot,
 * `direct-stale-lockfile` needs a normal direct bump or lockfile refresh, and
 * `transitive` / `direct+transitive` need a manual `pnpm.overrides` bump.
 * Non-npm workspace advisories get a generic pointer without `pnpm.overrides`.
 */
export function recommendedAction(advisory: Advisory): string {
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
  if (advisory.scope === 'direct') {
    return `Dependabot PR expected (bump to >=${advisory.firstPatched})`;
  }
  if (advisory.scope === DIRECT_STALE_LOCKFILE) {
    return `Normal bump to >=${advisory.firstPatched} (direct declaration still admits a vulnerable version; bump declaration or refresh lockfile) — override not needed`;
  }
  if (advisory.scope === DIRECT_AND_TRANSITIVE) {
    return `Manual override needed (>=${advisory.firstPatched}) — direct deps are patched but a transitive copy still resolves vulnerable`;
  }
  return `Manual override needed (>=${advisory.firstPatched}) — transitive, Dependabot can't PR`;
}

/**
 * Whether `--strict` should fail: a high/critical advisory that HAS a published
 * fix (i.e. is actionable). Fix-unavailable advisories never fail the gate —
 * failing on something with no available fix is unactionable red that trains
 * maintainers to ignore the check.
 */
const STRICT_FAIL_SEVERITIES = new Set(['high', 'critical']);
export function hasActionableStrictAdvisory(advisories: Advisory[]): boolean {
  return advisories.some(
    a => a.firstPatched !== null && STRICT_FAIL_SEVERITIES.has(a.severity.toLowerCase())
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

/** Render the human-readable advisory report (degradation-aware). */
export function formatAdvisoriesReport(surface: AdvisorySurface): string {
  if (!surface.available) {
    return `⚠️  Dependabot advisories: unavailable (${surface.reason})`;
  }
  if (surface.advisories.length === 0) {
    return '✅ No open Dependabot advisories.';
  }
  const count = surface.advisories.length;
  const lines: string[] = [`⚠️  ${count} open Dependabot advisor${count === 1 ? 'y' : 'ies'}:`, ''];
  for (const a of surface.advisories) {
    // Excluded manifests report `legacy-manifest` across all ecosystems;
    // workspace npm advisories report their npm scope and non-npm advisories
    // are labeled by ecosystem.
    const scope =
      a.scope === LEGACY_MANIFEST ? a.scope : a.ecosystem === 'npm' ? a.scope : a.ecosystem;
    lines.push(`  ${severityBadge(a.severity)} ${chalk.bold(a.package)}  (${scope})  ${a.ghsaId}`);
    lines.push(`      vulnerable: ${a.vulnerableRange}`);
    lines.push(`      ${recommendedAction(a)}`);
    lines.push('');
  }
  // Only workspace `transitive` and `direct+transitive` npm advisories need a
  // manual pnpm.overrides bump — `direct`, `direct-stale-lockfile`, and
  // `legacy-manifest` are handled without overrides.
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
          `pnpm.overrides bump (Dependabot can't PR a transitive-only advisory, or one whose direct declarations are already patched).`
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
