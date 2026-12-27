/**
 * Workspace filesystem readers for Dependabot advisory classification:
 * manifest direct-dependency discovery, lockfile key extraction, and root
 * `pnpm.overrides` parsing. All readers degrade fail-soft so an unreadable or
 * WIP workspace file does not discard already-fetched advisories.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type OverrideEntry, parsePnpmOverrides } from './advisories-overrides.js';
import { isExcludedDir, parseLockfilePackageKeys } from './advisories-scope.js';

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
 * Collect every dependency name and its declared version ranges across all
 * workspace package.json files. The declaration map records dependency KEYS,
 * not resolved package names — a package.json-level npm alias
 * (`"foo": "npm:realname@^1"`) is recorded under `foo`, so an advisory against
 * `realname` classifies `transitive` even though the alias pins it directly.
 */
export function collectDirectDependencies(rootDir: string): Map<string, string[]> {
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

/**
 * Read the `packages:` map of `pnpm-lock.yaml` and return the resolved
 * version keys, once per `collectOpenAdvisories` call — every advisory
 * looks up its versions from this same list rather than re-reading the file.
 *
 * Fail-soft by design: an unreadable or unparseable lockfile (a WIP file, a
 * merge-conflict marker) must not abort the whole advisory report — it simply
 * contributes no version keys, the same "fail visible-not-blank" contract
 * {@link collectDirectDependencies} already applies to package.json reads
 * (pinned by "classifies direct, without throwing, when the package is
 * declared but the lockfile read throws").
 */
export function readLockfilePackageKeys(rootDir: string): string[] {
  try {
    return parseLockfilePackageKeys(readFileSync(join(rootDir, 'pnpm-lock.yaml'), 'utf-8'));
  } catch {
    return [];
  }
}

/**
 * Read `pnpm.overrides` entries from the root `package.json`. Fails soft to
 * `[]` when the file is missing, unreadable, or malformed.
 */
export function readRootPnpmOverrides(rootDir: string): OverrideEntry[] {
  try {
    return parsePnpmOverrides(readFileSync(join(rootDir, 'package.json'), 'utf-8'));
  } catch {
    return [];
  }
}
