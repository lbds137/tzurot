/**
 * Release-notes git + GitHub helpers
 *
 * Isolated from `notes-format.ts` so the pure formatting logic can be
 * tested without mocking child_process. Everything here shells out.
 */

import { execFileSync } from 'node:child_process';
import { hasVersionField, isBumpExcludedPath } from './bump-version.js';
import { RELEASE_GIT_TIMEOUT_MS } from './constants.js';
import type { MergedPr } from './notes-format.js';

/**
 * Return the most recent version tag (`v[0-9]*`) reachable from HEAD. Typical
 * output: `v3.0.0-beta.103`. Scoping with `--match 'v[0-9]*'` excludes
 * non-version tags reachable from HEAD.
 *
 * Throws a user-facing error if no matching version tag exists —
 * `git describe`'s raw stderr is unhelpful for a first-time user of this
 * command.
 */
export function discoverPrevTag(): string {
  try {
    return execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: RELEASE_GIT_TIMEOUT_MS,
    }).trim();
  } catch {
    throw new Error(
      'Could not discover a previous tag. Create a release tag first, or pass --from <tag> explicitly.'
    );
  }
}

/**
 * Parse NUL-delimited path output from `git ... -z`. Filters empty trailing
 * segments without calling `.trim()`, preserving leading/trailing whitespace
 * and non-ASCII characters in filenames.
 */
function parseNulPathList(out: string): string[] {
  return out === '' ? [] : out.split('\0').filter(p => p.length > 0);
}

/**
 * ISO 8601 creation timestamp of a tag. Used to scope the GitHub
 * `merged:>...` search query.
 *
 * Uses `%(creatordate:iso-strict)` which returns:
 * - tagger date for annotated tags
 * - committer date of the target commit for lightweight tags
 *
 * This is the correct scope boundary for "PRs merged since the previous
 * release." Using `git log -1 --format=%aI` (author date) would miss PRs
 * merged between commit-authored-time and tag-creation-time on annotated
 * tags — a real issue when tags are cut hours or days after the final
 * commit is authored.
 */
export function tagTimestamp(tag: string): string {
  const notFoundMessage = `Could not resolve timestamp for tag '${tag}'. Does the tag exist? Try 'git tag -l' to see available tags.`;

  let result: string;
  try {
    result = execFileSync(
      'git',
      ['for-each-ref', '--format=%(creatordate:iso-strict)', `refs/tags/${tag}`],
      {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: RELEASE_GIT_TIMEOUT_MS,
      }
    ).trim();
  } catch {
    throw new Error(notFoundMessage);
  }

  // `git for-each-ref refs/tags/<nonexistent>` exits 0 with empty stdout —
  // it doesn't throw. Empty-string guard catches the missing-tag case that
  // the try/catch above cannot.
  if (result === '') {
    throw new Error(notFoundMessage);
  }
  return result;
}

/**
 * Default base branch for PR queries. Matches the repo's current
 * develop-as-integration-branch workflow; override via the `base`
 * parameter of `listMergedPrsSince` if the target branch is different
 * (e.g., fork with a different default, or main-branch workflow).
 */
export const DEFAULT_BASE_BRANCH = 'develop';

/**
 * List PRs merged into `base` after `since` (ISO timestamp), sorted
 * chronologically. Uses `gh pr list --search` which queries the GitHub
 * search API — server-side filtering avoids pulling every closed PR.
 *
 * The 200-item limit is intentional: a release that touches more than
 * 200 PRs would be a yearly-scale bundle, well outside the weekly
 * cadence this tool is built for. If we ever hit that cap, we'll see a
 * truncated output and can decide whether to raise the limit or split.
 *
 * Throws a user-facing error if `gh` is missing / unauthenticated — the
 * raw `spawnSync` error otherwise exposes internal paths without guidance.
 *
 * Bounded by `RELEASE_GIT_TIMEOUT_MS` — this is the one network call in the
 * module (a GitHub search API query), so it's the shell-out a stall would
 * actually hang on. Every OTHER call in this file is bounded by the same
 * constant too, deliberately: a uniform bound means a shell-out added later
 * inherits the ceiling by default, and the cost of bounding a local git call
 * that never stalls is zero.
 */
export function listMergedPrsSince(since: string, base: string = DEFAULT_BASE_BRANCH): MergedPr[] {
  let raw: string;
  try {
    raw = execFileSync(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'merged',
        '--base',
        base,
        '--search',
        `merged:>${since}`,
        '--limit',
        '200',
        '--json',
        'number,title,mergedAt,files',
      ],
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: RELEASE_GIT_TIMEOUT_MS }
    );
  } catch {
    throw new Error(
      'Failed to query merged PRs. Is `gh` installed and authenticated? Run `gh auth status` to check.'
    );
  }

  // gh can exit 0 while writing an error message to stdout instead of JSON
  // (version drift, transient auth issues). Wrap the parse so the user gets
  // a useful error rather than a bare SyntaxError stack.
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Failed to parse \`gh pr list\` output as JSON. Response was:\n${raw.slice(0, 200)}${raw.length > 200 ? '…' : ''}`
    );
  }

  // Shape guard: a transient GraphQL failure can produce a non-array JSON
  // object (e.g., `{"errors": [...]}`) that parses successfully but would
  // throw an unhelpful "sort is not a function" downstream. Fail early
  // with the offending payload quoted.
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Expected a JSON array from \`gh pr list\`, got ${typeof parsed}. Response was:\n${raw.slice(0, 200)}${raw.length > 200 ? '…' : ''}`
    );
  }

  return (parsed as RawGhPr[])
    .map(normalizeGhPr)
    .sort((a, b) => new Date(a.mergedAt).getTime() - new Date(b.mergedAt).getTime());
}

/**
 * Raw shape of one `gh pr list --json number,title,mergedAt,files` element.
 * `files` entries carry `path` + line-change counts; only `path` is used
 * downstream (release:range classification), so the rest is discarded in
 * `normalizeGhPr`.
 */
interface RawGhPr {
  number: number;
  title: string;
  mergedAt: string;
  files?: { path: string }[];
}

/** Flatten `gh`'s `files: [{path, additions, deletions}]` down to `files: string[]`. */
function normalizeGhPr(raw: RawGhPr): MergedPr {
  return {
    number: raw.number,
    title: raw.title,
    mergedAt: raw.mergedAt,
    files: raw.files?.map(f => f.path),
  };
}

/**
 * List changed file paths in the whole-range diff (`<tag>..<base>`), which is
 * what the release PR will render. Distinct from the per-PR file lists used for
 * runtime classification: those measure prod risk, this measures how much
 * diff the release reviewer has to read (and lets callers intersect against
 * upcoming version-bump manifests).
 *
 * Rename handling matches GitHub's, which is worth stating because the
 * opposite was assumed here first: `diff.renames` defaults to TRUE (Git 2.9+)
 * and this repo sets no override, so a pure rename is ONE entry — the new
 * path — not a delete plus an add. Probed rather than reasoned: a scratch
 * repo with a single `git mv` returns 1 path from `--name-only`, identical
 * with and without an explicit `-M`.
 *
 * The two-dot form always RUNS — `git diff A..B` is just `git diff A B`, a
 * direct tree comparison with no ancestry requirement (unlike `git log`).
 * Ancestry matters only for the path list to APPROXIMATE GitHub's compare view,
 * which is three-dot (against the merge base). That approximation holds
 * because `release:finalize` rebases `develop` onto `main` after every
 * release, keeping tags reachable.
 *
 * If it were ever broken — a hotfix landing on `main` outside that flow —
 * the list would usually over-state, but not always: two branches that
 * independently converged on identical content for a file show no two-dot
 * difference while a merge-base compare would count it. So treat divergence
 * as "this file set is approximate", not as a guaranteed direction.
 *
 * Returns `undefined` rather than throwing when git can't answer (a missing
 * tag, a shallow clone, no such ref, an unreachable remote) — the ship inventory is still useful
 * without a size line, and this command runs at release time where failing
 * the whole report over an advisory metric would be the wrong trade.
 *
 * Both shell-outs below are bounded by `RELEASE_GIT_TIMEOUT_MS`. The fetch
 * talks to the network, and a STALLED connection (rather than a clean
 * failure) would otherwise block `release:range` forever with no way to tell
 * "still fetching" from "hung" — the same indistinguishability this whole
 * advisory exists to avoid. On timeout the call throws, which the catch
 * turns into `undefined`, so the report says SKIPPED instead of hanging.
 *
 * `fromTag`/`base` starting with `-` are rejected up front rather than
 * shielded with a `--` separator: in `git diff`, `--` marks the start of
 * PATHS, so it must come AFTER the revision argument and structurally
 * cannot protect the revision itself. A leading-dash reject is the only
 * guard that actually works here.
 */
export function listRangeChangedFiles(fromTag: string, base: string): string[] | undefined {
  if (fromTag.startsWith('-')) {
    console.warn(
      `listRangeChangedFiles: fromTag "${fromTag}" starts with '-', which git would parse as an option rather than a revision — skipping the range-size metric.`
    );
    return undefined;
  }
  if (base.startsWith('-')) {
    console.warn(
      `listRangeChangedFiles: base "${base}" starts with '-', which git would parse as an option rather than a revision — skipping the range-size metric.`
    );
    return undefined;
  }
  try {
    // Refresh first, then diff the REMOTE-tracking ref — never the local
    // branch. A stale local `develop` still resolves, so `git diff` succeeds
    // and simply returns a file list that is too short: a silently wrong
    // result, where every other failure here degrades to `undefined` and
    // announces itself on stderr. Under-reporting is the one outcome this
    // advisory must not produce, because it reads as "comfortably under the
    // threshold" and that is indistinguishable from a real pass. Same risk
    // and same remedy as premigrate.ts, one file over.
    //
    // The EXPLICIT refspec matters; a bare `fetch origin <base>` is not
    // enough. Under a restricted `remote.origin.fetch` (single-branch or
    // partial clone) that form succeeds but writes only FETCH_HEAD, leaving
    // any pre-existing `refs/remotes/origin/<base>` untouched — so the diff
    // below would resolve a stale remote-tracking ref and under-report,
    // reintroducing this very bug by another route. Naming the destination
    // ref forces the update regardless of how the remote is configured.
    execFileSync('git', ['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: RELEASE_GIT_TIMEOUT_MS,
    });
    const out = execFileSync('git', ['diff', '--name-only', '-z', `${fromTag}..origin/${base}`], {
      timeout: RELEASE_GIT_TIMEOUT_MS,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return parseNulPathList(out);
  } catch {
    return undefined;
  }
}

/**
 * List sorted POSIX paths of tracked `package.json` files on `origin/<base>`
 * that carry a non-empty string `version` field.
 *
 * Reads directly from `origin/<base>` (expected to have just been refreshed by
 * `listRangeChangedFiles`) rather than walking the local filesystem, so
 * untracked or gitignored copies (such as Stryker sandboxes) are excluded and
 * local-vs-remote checkout drift is avoided. Applies `isBumpExcludedPath`
 * (`BUMP_EXCLUDED_DIRS`, e.g. tracked `tzurot-legacy/package.json`) and
 * `hasVersionField` so discovery matches `bumpVersion` directly.
 *
 * Malformed JSON in an individual manifest is skipped without aborting
 * discovery. Any git error or timeout returns `undefined` so callers can
 * degrade cleanly rather than crashing the report. Leading-dash `base` values
 * are rejected up front to prevent git option injection.
 */
export function listTrackedVersionedPackageJsonPaths(base: string): string[] | undefined {
  if (base.startsWith('-')) {
    console.warn(
      `listTrackedVersionedPackageJsonPaths: base "${base}" starts with '-', which git would parse as an option rather than a revision — skipping the version-bump projection.`
    );
    return undefined;
  }

  try {
    const out = execFileSync('git', ['ls-tree', '-r', '-z', '--name-only', `origin/${base}`], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: RELEASE_GIT_TIMEOUT_MS,
    });
    const paths = parseNulPathList(out);
    const candidates = paths.filter(
      path =>
        (path === 'package.json' || path.endsWith('/package.json')) && !isBumpExcludedPath(path)
    );

    const versioned: string[] = [];
    for (const path of candidates) {
      const content = execFileSync('git', ['show', `origin/${base}:${path}`], {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: RELEASE_GIT_TIMEOUT_MS,
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        // Skip malformed JSON in a single manifest without aborting discovery.
        continue;
      }
      if (hasVersionField(parsed)) {
        versioned.push(path);
      }
    }

    return versioned.sort();
  } catch {
    return undefined;
  }
}
