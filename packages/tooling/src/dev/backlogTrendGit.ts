/**
 * Git-history plumbing for the backlog trend
 *
 * Spawn wrappers and blob transport that `backlogTrend.ts` uses to read the
 * card store's history: work-tree detection, commit resolution by committer
 * date, tree listing at a commit, batch blob fetch, and the
 * `git cat-file --batch` stdout parser. Every wrapper is fail-soft: a git
 * failure returns `null` and the caller reports the trend unavailable rather
 * than throwing.
 */

import { execFileSync } from 'node:child_process';
import { CARD_COMPLETED_DIR, CARD_STORE_DIRS_ANY_REF } from './boardPaths.js';

const TREND_GIT_TIMEOUT_MS = 15_000;
const TREND_GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** Milliseconds in one day — the unit of every days-ago computation here and in `backlogTrend.ts`. */
export const MS_PER_DAY = 86_400_000;
/** Task pathspecs for a history read, in either place of the store. */
const HISTORY_TASK_PATHSPECS = [
  ...CARD_STORE_DIRS_ANY_REF.flatMap(dir => [`${dir}/tasks/`, `${dir}/archive/tasks/`]),
  `${CARD_COMPLETED_DIR}/`,
];

export interface TreeEntry {
  readonly oid: string;
  readonly path: string;
}

/**
 * Parse raw stdout from `git cat-file --batch` into an `oid → utf-8 content`
 * map. Advances using byte offsets on the Buffer so multi-byte UTF-8 bodies
 * align accurately with git's byte-length headers.
 */
export function parseCatFileBatch(buf: Buffer): Map<string, string> {
  const blobs = new Map<string, string>();
  let offset = 0;
  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) {
      break;
    }
    const header = buf.subarray(offset, nl).toString('utf-8');
    const parts = header.split(' ');
    const oid = parts[0];
    const sizeStr = parts[2];
    const size = sizeStr !== undefined && /^\d+$/.test(sizeStr) ? Number(sizeStr) : Number.NaN;
    if (parts.length < 3 || Number.isNaN(size)) {
      offset = nl + 1;
      continue;
    }
    const bodyStart = nl + 1;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > buf.length) {
      break;
    }
    blobs.set(oid, buf.subarray(bodyStart, bodyEnd).toString('utf-8'));
    offset = bodyEnd + 1;
  }
  return blobs;
}

export function isInsideGitWorkTree(rootDir: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: rootDir,
      stdio: 'ignore',
      timeout: TREND_GIT_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

// `git rev-list --before` resolves by committer date (landing time on rebase-only history), not author date.
export function resolveCommitAtDaysAgo(rootDir: string, now: Date, daysAgo: number): string | null {
  const epochSec = Math.floor((now.getTime() - daysAgo * MS_PER_DAY) / 1000);
  try {
    const out = execFileSync('git', ['rev-list', '-1', `--before=${epochSec}`, 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TREND_GIT_TIMEOUT_MS,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function listTaskBlobsAtCommit(rootDir: string, sha: string): TreeEntry[] | null {
  try {
    const raw = execFileSync('git', ['ls-tree', '-r', '-z', sha, '--', ...HISTORY_TASK_PATHSPECS], {
      cwd: rootDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TREND_GIT_TIMEOUT_MS,
      maxBuffer: TREND_GIT_MAX_BUFFER,
    });
    const entries: TreeEntry[] = [];
    for (const record of raw.split('\0')) {
      if (record.length === 0) {
        continue;
      }
      const tab = record.indexOf('\t');
      if (tab === -1) {
        continue;
      }
      const path = record.slice(tab + 1);
      if (!path.endsWith('.md')) {
        continue;
      }
      const oid = record.slice(0, tab).split(' ')[2];
      if (oid !== undefined && oid.length > 0) {
        entries.push({ oid, path });
      }
    }
    return entries;
  } catch {
    return null;
  }
}

function fetchBlobsBatch(rootDir: string, oids: ReadonlySet<string>): Map<string, string> | null {
  if (oids.size === 0) {
    return new Map();
  }
  try {
    const stdout = execFileSync('git', ['cat-file', '--batch'], {
      cwd: rootDir,
      input: `${[...oids].join('\n')}\n`,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: TREND_GIT_TIMEOUT_MS,
      maxBuffer: TREND_GIT_MAX_BUFFER,
    });
    return parseCatFileBatch(stdout);
  } catch {
    return null;
  }
}

/**
 * Collect the tree entries and blob contents for every non-null sha, or `null`
 * when any git call fails.
 */
export function collectHistoricalBlobs(
  rootDir: string,
  shas: readonly (string | null)[]
): { entriesBySha: Map<string, TreeEntry[]>; blobs: Map<string, string> } | null {
  const entriesBySha = new Map<string, TreeEntry[]>();
  const uniqueOids = new Set<string>();
  for (const sha of shas) {
    if (sha === null || entriesBySha.has(sha)) {
      continue;
    }
    const entries = listTaskBlobsAtCommit(rootDir, sha);
    if (entries === null) {
      return null;
    }
    entriesBySha.set(sha, entries);
    for (const entry of entries) {
      uniqueOids.add(entry.oid);
    }
  }
  const blobs = fetchBlobsBatch(rootDir, uniqueOids);
  if (blobs === null) {
    return null;
  }
  return { entriesBySha, blobs };
}
