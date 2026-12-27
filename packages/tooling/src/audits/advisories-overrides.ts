/**
 * Pure helpers for parsing root `package.json` `pnpm.overrides` entries and
 * detecting when a Dependabot advisory's `firstPatched` version crosses an
 * override upper-bound ceiling.
 */

import { gtr, intersects, satisfies, valid, validRange } from 'semver';

/** One parsed `pnpm.overrides` entry with a valid semver target range. */
export interface OverrideEntry {
  /** Original key in `pnpm.overrides` (e.g. `protobufjs@<7.6.5` or `undici`). */
  key: string;
  /** Target npm package name (scoped or unscoped). */
  packageName: string;
  /** Optional version selector on the override key (e.g. `<7.6.5`). */
  selectorRange?: string;
  /** Trimmed semver range assigned by the override (e.g. `>=7.6.5 <8.0.0`). */
  targetRange: string;
}

/** Minimal override descriptor surfaced on an `override-ceiling` advisory. */
export interface BlockingOverride {
  /** Original key in root `pnpm.overrides`. */
  key: string;
  /** Target semver range whose upper bound blocks `firstPatched`. */
  range: string;
}

const VALID_PACKAGE_NAME_RE = /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/;
const NON_PARENT_PREV_CHARS = new Set(['', '@', '<', '>', '|']);
const SELECTOR_PREFIX_END_CHARS = new Set(['', '@', '|', '<']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findLastParentSeparator(key: string): number {
  for (let i = key.length - 1; i >= 0; i--) {
    if (key[i] !== '>') {
      continue;
    }
    const prev = i > 0 ? (key[i - 1] ?? '') : '';
    const next = i + 1 < key.length ? (key[i + 1] ?? '') : '';
    if (next === '=' || NON_PARENT_PREV_CHARS.has(prev)) {
      continue;
    }
    if (/\s/.test(prev)) {
      const prefix = key.slice(0, i).trimEnd();
      const suffix = key.slice(i + 1).trimStart();
      const lastPrefixChar = prefix.at(-1) ?? '';
      if (
        SELECTOR_PREFIX_END_CHARS.has(lastPrefixChar) ||
        suffix.startsWith('=') ||
        /^\d/.test(suffix)
      ) {
        continue;
      }
    }
    return i;
  }
  return -1;
}

/**
 * Parse a `pnpm.overrides` key into its target `packageName` and optional
 * `selectorRange`. Parent-scoped selectors (e.g. `parent>pkg@<2.0.0` or
 * `@scope/parent>@scope/pkg@>=1.0.0 <2.0.0`) inspect the final parent `>`
 * separator while ignoring `>` inside semver selectors (`>=`, `>`). Parsed
 * package names must match {@link VALID_PACKAGE_NAME_RE}.
 */
export function parseOverrideKey(
  key: string
): { packageName: string; selectorRange?: string } | null {
  const sep = findLastParentSeparator(key);
  const segment = (sep === -1 ? key : key.slice(sep + 1)).trim();
  if (segment.length === 0) {
    return null;
  }

  let at: number;
  if (segment.startsWith('@')) {
    const slashIndex = segment.indexOf('/');
    if (slashIndex === -1 || slashIndex === segment.length - 1) {
      return null;
    }
    at = segment.indexOf('@', slashIndex + 1);
    if (at === slashIndex + 1) {
      return null;
    }
  } else {
    at = segment.indexOf('@');
  }

  if (at === -1) {
    return VALID_PACKAGE_NAME_RE.test(segment) ? { packageName: segment } : null;
  }

  const packageName = segment.slice(0, at);
  const selectorRange = segment.slice(at + 1).trim();
  if (
    packageName.length === 0 ||
    selectorRange.length === 0 ||
    !VALID_PACKAGE_NAME_RE.test(packageName)
  ) {
    return null;
  }
  return { packageName, selectorRange };
}

/**
 * Parse `pnpm.overrides` from raw root `package.json` JSON text. Skips
 * reference overrides (`$pkg`), non-string/empty values, invalid semver target
 * ranges, and malformed keys; fails soft to `[]` on invalid JSON or missing
 * sections.
 */
export function parsePnpmOverrides(rawPackageJson: string): OverrideEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPackageJson);
  } catch {
    return [];
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.pnpm)) {
    return [];
  }
  const overrides = parsed.pnpm.overrides;
  if (!isPlainObject(overrides)) {
    return [];
  }

  const entries: OverrideEntry[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value !== 'string') {
      continue;
    }
    const targetRange = value.trim();
    if (targetRange.length === 0 || targetRange.startsWith('$')) {
      continue;
    }
    if (validRange(targetRange) === null) {
      continue;
    }
    const parsedKey = parseOverrideKey(key);
    if (parsedKey === null) {
      continue;
    }
    const entry: OverrideEntry = {
      key,
      packageName: parsedKey.packageName,
      targetRange,
    };
    if (parsedKey.selectorRange !== undefined) {
      entry.selectorRange = parsedKey.selectorRange;
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * Check whether an override entry applies to the advisory's vulnerable copies
 * (preventing an unrelated major-line override from blocking a different major
 * line's advisory).
 *
 * When the lockfile resolves vulnerable versions, a version-selected override
 * is relevant when at least one vulnerable version satisfies its `targetRange`
 * or `selectorRange`, and an unqualified override (`selectorRange ===
 * undefined`) applies to every resolved copy of that package. When no lockfile
 * versions are available, relevance falls back to semver range intersection
 * against the advisory's `vulnerableRange` (failing closed if `vulnerableRange`
 * does not parse).
 */
function isOverrideRelevant(
  entry: OverrideEntry,
  vulnerableVersions: readonly string[],
  normalizedVuln: string,
  hasValidVulnRange: boolean
): boolean {
  const selector = entry.selectorRange;
  const hasValidSelector = selector !== undefined && validRange(selector) !== null;

  if (vulnerableVersions.length > 0) {
    return vulnerableVersions.some(
      version =>
        satisfies(version, entry.targetRange, { includePrerelease: true }) ||
        selector === undefined ||
        (hasValidSelector && satisfies(version, selector, { includePrerelease: true }))
    );
  }

  if (!hasValidVulnRange) {
    return false;
  }
  return (
    intersects(entry.targetRange, normalizedVuln, { includePrerelease: true }) ||
    (hasValidSelector && intersects(selector, normalizedVuln, { includePrerelease: true }))
  );
}

/**
 * Return every `pnpm.overrides` entry whose upper bound blocks an advisory's
 * `firstPatched` version while applying to the advisory's vulnerable versions.
 *
 * Calls `gtr(firstPatched, entry.targetRange)` with default options (without
 * `includePrerelease`) so a prerelease fix above an exclusive upper bound
 * (such as `8.0.0-alpha.1` against `>=7.6.5 <8.0.0`) still registers as
 * crossing the ceiling; passing `includePrerelease: true` to `gtr` would treat
 * `8.0.0-alpha.1` as not greater than `<8.0.0`.
 */
export function findBlockingOverrides(
  input: { package: string; vulnerableRange: string; firstPatched: string | null },
  overrides: readonly OverrideEntry[],
  resolvedVersions: readonly string[],
  vulnerableVersions: readonly string[]
): BlockingOverride[] {
  if (input.firstPatched === null || valid(input.firstPatched) === null) {
    return [];
  }
  if (resolvedVersions.length > 0 && vulnerableVersions.length === 0) {
    return [];
  }

  const normalizedVuln = input.vulnerableRange.replaceAll(',', ' ');
  const hasValidVulnRange = validRange(normalizedVuln) !== null;
  const blocking: BlockingOverride[] = [];

  for (const entry of overrides) {
    if (entry.packageName !== input.package) {
      continue;
    }
    if (!gtr(input.firstPatched, entry.targetRange)) {
      continue;
    }
    if (!isOverrideRelevant(entry, vulnerableVersions, normalizedVuln, hasValidVulnRange)) {
      continue;
    }
    blocking.push({ key: entry.key, range: entry.targetRange });
  }
  return blocking;
}
