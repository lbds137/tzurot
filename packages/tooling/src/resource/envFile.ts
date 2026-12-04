/**
 * Key-scoped .env reader for the resource profile.
 *
 * Reads ONLY `RESOURCE_PROFILE` and `LOW_RESOURCE_MODE` from `<cwd>/.env` —
 * never the whole file into process.env. That is the deliberate opposite of
 * `cli.ts`'s loadEnv.ts: the wrapper fronts `pnpm lint` / `pnpm test`, and
 * wholesale loading would leak every operator secret into lint/test processes.
 *
 * Per key, when the working directory's .env does not carry the key, it falls
 * back to the main checkout's .env (the parent of the common git dir) — a
 * linked worktree's .env is gitignored and often absent or missing these keys.
 * This module is now the canonical parser of the two keys (the pre-push hook
 * resolves through `pnpm ops resource:env`, which reads .env here): last
 * matching line wins, every CR stripped, an inline ` #` comment outside a
 * quoting state truncated, surrounding whitespace trimmed, one layer of
 * matching quotes removed, and an empty value reads as unset (which enables
 * the per-key fallback).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface EnvFileValues {
  RESOURCE_PROFILE?: string;
  LOW_RESOURCE_MODE?: string;
}

const PROFILE_KEYS: readonly (keyof EnvFileValues)[] = ['RESOURCE_PROFILE', 'LOW_RESOURCE_MODE'];

export function readEnvFileValues(cwd: string): EnvFileValues {
  const values: EnvFileValues = {};
  const localPath = join(cwd, '.env');
  // The main-checkout lookup spawns git, so it runs only once a key is still
  // missing after the local read (pinned by envFile.test.ts's no-spawn case).
  // A checkout with no .env (CI, a fresh clone) is always missing, so the spawn
  // happens on every load there; it is not a rare path.
  let fallbackPath: string | undefined = undefined;
  let fallbackResolved = false;
  for (const key of PROFILE_KEYS) {
    let value = readEnvFileKey(localPath, key);
    if (value === undefined) {
      if (!fallbackResolved) {
        fallbackPath = mainCheckoutEnvPath(cwd);
        fallbackResolved = true;
      }
      value = fallbackPath === undefined ? undefined : readEnvFileKey(fallbackPath, key);
    }
    if (value !== undefined) {
      values[key] = value;
    }
  }
  return values;
}

/** One key's last value in `path`, or undefined when the file, the key or the value is absent/empty. */
function readEnvFileKey(path: string, key: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const keyPattern = new RegExp(`^${key}=(.*)$`);
  let found: string | undefined = undefined;
  for (const rawLine of readFileSync(path, 'utf-8').split('\n')) {
    // Every CR, not just a trailing one: a CRLF-authored file must read the
    // same as an LF one (pinned by envFile.test.ts's CR case).
    const line = rawLine.replaceAll('\r', '');
    const match = keyPattern.exec(line);
    if (match !== null) {
      found = match[1];
    }
  }
  if (found === undefined) return undefined;
  const trimmed = stripInlineComment(found).trim();
  const unquoted = unquoteValue(trimmed);
  return unquoted === '' ? undefined : unquoted;
}

/**
 * Truncate at the first inline ` #` comment that lies OUTSIDE a quoting
 * state. Neither simple order handles both shapes: strip-then-unquote cuts a
 * ` #` inside a quoted value (`"low # x"` loses ` # x`), and
 * unquote-then-strip cuts the same quoted value after unquoting exposes the
 * bare ` # x` to the strip. Scanning the quote state up to the first
 * outside-comment start handles both, and an unquoted trailing comment
 * (`low # c`) still truncates; a ` #` with no preceding whitespace is part of
 * the value (`low#nospace`). A quote OPENS quoting state only when it is the
 * value's first non-whitespace character: a mid-value quote (`lo"w # c`) is
 * part of the value, so the ` #` after it truncates normally. Escapes are
 * deliberately unsupported: a backslash-escaped quote still opens or closes
 * the scan — this is not a general dotenv parser, and the profile and knob
 * vocabularies contain no quotes to escape.
 */
function stripInlineComment(value: string): string {
  let quote: string | undefined = undefined;
  let firstValueIndex = 0;
  while (firstValueIndex < value.length && /\s/.test(value.charAt(firstValueIndex))) {
    firstValueIndex++;
  }
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
    } else if ((ch === '"' || ch === "'") && i === firstValueIndex) {
      quote = ch;
    } else if (ch === '#' && i > 0 && /\s/.test(value.charAt(i - 1))) {
      return value.slice(0, i);
    }
  }
  return value;
}

/** Strip one layer of fully-wrapping matching quotes. */
function unquoteValue(value: string): string {
  const first = value.charAt(0);
  const last = value.charAt(value.length - 1);
  if (value.length >= 2 && ((first === '"' && last === '"') || (first === "'" && last === "'"))) {
    return value.slice(1, -1);
  }
  return value;
}

/** The main checkout's .env path (parent of the common git dir), or undefined outside a repo. */
function mainCheckoutEnvPath(cwd: string): string | undefined {
  let gitCommonDir: string;
  try {
    gitCommonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).trim();
  } catch {
    return undefined;
  }
  // Only an absolute path enables the fallback: an older git echoes the
  // unknown flag back, which is a relative string (same guard as the shell).
  if (gitCommonDir.startsWith('/') !== true) return undefined;
  const envPath = join(dirname(gitCommonDir), '.env');
  return existsSync(envPath) ? envPath : undefined;
}
