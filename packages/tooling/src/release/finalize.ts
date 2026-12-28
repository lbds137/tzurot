/**
 * Automates step 6 of the release flow (rebase develop onto main after a
 * release PR merges). See `.claude/skills/tzurot-git-workflow/SKILL.md`
 * for the release flow context and why skipping this step causes phantom
 * "conflicts with main" on the next release PR.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import chalk from 'chalk';
import { isPrereleaseVersion } from './publish.js';

const DEVELOP_REF = 'refs/heads/develop';
const ORIGIN_DEVELOP = 'origin/develop';

export interface FinalizeOptions {
  dryRun?: boolean;
  yes?: boolean;
}

/**
 * Run a git subcommand with array args (no shell interpolation — see
 * `.claude/rules/00-critical.md` § "Shell Command Safety"). Returns
 * trimmed stdout; throws on non-zero exit.
 *
 * `execFileSync` defaults to `stdio: 'pipe'` for both streams, so git's
 * own progress output (`Fetching origin...`, `Successfully rebased...`)
 * is captured rather than shown to the user. Deliberate — our own
 * `console.log` status lines cover the same ground with consistent
 * formatting. On non-zero exit, the captured stderr is included in the
 * thrown `Error.message` so the user still sees git's diagnostic text.
 */
function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8' }).trim();
}

/**
 * Execute a git step, or in dry-run mode print what would be executed.
 * Keeps the dry-run branching out of the orchestrator so `finalizeRelease`
 * reads as a linear sequence of steps.
 */
function planStep(args: string[], dryRun: boolean): void {
  if (dryRun) {
    console.log(chalk.dim(`  [dry-run] git ${args.join(' ')}`));
    return;
  }
  git(args);
}

/**
 * Prompt for y/N confirmation interactively. Caller must guarantee a
 * TTY stdin — the non-TTY safety check lives in `shouldProceedWithForcePush`
 * so the error surfaces as a thrown Error (non-zero exit) rather than a
 * silent "returned false → Aborted" that looks like success in CI.
 */
async function confirmInteractively(prompt: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${prompt} [y/N] `);
    return answer.trim().toLowerCase() === 'y';
  } finally {
    rl.close();
  }
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  prunable: boolean;
}

/**
 * Parse `git worktree list --porcelain` output into structured entries.
 */
function parseWorktrees(porcelainOutput: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let isPrunable = false;

  const flush = (): void => {
    if (currentPath !== null) {
      entries.push({ path: currentPath, branch: currentBranch, prunable: isPrunable });
    }
    currentPath = null;
    currentBranch = null;
    isPrunable = false;
  };

  for (const line of porcelainOutput.split(/\r?\n/)) {
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      currentPath = line.slice('worktree '.length);
    } else if (line.startsWith('branch ')) {
      currentBranch = line.slice('branch '.length);
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      isPrunable = true;
    }
  }

  flush();
  return entries;
}

/**
 * Locate a non-prunable worktree currently holding `refs/heads/develop` from
 * `git worktree list --porcelain` output. Returns `null` if no worktree has
 * `develop` checked out. Locked worktrees are still included because git
 * refuses to check out `develop` elsewhere regardless of lock state.
 */
export function findDevelopWorktree(porcelainOutput: string): string | null {
  const match = parseWorktrees(porcelainOutput).find(
    wt => !wt.prunable && wt.branch === DEVELOP_REF
  );
  return match?.path ?? null;
}

function isRebasingDevelop(worktreePath: string): boolean {
  let gitDir: string;
  try {
    gitDir = git(['-C', worktreePath, 'rev-parse', '--git-dir']);
  } catch {
    return false;
  }
  const absGitDir = resolve(worktreePath, gitDir);
  for (const subdir of ['rebase-merge', 'rebase-apply']) {
    const headNamePath = join(absGitDir, subdir, 'head-name');
    if (!existsSync(headNamePath)) {
      continue;
    }
    try {
      if (readFileSync(headNamePath, 'utf-8').trim() === DEVELOP_REF) {
        return true;
      }
    } catch {
      // Ignore unreadable rebase metadata and continue checking.
    }
  }
  return false;
}

/**
 * Locate a non-prunable detached worktree that is actively rebasing
 * `refs/heads/develop` (git reports detached HEAD mid-rebase). Updating
 * `refs/heads/develop` underneath an active rebase would corrupt its state.
 */
export function findDevelopRebaseWorktree(porcelainOutput: string): string | null {
  const match = parseWorktrees(porcelainOutput).find(
    wt => !wt.prunable && wt.branch === null && isRebasingDevelop(wt.path)
  );
  return match?.path ?? null;
}

/**
 * Assert tracked files are clean in the target worktree. Uses
 * `--untracked-files=no` so stray untracked files (scratch notes, build
 * artifacts, `.env.local`) don't block the command — rebase only fails on
 * untracked files when one would collide with a tracked file, which git
 * refuses loudly anyway.
 */
function assertCleanWorkingTree(worktreePath: string): void {
  const status = git(['-C', worktreePath, 'status', '--porcelain', '--untracked-files=no']);
  if (status.length > 0) {
    throw new Error(
      `Worktree '${worktreePath}' (holding develop) has uncommitted tracked changes (staged or unstaged). Commit or stash them before running release:finalize.`
    );
  }
}

/**
 * Count commits that are on `origin/main` but not on `origin/develop`.
 * Zero means develop already contains every main commit — the finalize
 * is a no-op and we can exit early.
 */
function commitsMainAheadOfDevelop(): number {
  const out = git(['rev-list', '--count', 'origin/develop..origin/main']);
  const n = parseInt(out, 10);
  if (Number.isNaN(n)) {
    throw new Error(`Unexpected rev-list output: ${out}`);
  }
  return n;
}

/**
 * Run the rebase step in `worktreePath` with conflict-safe teardown: if rebase
 * throws, try to `--abort` so the worktree lands back at its pre-rebase tip,
 * then re-throw the original error. A secondary abort failure is swallowed to
 * avoid clobbering the primary error message.
 */
function rebaseOrAbortCleanly(worktreePath: string): void {
  try {
    git(['-C', worktreePath, 'rebase', 'origin/main']);
  } catch (err) {
    console.error(chalk.red('Rebase failed — aborting to leave develop at original tip.'));
    try {
      git(['-C', worktreePath, 'rebase', '--abort']);
    } catch {
      // Secondary failure — original error is what matters.
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * Decide whether to proceed with the force-push. Three paths:
 *   - `--yes` passed → return true (skip prompt).
 *   - Non-TTY stdin without `--yes` → throw. A caller in CI that forgot
 *     `--yes` must fail loudly (non-zero exit); silently "aborting" would
 *     look like success and mask the missing flag.
 *   - Interactive TTY → prompt for y/N, return the user's answer.
 */
async function shouldProceedWithForcePush(yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    throw new Error('Non-TTY stdin requires --yes. Re-run with --yes to confirm the force-push.');
  }
  return confirmInteractively('This will rebase develop onto main and force-push. Proceed?');
}

/**
 * Check whether main has commits ahead of develop. Returns `'noop'` when
 * develop already contains every main commit (exit early) or `'proceed'`
 * when a rebase is needed. Reads the remote-tracking refs, so the caller
 * MUST `git fetch` first (the orchestrator does, even in dry-run) — the
 * count is meaningless against stale refs.
 */
function checkAheadCount(): 'noop' | 'proceed' {
  const ahead = commitsMainAheadOfDevelop();
  if (ahead === 0) {
    console.log(chalk.green('✓ develop already contains every main commit — nothing to finalize'));
    return 'noop';
  }
  console.log(chalk.yellow(`main ahead of develop by ${ahead} commit(s) — rebase needed`));
  return 'proceed';
}

/**
 * True only when local `develop` (checked out in `worktreePath`, or HEAD when
 * omitted) is already the result of a completed finalize: it contains every
 * commit on `origin/main` AND holds every commit `origin/develop` has. Used to
 * make `finalizeInExistingWorktree` re-entrant: a retry after a partial run
 * (rebase succeeded, push failed) would otherwise abort the `pull --ff-only
 * origin develop` step with "Not possible to fast-forward".
 *
 * BOTH checks are required, and neither alone is enough:
 * - `merge-base --is-ancestor origin/main HEAD` alone doesn't prove
 *   `origin/develop` has nothing new — HEAD could be ahead of main via some
 *   OTHER route while origin/develop still holds commits HEAD lacks.
 * - `cherry HEAD origin/develop` (empty output) alone doesn't prove the
 *   rebase onto main actually happened — HEAD could simply be an ordinary
 *   ancestor of origin/develop with main never rebased in at all.
 *
 * `merge-base --is-ancestor` signals via EXIT CODE (not stdout), so it's
 * wrapped in try/catch — `git()` throws on any non-zero exit, which is
 * exactly "not an ancestor" here. Any git error on EITHER check is treated as
 * "unanswerable" and returns `false` — the safe direction is the existing
 * loud pull failure, never a silently-skipped precondition.
 *
 * Pinned by `finalize.test.ts`: resumable state skips the pull; a genuinely
 * diverged develop (cherry non-empty) still runs the pull; and a
 * `merge-base --is-ancestor` failure also still runs the pull.
 */
export function isAlreadyRebasedOntoMain(worktreePath?: string): boolean {
  const prefix = worktreePath !== undefined ? ['-C', worktreePath] : [];
  try {
    git([...prefix, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD']);
  } catch {
    return false;
  }
  try {
    return git([...prefix, 'cherry', 'HEAD', ORIGIN_DEVELOP]) === '';
  } catch {
    return false;
  }
}

/**
 * Finalize inside the existing worktree holding `refs/heads/develop`, without
 * checking out `main` or `develop` in the invoking tree. The force-push runs
 * from the invoking checkout so `.husky/pre-push` finds installed tooling.
 */
function finalizeInExistingWorktree(worktreePath: string, dryRun: boolean): void {
  console.log(
    chalk.dim(`Syncing develop in worktree '${worktreePath}' and rebasing onto origin/main...`)
  );
  if (isAlreadyRebasedOntoMain(worktreePath)) {
    console.log(
      chalk.dim(
        '  develop already contains main and holds every origin/develop commit — skipping the ff-only pull (resumed finalize)'
      )
    );
  } else {
    planStep(['-C', worktreePath, 'pull', '--ff-only', 'origin', 'develop'], dryRun);
  }

  // Can't use planStep for rebase: it needs try/catch for --abort teardown
  // on conflicts. Dry-run branch mirrors planStep's output format manually
  // to keep the preview consistent.
  if (dryRun) {
    console.log(chalk.dim(`  [dry-run] git -C ${worktreePath} rebase origin/main`));
  } else {
    rebaseOrAbortCleanly(worktreePath);
  }

  // Force-push with --force-with-lease (never raw --force) so a concurrent
  // push from someone else refuses instead of clobbering it.
  console.log(chalk.dim('Force-pushing develop...'));
  try {
    planStep(['push', '--force-with-lease', 'origin', 'develop'], dryRun);
  } catch (err) {
    if (!dryRun) {
      console.error(
        chalk.yellow(
          `Push failed after rebasing '${worktreePath}'. If the pre-push hook refused due to a tree mismatch, re-run release:finalize from '${worktreePath}' to resume without re-pulling, or push 'develop' directly from that worktree.`
        )
      );
    }
    throw err;
  }
}

/**
 * Best-effort update of an unchecked-out local `refs/heads/develop` ref when
 * it still points at `originDevelopSha`. Leaves diverged or absent local refs
 * untouched so no local commits are lost.
 */
function syncUncheckedOutLocalDevelop(originDevelopSha: string, rebasedSha: string): void {
  try {
    const localSha = git(['rev-parse', '--verify', DEVELOP_REF]);
    if (localSha === originDevelopSha) {
      git(['update-ref', DEVELOP_REF, rebasedSha, originDevelopSha]);
    }
  } catch {
    // Local develop does not exist or could not be updated — safe to skip.
  }
}

/**
 * Remove the temporary detached worktree and its directory, falling back to
 * `git worktree prune` if `worktree remove` itself failed.
 */
function cleanupTempWorktree(tmpDir: string, worktreeAdded: boolean): void {
  let removed = false;
  if (worktreeAdded) {
    try {
      git(['worktree', 'remove', '--force', tmpDir]);
      removed = true;
    } catch {
      // Fall through to rmSync + prune.
    }
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
  if (worktreeAdded && !removed) {
    try {
      git(['worktree', 'prune']);
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Finalize via a temporary detached worktree at `origin/develop` when no
 * existing worktree holds `refs/heads/develop`. Leaves the invoking checkout
 * completely untouched and force-pushes from it with an explicit lease.
 */
function finalizeInTempWorktree(dryRun: boolean): void {
  const originDevelopSha = git(['rev-parse', ORIGIN_DEVELOP]);
  if (dryRun) {
    console.log(
      chalk.dim('No worktree holds develop — would rebase via a temporary detached worktree:')
    );
    console.log(chalk.dim('  [dry-run] git worktree add --detach <temp-worktree> origin/develop'));
    console.log(chalk.dim('  [dry-run] git -C <temp-worktree> rebase origin/main'));
    console.log(
      chalk.dim(
        `  [dry-run] git push --force-with-lease=refs/heads/develop:${originDevelopSha} origin <rebased-sha>:refs/heads/develop`
      )
    );
    console.log(chalk.dim('  [dry-run] git worktree remove --force <temp-worktree>'));
    return;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'tzurot-finalize-'));
  let worktreeAdded = false;
  try {
    console.log(
      chalk.dim('No worktree holds develop — rebasing in temporary detached worktree...')
    );
    git(['worktree', 'add', '--detach', tmpDir, ORIGIN_DEVELOP]);
    worktreeAdded = true;
    rebaseOrAbortCleanly(tmpDir);
    const rebasedSha = git(['-C', tmpDir, 'rev-parse', 'HEAD']);
    console.log(chalk.dim('Force-pushing develop...'));
    try {
      git([
        'push',
        `--force-with-lease=refs/heads/develop:${originDevelopSha}`,
        'origin',
        `${rebasedSha}:refs/heads/develop`,
      ]);
    } catch (err) {
      console.error(
        chalk.yellow(
          'Push failed after rebasing in a temporary worktree (which will be cleaned up). If the pre-push hook refused because main introduced changes absent from develop, check out develop or run release:finalize from a worktree holding develop.'
        )
      );
      throw err;
    }
    syncUncheckedOutLocalDevelop(originDevelopSha, rebasedSha);
  } finally {
    cleanupTempWorktree(tmpDir, worktreeAdded);
  }
}

/**
 * Flip every non-latest, non-prerelease, PRE-STABLE (alpha/beta/rc) GitHub
 * release to pre-release. Only pre-stable tags are ever flipped (owner rule):
 * the flip exists so the alpha/beta/rc stream shows a single "latest" — an
 * older STABLE release keeps its full-release status regardless of age
 * (channel membership via `isPrereleaseVersion`, shared with publish's
 * one-back demote). Fail-soft: a gh error warns and never fails the
 * finalize — the sweep re-runs on every subsequent release, so a transient
 * miss self-heals. The window is bounded to the 20 most recent releases;
 * anything staler stays as-is until fixed by hand.
 */
function sweepPrereleaseFlags(dryRun: boolean): void {
  try {
    const raw = execFileSync(
      'gh',
      ['release', 'list', '--limit', '20', '--json', 'tagName,isPrerelease,isLatest'],
      { encoding: 'utf-8' }
    );
    const parsed: unknown = JSON.parse(raw);
    // gh can exit 0 while writing an error message to stdout instead of JSON
    // (see github-prs.ts) — surface the payload instead of a generic warning.
    if (!Array.isArray(parsed)) {
      throw new Error(`unexpected gh release list payload: ${raw.slice(0, 200)}`);
    }
    const releases = parsed as {
      tagName: string;
      isPrerelease: boolean;
      isLatest: boolean;
    }[];
    const stale = releases.filter(
      r => !r.isLatest && !r.isPrerelease && isPrereleaseVersion(r.tagName)
    );
    if (stale.length === 0) {
      console.log(chalk.dim('Prerelease flags already in order.'));
      return;
    }
    for (const r of stale) {
      if (dryRun) {
        console.log(chalk.dim(`[dry-run] gh release edit ${r.tagName} --prerelease`));
      } else {
        execFileSync('gh', ['release', 'edit', r.tagName, '--prerelease'], { encoding: 'utf-8' });
        console.log(chalk.green(`✓ Marked ${r.tagName} as pre-release`));
      }
    }
  } catch (err) {
    console.log(
      chalk.yellow(
        `⚠ Prerelease sweep failed — flip manually with \`gh release edit <tag> --prerelease\`: ${String(err)}`
      )
    );
  }
}

function resolveDevelopWorktree(porcelain: string, dryRun: boolean): string | null {
  const developWorktree = findDevelopWorktree(porcelain);
  if (developWorktree !== null) {
    if (!dryRun) {
      assertCleanWorkingTree(developWorktree);
    }
    return developWorktree;
  }

  const rebasingWorktree = findDevelopRebaseWorktree(porcelain);
  if (rebasingWorktree !== null) {
    if (dryRun) {
      console.log(
        chalk.yellow(
          `⚠ Worktree '${rebasingWorktree}' has a rebase of develop in progress — a real run will refuse until that rebase is finished or aborted.`
        )
      );
    } else {
      throw new Error(
        `Worktree '${rebasingWorktree}' has a rebase of develop in progress. Finish or abort that rebase before running release:finalize.`
      );
    }
  }
  return null;
}

/**
 * Execute or preview the finalize sequence. When `dryRun` is true, all
 * git commands are printed instead of executed — useful for reviewing
 * what the command will do before committing to the force-push.
 */
export async function finalizeRelease(options: FinalizeOptions): Promise<void> {
  const { dryRun = false, yes = false } = options;

  const porcelain = git(['worktree', 'list', '--porcelain']);
  const developWorktree = resolveDevelopWorktree(porcelain, dryRun);

  console.log(chalk.cyan(dryRun ? '[dry-run] Finalizing release' : 'Finalizing release'));

  // Step 1: fetch. Runs even in dry-run — `fetch` is read-only (it only
  // updates remote-tracking refs; no working-tree, branch, or push writes), and
  // the ahead-count check below MUST read fresh remote state or the preview
  // lies: a stale origin/main (e.g. predating the just-merged release PR) looks
  // like an ancestor of develop, so the dry-run falsely reports "nothing to
  // finalize" while the real run correctly rebases.
  console.log(chalk.dim('Fetching remote refs...'));
  git(['fetch', '--all']);

  // Step 2: prerelease sweep. House convention: only the NEWEST release
  // stays un-marked; every older release is a pre-release. Runs as an
  // idempotent sweep before the no-op check so a re-run heals flags even
  // when develop is already aligned, and it self-heals releases missed by
  // past manual flows (the recurring miss this step exists to kill).
  sweepPrereleaseFlags(dryRun);

  // Step 3: detect no-op against the freshly-fetched refs (accurate in dry-run).
  if (checkAheadCount() === 'noop') {
    return;
  }

  // Step 4: confirm the force-push branch. Rebase itself is safe (local
  // only, reversible via --abort); the force-push needs explicit sign-off.
  if (!dryRun && !(await shouldProceedWithForcePush(yes))) {
    console.log(chalk.dim('Aborted by user.'));
    return;
  }

  if (developWorktree !== null) {
    finalizeInExistingWorktree(developWorktree, dryRun);
  } else {
    finalizeInTempWorktree(dryRun);
  }

  console.log(
    chalk.green(
      dryRun
        ? '✓ Dry run complete — re-run without --dry-run to apply'
        : '✓ Finalize complete — develop is now SHA-aligned with main'
    )
  );
}
