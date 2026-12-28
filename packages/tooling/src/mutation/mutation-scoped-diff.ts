/**
 * Diff-parsing and planning core for the diff-scoped mutation gate
 * (`ops test:mutation-scoped`, see mutation-scoped.ts for the runner).
 *
 * Pure, fs-and-git-shaped primitives: `git diff --unified=0` text → added or
 * changed line ranges per file → owning workspace package per file → one
 * planned Stryker invocation per package.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

/** A 1-based, inclusive source line range (the + side of one diff hunk). */
export interface LineRange {
  start: number;
  end: number;
}

/** A diffed source file resolved to its owning workspace package. */
export interface ResolvedFile {
  /** Repo-root-relative path. */
  file: string;
  packageName: string;
  /** Repo-root-relative package directory. */
  packageDir: string;
  ranges: LineRange[];
  /** True when at least one added line looks like non-comment code (defaults to true). */
  hasNonCommentRanges?: boolean;
}

/** One planned Stryker invocation for a single workspace package. */
export interface PackagePlan {
  packageName: string;
  /** Package name without the @tzurot/ scope (report-path segment). */
  shortName: string;
  packageDir: string;
  /** Repo-root-relative files contributing at least one range. */
  files: string[];
  /** Package-relative comma-joined --mutate value: `src/a.ts:1-2,src/b.ts:3-4`. */
  mutateArg: string;
  rangeCount: number;
  /** True when at least one file in the plan carries non-comment added lines. */
  hasNonCommentRanges: boolean;
}

interface OwningPackage {
  name: string;
  dir: string;
  stryker: boolean;
}

interface PackageManifest {
  name?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
// A CLI `-m` list replaces the package config's `mutate` list, so the config's own
// negations (`!src/clients/_generated/**`, `!src/index.ts` — the config files' own
// words) would be bypassed; these repeat them.
const EXCLUDED_SEGMENTS = new Set(['dist', 'generated', '_generated']);
const STRYKER_CORE = '@stryker-mutator/core';

const GIT_SIMPLE_ESCAPES: Record<string, string> = {
  '\\': '\\',
  '"': '"',
  t: '\t',
  n: '\n',
  r: '\r',
  a: '\x07',
  b: '\b',
  f: '\f',
  v: '\v',
};

/** Decode git's C-quoted path escapes, including UTF-8 octal byte runs. */
function unquoteGitPath(raw: string): string {
  let result = '';
  let octalBytes: number[] = [];
  const flushOctal = (): void => {
    if (octalBytes.length > 0) {
      result += Buffer.from(octalBytes).toString('utf-8');
      octalBytes = [];
    }
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      flushOctal();
      result += ch;
      continue;
    }
    const octal = raw.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) {
      octalBytes.push(parseInt(octal, 8));
      i += 3;
      continue;
    }
    flushOctal();
    const next = raw[i + 1];
    result += GIT_SIMPLE_ESCAPES[next] ?? next;
    i += 1;
  }
  flushOctal();
  return result;
}

/** Parse a `+++ ...` diff header line into a repo-relative path, or null. */
function parseDiffPlusHeader(line: string): string | null {
  if (line === '+++ /dev/null') {
    return null;
  }
  if (line.startsWith('+++ b/')) {
    return line.slice('+++ b/'.length);
  }
  if (line.startsWith('+++ "') && line.endsWith('"')) {
    const unquoted = unquoteGitPath(line.slice('+++ "'.length, -1));
    return unquoted.startsWith('b/') ? unquoted.slice('b/'.length) : null;
  }
  return null;
}

/**
 * True when the raw diff text carries anchored file headers and at least one
 * hunk that adds lines — the shape that must always parse to at least one
 * range. Anchoring to start-of-line prevents deleted diff-fixture lines from
 * tripping the backstop; delete-only diffs stay exempt.
 */
export function diffHasAddedLineHunks(diffText: string): boolean {
  const lines = diffText.split('\n');
  return (
    lines.some(line => line.startsWith('diff --git ')) &&
    lines.some(line => line.startsWith('+++ ') && line !== '+++ /dev/null') &&
    lines.some(line => {
      const match = HUNK_HEADER.exec(line);
      return match !== null && (match[2] === undefined || Number(match[2]) > 0);
    })
  );
}

/** Strip inline `/* ... *\/` spans while tracking multi-line block-comment state. */
function stripBlockComments(
  text: string,
  inBlockComment: boolean
): { remainder: string; inBlockComment: boolean } {
  let cursor = 0;
  let inside = inBlockComment;
  let remainder = '';
  while (cursor < text.length) {
    if (inside) {
      const close = text.indexOf('*/', cursor);
      if (close === -1) {
        return { remainder, inBlockComment: true };
      }
      cursor = close + 2;
      inside = false;
      continue;
    }
    const open = text.indexOf('/*', cursor);
    if (open === -1) {
      remainder += text.slice(cursor);
      return { remainder, inBlockComment: false };
    }
    remainder += text.slice(cursor, open);
    cursor = open + 2;
    inside = true;
  }
  return { remainder, inBlockComment: inside };
}

/**
 * Pure: identify diffed files with at least one added line that is not blank,
 * a `//` comment, a `/* ... *\/` block comment, or a `*` JSDoc continuation.
 */
export function collectNonCommentFiles(diffText: string): Set<string> {
  const nonComment = new Set<string>();
  let currentFile: string | null = null;
  let inBlockComment = false;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentFile = null;
      inBlockComment = false;
      continue;
    }
    if (line.startsWith('+++ ')) {
      currentFile = parseDiffPlusHeader(line);
      inBlockComment = false;
      continue;
    }
    if (HUNK_HEADER.test(line)) {
      inBlockComment = false;
      continue;
    }
    if (currentFile === null || !line.startsWith('+')) {
      continue;
    }
    const stripped = stripBlockComments(line.slice(1), inBlockComment);
    inBlockComment = stripped.inBlockComment;
    const trimmed = stripped.remainder.trim();
    if (trimmed !== '' && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
      nonComment.add(currentFile);
    }
  }
  return nonComment;
}

/** Sort and merge overlapping or adjacent line ranges. */
function mergeRanges(ranges: LineRange[]): LineRange[] {
  if (ranges.length === 0) {
    return [];
  }
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineRange[] = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    const current = merged[merged.length - 1];
    if (next.start <= current.end + 1) {
      current.end = Math.max(current.end, next.end);
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }
  return merged;
}

/** Pure: parse `git diff --unified=0` text into added/changed ranges per file. */
export function parseGitDiff(diffText: string): Map<string, LineRange[]> {
  const result = new Map<string, LineRange[]>();
  let currentFile: string | null = null;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ ')) {
      currentFile = parseDiffPlusHeader(line);
      continue;
    }
    const match = HUNK_HEADER.exec(line);
    if (match === null || currentFile === null) {
      continue;
    }
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) {
      const ranges = result.get(currentFile) ?? [];
      ranges.push({ start, end: start + count - 1 });
      result.set(currentFile, ranges);
    }
  }
  return result;
}

/**
 * Pure: is this diffed file a mutable source target (ts, non-test,
 * non-declaration, non-generated)?
 * With `packageDir`, also excludes the package's top-level barrel `src/index.ts`
 * (exact package-relative path only — `src/commands/index.ts` stays mutable).
 */
export function isMutationTarget(file: string, packageDir?: string): boolean {
  if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file.endsWith('.d.ts')) {
    return false;
  }
  if (file.split('/').some(segment => EXCLUDED_SEGMENTS.has(segment))) {
    return false;
  }
  if (packageDir !== undefined && relative(packageDir, file) === 'src/index.ts') {
    return false;
  }
  return true;
}

/** Nearest-ancestor package.json → { name, dir, stryker }; null when none parses. */
export function resolveOwningPackage(repoRoot: string, file: string): OwningPackage | null {
  let dir = dirname(join(repoRoot, file));
  for (;;) {
    const manifestPath = join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const pkg = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PackageManifest;
        if (typeof pkg.name !== 'string') {
          return null;
        }
        const stryker =
          pkg.dependencies?.[STRYKER_CORE] !== undefined ||
          pkg.devDependencies?.[STRYKER_CORE] !== undefined;
        return { name: pkg.name, dir: relative(repoRoot, dir), stryker };
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/** Pure: group resolved files into one plan per package (deterministic order). */
export function buildPlans(resolved: ResolvedFile[]): PackagePlan[] {
  const byPackage = new Map<string, ResolvedFile[]>();
  for (const entry of resolved) {
    const list = byPackage.get(entry.packageDir) ?? [];
    list.push(entry);
    byPackage.set(entry.packageDir, list);
  }
  const plans: PackagePlan[] = [];
  for (const [packageDir, files] of byPackage) {
    files.sort((a, b) => a.file.localeCompare(b.file));
    const parts: string[] = [];
    for (const entry of files) {
      const relPath = relative(packageDir, entry.file);
      for (const range of mergeRanges(entry.ranges)) {
        parts.push(`${relPath}:${range.start}-${range.end}`);
      }
    }
    plans.push({
      packageName: files[0].packageName,
      shortName: files[0].packageName.replace(/^@tzurot\//, ''),
      packageDir,
      files: files.map(entry => entry.file),
      mutateArg: parts.join(','),
      rangeCount: parts.length,
      hasNonCommentRanges: files.some(entry => entry.hasNonCommentRanges !== false),
    });
  }
  return plans.sort((a, b) => a.packageDir.localeCompare(b.packageDir));
}
