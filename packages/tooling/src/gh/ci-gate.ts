/**
 * The CI gate that PR monitoring waits on.
 *
 * Replaces the hand-pasted bash one-liner that used to live (in triplicate) in
 * the rule, the skill, and the hook. Owning it here buys four things the
 * one-liner structurally could not:
 *
 * 1. **Argument validation.** An abbreviated SHA matches nothing in
 *    `actions/runs?head_sha=`, which the old gate read as "keep waiting" — so a
 *    typo spun silently to the 30-minute timeout. Here it is rejected before the
 *    first poll.
 * 2. **Loud failure.** A `gh api` failure (auth, rate limit, network) produced no
 *    output at all in the old loop: jq got nothing, grep matched nothing, sleep
 *    ran again. A broken gate looked exactly like a slow one for half an hour.
 * 3. **A release condition that isn't one workflow's name.** See
 *    `isReleasable` — the old gate assumed the `CI` workflow always outlasts
 *    every other check, which rested on a single measurement.
 * 4. **A positive review-run assertion.** A run that has not been created yet
 *    is invisible to the in-flight check, so the gate asserts the
 *    `Claude Code Review` run exists and completed, and prints
 *    `CI_GATE_REVIEW_MISSING` when none appears within `REVIEW_RUN_GRACE_MS`.
 *    That verdict is first confirmed against the commit's check-runs view,
 *    because the runs list is a search index that can omit a completed run.
 *
 * Waiting on the RUN rather than a fixed `sleep` is still the core idea:
 * `gh pr checks --watch` snapshots the check list at start time, so handing off
 * early means watching only the checks that registered fast. Run creation itself
 * can lag a push by minutes, so no constant bounds it.
 */

import { execFileSync } from 'node:child_process';
import { UsageError } from '../utils/errors.js';
import { REPO } from './github-api.js';
import { isTimeoutKill } from '../utils/timeoutKill.js';
import { GhApiError, ghCall } from './ghCall.js';
import { reportReviewRounds } from './reviewRounds.js';
import { fetchReviewCheckRun, resolveExpiredGrace, type ReviewSighting } from './reviewCheckRun.js';

/** Full 40-char hex. The API silently returns nothing for an abbreviated SHA. */
export const FULL_SHA = /^[0-9a-f]{40}$/i;

/** The workflow whose completion means every other check has long since registered. */
const ANCHOR_WORKFLOW = 'CI';

/** The workflow whose run existing-and-completed is asserted before the gate releases. */
export const REVIEW_WORKFLOW = 'Claude Code Review';

export const GATE_DEFAULTS = {
  /** Between polls. Matches the old loop; well under any API rate limit. */
  POLL_INTERVAL_MS: 30_000,
  /** Liveness line while waiting, so a slow gate reads differently from a dead one. */
  HEARTBEAT_MS: 600_000,
  /** Below the Monitor's 30-min timeout, so we exit with a reason instead of being killed. */
  MAX_WAIT_MS: 1_500_000,
  /** Consecutive `gh api` failures between repeat reports (the first is always reported). */
  ERROR_REPEAT_EVERY: 10,
  /** Pause after `--watch` exits, before the final report reads the same lagging index. */
  SETTLE_MS: 5_000,
  /**
   * Re-read delay before declaring a PR-head mismatch.
   *
   * MEASURED, not guessed: after a push to an open PR, `pulls/N.head.sha`
   * still returned the previous SHA at 680ms and matched at 1379ms. That is a
   * different and far smaller lag than the `actions/runs?head_sha=` search
   * index (minutes) — a PR object, not a search — but it is not zero, so a
   * first-read refusal could reject a monitor armed immediately after a push.
   * Real drift persists, so the re-read costs it nothing.
   */
  HEAD_RECHECK_MS: 3_000,
  /**
   * How long after the CI run is first observed complete-and-quiescent the
   * gate waits for a `REVIEW_WORKFLOW` run to appear before declaring it
   * missing. Measured from the first poll that observes CI settled — the
   * gate has no earlier knowledge of completion — never from gate start.
   *
   * Sampled once (11 PR pushes in one evening, review-run `created_at` minus
   * the CI run's on the same head SHA): 2–4s on every synchronize push; the
   * three larger lags (26s, 82s, 179s) were opened events, where the review
   * run waits on the PR being created after the push. Those lags are
   * PUSH-relative; this clock is SETTLE-relative, so it normally has CI's
   * whole duration on top of it — but a very fast pipeline gives it nothing,
   * so the bound is set at ~1.7× the largest observed push-relative lag, not
   * "well above" it. The incident this guards against was a review created
   * minutes late (unquantified). Expiry is cross-checked against the
   * check-runs view before CI_GATE_REVIEW_MISSING prints, so a miss costs a
   * false sentinel only when both sources lag. Tighten once measured.
   */
  REVIEW_RUN_GRACE_MS: 300_000,
} as const;

export interface WorkflowRun {
  /** Needed to build the `gh run rerun <id>` the startup-failure message prints. */
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface GateState {
  totalRuns: number;
  /** Names of runs that have not reached `completed`. */
  pending: string[];
  /** The anchor workflow finished, and not by dying before dispatch. */
  anchorComplete: boolean;
  /**
   * A run named `REVIEW_WORKFLOW` exists and reached `completed` (any
   * conclusion but `startup_failure` — a skipped review still counts as
   * having dispatched).
   */
  reviewComplete: boolean;
  /** Runs that died before dispatch — terminal instantly, with zero jobs. */
  startupFailures: { name: string; id: number }[];
}

export function parseGateState(runs: WorkflowRun[]): GateState {
  return {
    totalRuns: runs.length,
    pending: runs.filter(r => r.status !== 'completed').map(r => `${r.name}(${r.status})`),
    anchorComplete: runs.some(
      r =>
        r.name === ANCHOR_WORKFLOW && r.status === 'completed' && r.conclusion !== 'startup_failure'
    ),
    reviewComplete: runs.some(
      r =>
        r.name === REVIEW_WORKFLOW && r.status === 'completed' && r.conclusion !== 'startup_failure'
    ),
    startupFailures: runs
      .filter(r => r.conclusion === 'startup_failure')
      .map(r => ({ name: r.name, id: r.id })),
  };
}

/**
 * The anchor-complete-and-nothing-pending condition alone — the release
 * condition before the review-run assertion existed. This is the moment the
 * review-run grace clock starts (see `REVIEW_RUN_GRACE_MS`): CI has gone
 * quiet, so from here the gate is waiting on the review run alone.
 *
 * A review run that HAS been created (queued or in_progress) sits in
 * `pending`, so this is false while it runs: the grace clock never starts or
 * resets on an in-flight review, because an in-flight run is proof of
 * dispatch and the grace exists only for the never-created case. A
 * slow-but-dispatched review is therefore bounded by MAX_WAIT_MS alone, by
 * design — pinned by the waitForCi test "waits for a review run that appears
 * in flight and releases only once it completes".
 */
export function isCiSettled(state: GateState): boolean {
  return state.totalRuns > 0 && state.anchorComplete && state.pending.length === 0;
}

/**
 * Both conditions are required, and each covers the other's blind spot.
 *
 * `anchorComplete` alone was the old gate: it can't release early (a run that
 * doesn't exist yet reports nothing), but it assumes `CI` finishes last — an
 * assumption resting on one measurement from one docs-only push. A slower check
 * that hasn't registered when CI completes would hand off to `--watch` against a
 * partial list, which is the premature-`CI_COMPLETE` bug the gate exists to kill.
 *
 * "Nothing pending" alone fixes that but releases immediately in the window
 * before the anchor run has been created — every run that exists so far is a
 * fast one, and they're all terminal.
 *
 * Together: the anchor pins the floor, the pending check catches anything slower.
 *
 * A third blind spot survives both: "nothing pending" cannot see a run that
 * has not been CREATED yet, so a review workflow that has not dispatched at
 * all reads as nothing left to wait for — the anchor-plus-pending state above
 * is satisfied vacuously. The review run is therefore asserted POSITIVELY —
 * it must exist for this SHA and have reached `completed` — rather than
 * inferred from its absence off the pending list.
 */
export function isReleasable(state: GateState): boolean {
  return isCiSettled(state) && state.reviewComplete;
}

export interface GateArgs {
  prNumber: number;
  sha: string;
}

/**
 * Bound on the local existence check. Unlike the fetches below, a timeout
 * here is answered as "exists" rather than folded into the not-found path —
 * see the catch for why the two answers must differ.
 */
export const COMMIT_CHECK_TIMEOUT_MS = 15_000;

/**
 * Whether the SHA names a commit in this repo.
 *
 * The format check alone is not enough, and the gap is not hypothetical: a SHA
 * transcribed by hand from an abbreviated `git commit` line — the remaining
 * characters filled in from nowhere — is still 40 hex characters. It passes
 * `FULL_SHA`, matches nothing in the runs API, and the gate then waits out its
 * ENTIRE timeout on a commit that does not exist. Resolving it locally costs one
 * `git cat-file` and turns that into an instant error.
 */
export function gitHasCommit(sha: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], {
      stdio: 'ignore',
      timeout: COMMIT_CHECK_TIMEOUT_MS,
    });
    return true;
  } catch (error) {
    // A TIMEOUT is "could not check", not "does not exist" — and the two must
    // not share an answer, because `false` here hard-aborts gate arming with a
    // message telling the caller to use `$(git rev-parse HEAD)`, which is
    // exactly what they did. Answer true and let the runs-API polling be the
    // arbiter, matching how `fetchPrHeadSha`/`classifyHeadSha` treat their own
    // "could not tell" below. A genuinely absent object fails this check fast;
    // a slow one means git is busy (repack/gc, disk contention), not that the
    // commit is missing.
    if (isTimeoutKill(error)) return true;
    return false;
  }
}

/**
 * The PR number arrives already parsed by `parsePrNumber` (the shared `gh:*`
 * validator, which enforces `min: 1`), so only the SHA needs checking here.
 */
export function validateGateArgs(
  prNumber: number,
  shaInput: string | undefined,
  commitExists: (sha: string) => boolean = gitHasCommit
): GateArgs {
  // Normalize case rather than rejecting it: `git cat-file` is case-sensitive
  // while the runs API's head_sha match is not, so an uppercase SHA would
  // resolve in one lookup and not the other.
  const sha = shaInput?.toLowerCase();
  // The messages below name the command substitution rather than describing the
  // value: every bad SHA so far came from transcribing one by hand.
  // runCiGate handles an absent --sha before calling this, so the branch below
  // rejects a present-but-empty one: an empty value means the caller's
  // substitution misfired, and defaulting it to the head would hide that. The
  // test "rejects a present-but-empty --sha" pins it.
  if (sha === undefined || sha === '') {
    throw new UsageError('--sha is required — pass `$(git rev-parse HEAD)` right after pushing');
  }
  if (!FULL_SHA.test(sha)) {
    throw new UsageError(
      `--sha must be the full 40-character SHA, got "${sha}" (${sha.length} chars). ` +
        'The runs API matches nothing on an abbreviated SHA, so the gate would wait forever. ' +
        'Use `git rev-parse HEAD`.'
    );
  }
  if (!commitExists(sha)) {
    throw new UsageError(
      `--sha ${sha} is well-formed but does not name a commit in this repo. ` +
        'The runs API will never match it, so the gate would wait out its full timeout. ' +
        'Use `$(git rev-parse HEAD)` rather than completing an abbreviated SHA by hand.'
    );
  }
  return { prNumber, sha };
}

/** Bound on the head lookup; a hang must degrade to fail-open, not to silence. */
export const HEAD_FETCH_TIMEOUT_MS = 15_000;

/** Reads the PR's head SHA, or `undefined` when it cannot be read at all. */
export function fetchPrHeadSha(prNumber: number): string | undefined {
  let raw: string;
  try {
    raw = execFileSync('gh', ['api', `repos/${REPO}/pulls/${prNumber}`, '--jq', '.head.sha'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      // A hang here would block the whole process synchronously. Bounded so it
      // degrades into the fail-open path (which says so) instead of silence.
      timeout: HEAD_FETCH_TIMEOUT_MS,
    });
  } catch {
    return undefined;
  }
  const sha = raw.trim().toLowerCase();
  return FULL_SHA.test(sha) ? sha : undefined;
}

export type HeadShaVerdict =
  { kind: 'match' } | { kind: 'unknown' } | { kind: 'mismatch'; prHead: string };

/**
 * Whether `--sha` is the SHA this PR actually points at.
 *
 * Closes the one window the substitution opened. `$(git rev-parse HEAD)`
 * resolves when the Monitor runs, not when you pushed, so anything moving `HEAD`
 * in between — a branch checkout to file a tracker task, or a shell cwd in a
 * different checkout than the worktree holding the branch — makes the gate
 * watch a different commit. Neither `FULL_SHA` nor `gitHasCommit`
 * catches it: a moved `HEAD` still names a real local commit, so it validates
 * cleanly and the gate then waits on the wrong SHA in silence — the failure
 * this check itself now prevents.
 *
 * `undefined` means "could not tell" and is treated as fine. This check is a
 * safety net, not a gate on the gate: a `gh` hiccup must never stop a monitor
 * from arming, because the failure it prevents is rarer than the failure of
 * refusing to watch CI at all.
 */
export function classifyHeadSha(sha: string, prHead: string | undefined): HeadShaVerdict {
  if (prHead === undefined) return { kind: 'unknown' };
  return prHead === sha ? { kind: 'match' } : { kind: 'mismatch', prHead };
}

/**
 * Classify, and on a mismatch re-read once before believing it.
 *
 * The first read can legitimately trail a just-landed push (see
 * `HEAD_RECHECK_MS` for the measurement). Genuine drift — a `HEAD` that moved
 * to another branch — does not resolve itself, so the second read still
 * disagrees and the refusal stands.
 */
export async function confirmHeadSha(
  sha: string,
  prNumber: number,
  fetch: (prNumber: number) => string | undefined,
  wait: (ms: number) => Promise<void>
): Promise<HeadShaVerdict> {
  // Catch here rather than trusting the injected fetcher. `fetchPrHeadSha`
  // already returns undefined on failure, but the fail-open promise belongs to
  // THIS function — an override that throws would otherwise surface as a stack
  // trace and stop the monitor arming, which is the opposite of the guarantee.
  const read = (): string | undefined => {
    try {
      return fetch(prNumber);
    } catch {
      return undefined;
    }
  };
  const first = classifyHeadSha(sha, read());
  if (first.kind !== 'mismatch') return first;
  await wait(GATE_DEFAULTS.HEAD_RECHECK_MS);
  return classifyHeadSha(sha, read());
}

export function describeHeadMismatch(prNumber: number, sha: string, prHead: string): string {
  // Deliberately does NOT assert the cause. The likeliest is that HEAD moved
  // between push and arm, but a mismatch surviving the re-check could also be
  // replication lag beyond HEAD_RECHECK_MS, whose bound comes from one
  // measurement rather than a distribution. Naming a cause we cannot observe
  // would send the reader after the wrong fix (`00-critical.md` § Don't Present
  // Speculation as Fact), so the message states what IS known and offers the
  // common cause as a candidate.
  return (
    `--sha ${sha} is not the head of PR #${prNumber}, which points at ${prHead}. ` +
    'The gate re-read once and still disagrees. Most often HEAD moved between the ' +
    'push and the arm (a branch checkout does it); an unusually slow GitHub ' +
    'replication is the other candidate. Nothing else would have caught either: ' +
    "the SHA is real, so the gate would have waited on another commit's CI and " +
    "reported this PR's checks beside it. Confirm with `git rev-parse HEAD` and " +
    '`gh pr view ' +
    `${prNumber} --json headRefOid\`, then re-arm.`
  );
}

/**
 * The API page size, and the point at which the result may be truncated.
 *
 * One PR SHA accrues 2–3 runs here, so 100 is ~30× headroom — but truncation
 * would be invisible AND unsafe: a pending or `startup_failure` run on page 2
 * would never be seen, and the gate could release early on a partial list.
 * `fetchRuns` warns at the ceiling rather than paginating, because a full page
 * means something unusual is happening (manual dispatch, a rerun storm) that a
 * human should look at, not something to silently absorb.
 */
export const RUNS_PAGE_SIZE = 100;

/**
 * Bound on each poll's runs lookup, matching `HEAD_FETCH_TIMEOUT_MS`.
 *
 * This call is synchronous and sits inside the poll loop, so a HUNG `gh api`
 * (as opposed to a failing one) blocks the loop entirely: no further polls, and
 * no heartbeat — the "a broken gate must not look like a slow one" promise fails
 * for exactly the hang shape. Bounded, a hang becomes an ordinary `GhApiError`
 * that the loop's failure reporting already prints.
 */
export const RUNS_FETCH_TIMEOUT_MS = 15_000;

export function fetchRuns(
  sha: string,
  warn: (message: string) => void = console.warn
): WorkflowRun[] {
  const raw = ghCall(
    [
      'api',
      `repos/${REPO}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=${RUNS_PAGE_SIZE}`,
      '--jq',
      '.workflow_runs',
    ],
    RUNS_FETCH_TIMEOUT_MS
  );
  let runs: WorkflowRun[];
  try {
    runs = JSON.parse(raw) as WorkflowRun[];
  } catch {
    throw new GhApiError(`unparseable response: ${raw.trim().slice(0, 120)}`);
  }
  if (runs.length >= RUNS_PAGE_SIZE) {
    warn(
      `⚠️  ${runs.length} workflow runs on this SHA — at the ${RUNS_PAGE_SIZE}-run page ceiling. ` +
        'Runs beyond page 1 are invisible to the gate, so it may release on a partial list.'
    );
  }
  return runs;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export interface WaitDeps {
  fetch: (sha: string) => WorkflowRun[];
  now: () => number;
  wait: (ms: number) => Promise<void>;
  log: (message: string) => void;
  /** Consulted only when the review grace expires, never on a normal poll. */
  crossCheckReview: (sha: string) => ReviewSighting;
}

export type WaitOutcome = 'releasable' | 'startup-failure' | 'review-missing' | 'timeout';

/**
 * One sentinel per outcome, so absence of `CI_COMPLETE` is not the only signal.
 *
 * Under the bash gate this replaces, absence WAS the signal — that loop had no
 * timeout of its own, so the only way not to see `CI_COMPLETE` was Monitor hard-
 * killing the process at 30 minutes. This gate gives up at 25, which means it
 * always reaches the print. Emitting `CI_COMPLETE` for a give-up would let a
 * reader scanning for the sentinel read "gave up without CI ever finishing" as a
 * normal completion — the exact ambiguity this command exists to remove.
 *
 * `review-missing` covers the same shape for the positive review-run
 * assertion: CI can settle while the review workflow has not dispatched at
 * all, and that is a distinct failure from both a genuine timeout and a
 * startup failure, so it gets its own sentinel rather than folding into either.
 */
export const SENTINELS: Record<WaitOutcome, string> = {
  releasable: 'CI_COMPLETE',
  timeout: 'CI_GATE_TIMEOUT',
  'startup-failure': 'CI_GATE_STARTUP_FAILURE',
  'review-missing': 'CI_GATE_REVIEW_MISSING',
};

/**
 * Whether a failure at this consecutive-count should be reported. The first
 * always is — a broken gate must be visible immediately — and then every Nth,
 * so a sustained auth failure doesn't emit a line every 30 seconds.
 */
export function shouldReportError(consecutiveErrors: number): boolean {
  return consecutiveErrors === 1 || consecutiveErrors % GATE_DEFAULTS.ERROR_REPEAT_EVERY === 0;
}

/** What the heartbeat says about the current poll, including "we have no data". */
export function describeWaitState(state: GateState | undefined): string {
  if (state === undefined) return 'no data (gh api failing)';
  if (state.totalRuns === 0) return 'no runs registered yet';
  const pending = state.pending.length > 0 ? state.pending.join(', ') : 'none';
  return (
    `pending: ${pending}; anchor ${state.anchorComplete ? 'done' : 'not done'}` +
    `; review ${state.reviewComplete ? 'done' : 'not done'}`
  );
}

/** One poll: the fetched state, or undefined when `gh api` failed (already reported). */
function pollOnce(
  sha: string,
  deps: WaitDeps,
  errors: { consecutive: number }
): GateState | undefined {
  try {
    const state = parseGateState(deps.fetch(sha));
    if (errors.consecutive > 0) {
      deps.log(`✓ gh api recovered after ${errors.consecutive} failure(s)`);
      errors.consecutive = 0;
    }
    return state;
  } catch (error) {
    errors.consecutive += 1;
    if (shouldReportError(errors.consecutive)) {
      const detail = error instanceof Error ? error.message : String(error);
      deps.log(`⚠️  gh api failed (${errors.consecutive}x): ${detail}`);
    }
    return undefined;
  }
}

/**
 * Tracks the review-run grace clock across polls, and reports whether it has
 * expired. Isolated from `waitForCi` to keep that function's branching within
 * the lint budget; the three rules below are the whole contract:
 *
 * - A poll that fails (`state === undefined`) leaves the clock untouched — it
 *   carries no fresh information either way.
 * - A poll that shows CI no longer settled resets the clock: a CI rerun going
 *   back in flight means the gate is not yet waiting on the review run alone.
 *   The same holds while the review run itself is queued or in progress: it
 *   sits in `pending`, so `isCiSettled` is false (see its JSDoc).
 * - A poll that shows CI settled starts the clock on its FIRST such poll
 *   (`??` on the carried value) and reports expiry once `REVIEW_RUN_GRACE_MS` has elapsed.
 */
function trackReviewGrace(
  state: GateState | undefined,
  ciSettledAt: number | undefined,
  now: number
): { ciSettledAt: number | undefined; graceExpired: boolean } {
  if (state === undefined) return { ciSettledAt, graceExpired: false };
  if (!isCiSettled(state)) return { ciSettledAt: undefined, graceExpired: false };
  const settledAt = ciSettledAt ?? now;
  return {
    ciSettledAt: settledAt,
    graceExpired: now - settledAt >= GATE_DEFAULTS.REVIEW_RUN_GRACE_MS,
  };
}

/**
 * One poll's grace bookkeeping: advances the clock (`trackReviewGrace`) and,
 * on expiry, confirms the verdict against the check-runs view
 * (`resolveExpiredGrace`). Returns the outcome to exit with, or none to keep
 * polling; a review seen in flight there restarts the grace clock. Kept out of
 * `waitForCi` to hold that function within its cognitive-complexity budget.
 */
function advanceReviewGrace(
  sha: string,
  state: GateState | undefined,
  ciSettledAt: number | undefined,
  deps: WaitDeps
): { ciSettledAt: number | undefined; outcome?: WaitOutcome } {
  const grace = trackReviewGrace(state, ciSettledAt, deps.now());
  if (!grace.graceExpired) return { ciSettledAt: grace.ciSettledAt };
  const verdict = resolveExpiredGrace(() => deps.crossCheckReview(sha), {
    workflowName: REVIEW_WORKFLOW,
    graceMinutes: Math.round(GATE_DEFAULTS.REVIEW_RUN_GRACE_MS / 60_000),
    log: deps.log,
  });
  return verdict === 'keep-waiting'
    ? { ciSettledAt: undefined }
    : { ciSettledAt: grace.ciSettledAt, outcome: verdict };
}

/**
 * Poll until the gate releases, a run dies before dispatch, the review run
 * fails to appear within its grace window, or we run out of time.
 *
 * `startup-failure` exits early on purpose: such a run is terminal the instant it
 * appears and creates zero jobs, so it is invisible in `gh pr checks` — waiting
 * out the full timeout on it tells you nothing you don't already know.
 *
 * The startup-failure check deliberately spans EVERY workflow on the SHA, not
 * just the anchor. A run dying before dispatch is an Actions-infrastructure
 * signal, and its blast radius is never known to be one workflow; surfacing it
 * immediately is more useful than waiting to see whether the anchor survives.
 * The message names which workflow died, and the final `gh pr checks` report
 * still prints, so nothing is lost if the rest of the run turns out healthy.
 *
 * `review-missing` exits once CI has settled (`isCiSettled`) but the review
 * run has not appeared within `REVIEW_RUN_GRACE_MS` of that settling — timed
 * from the first poll that observed settlement, not from gate start, since a
 * run that had not been created yet is exactly the blind spot `isReleasable`
 * closes. See `trackReviewGrace` for the clock's exact rules.
 *
 * At expiry the verdict is first confirmed against the check-runs view
 * (`resolveExpiredGrace`), because the runs list is a search index that can
 * omit a completed run: a completed `claude-review` there releases the gate,
 * and an in-flight one restarts the grace clock and keeps polling.
 */
export async function waitForCi(sha: string, deps: WaitDeps): Promise<WaitOutcome> {
  const started = deps.now();
  const errors = { consecutive: 0 };
  let lastHeartbeat = started;
  let ciSettledAt: number | undefined;

  for (;;) {
    const state = pollOnce(sha, deps, errors);

    if (state !== undefined && state.startupFailures.length > 0) {
      // The rerun command is spelled out because the doc's outcome table
      // prescribes exactly this fix; making the reader go find the run id in a
      // separate SHA-pinned query would leave the message loud but not actionable.
      const failed = state.startupFailures.map(f => `${f.name} (run ${f.id})`).join(', ');
      const rerun = state.startupFailures.map(f => `gh run rerun ${f.id}`).join(' && ');
      deps.log(
        `❌ workflow run died before dispatch (startup_failure): ${failed}. ` +
          'It created zero jobs, so it is absent from `gh pr checks` entirely. ' +
          `Rerun with: ${rerun}`
      );
      return 'startup-failure';
    }
    if (state !== undefined && isReleasable(state)) return 'releasable';

    const grace = advanceReviewGrace(sha, state, ciSettledAt, deps);
    ciSettledAt = grace.ciSettledAt;
    if (grace.outcome !== undefined) return grace.outcome;

    const elapsed = deps.now() - started;
    if (elapsed >= GATE_DEFAULTS.MAX_WAIT_MS) {
      deps.log(
        `⏱️  gate gave up after ${Math.round(elapsed / 60_000)}m — CI never reached a releasable state. Re-arm.`
      );
      return 'timeout';
    }
    if (deps.now() - lastHeartbeat >= GATE_DEFAULTS.HEARTBEAT_MS) {
      lastHeartbeat = deps.now();
      deps.log(`⏳ ${Math.round(elapsed / 60_000)}m — ${describeWaitState(state)}`);
    }

    await deps.wait(GATE_DEFAULTS.POLL_INTERVAL_MS);
  }
}

/**
 * Bound on the REPORT pass only. The watch pass is deliberately a long wait —
 * bounding it would defeat its purpose — so it stays unbounded and the bound
 * applies solely to the single `gh pr checks` call the agent reads.
 *
 * Deliberately looser than the 15s `gh api` bounds above: those fetch one JSON
 * document, while this renders the whole check list, and losing it costs the
 * agent the report the gate exists to produce. The bound is here to stop a
 * hang, not to enforce a latency budget.
 */
export const CHECKS_REPORT_TIMEOUT_MS = 60_000;

export function runChecks(prNumber: number, watch: boolean, log = console.log): void {
  const args = ['pr', 'checks', String(prNumber)];
  if (watch) args.push('--watch', '--interval=30');
  try {
    execFileSync('gh', args, {
      encoding: 'utf-8',
      // The watch pass is only a wait; the final pass is the report the agent reads.
      stdio: watch ? ['pipe', 'ignore', 'ignore'] : ['pipe', 'inherit', 'inherit'],
      timeout: watch ? undefined : CHECKS_REPORT_TIMEOUT_MS,
    });
  } catch (error) {
    // A NONZERO EXIT is expected and must be ignored: `gh pr checks` exits
    // non-zero whenever ANY check is red, including the intentional
    // `fixup-check` red on a fixup-bearing branch. That is a report, not a
    // failure of this command.
    //
    // A SPAWN failure is the opposite — `gh` missing from PATH or unauthorized
    // produces no report at all, so swallowing it would print nothing after
    // CI_COMPLETE and read as "no checks", which is the silent-failure mode
    // this command exists to eliminate.
    // `status` is the child's exit code, present only when a child actually ran.
    // A spawn failure leaves it absent (ENOENT carries `code`/`errno` instead).
    const { status, signal } = error as { status?: number | null; signal?: string | null };
    if (status === undefined || status === null) {
      const detail = error instanceof Error ? error.message : String(error);
      // A signal-killed child also reports a null status, so name the signal —
      // "killed by SIGKILL" and "gh is not on PATH" want different responses.
      const cause = signal !== undefined && signal !== null ? `killed by ${signal}` : detail;
      log(`⚠️  \`gh pr checks\` could not run: ${cause}`);
    }
  }
}

export interface GateRunDeps {
  wait: WaitDeps;
  checks: (prNumber: number, watch: boolean) => void;
  /** Pause between the watch handoff and the final report. See SETTLE_MS. */
  settle: (ms: number) => Promise<void>;
  log: (message: string) => void;
  commitExists: (sha: string) => boolean;
  prHead: (prNumber: number) => string | undefined;
  /** Injectable for tests; defaults to the live gh count. */
  reviewRounds: (prNumber: number, log: (message: string) => void) => void;
}

/**
 * `--sha` omitted: watch the PR's current head. Mirrors the harness
 * `pr-ci-wait` `resolve_sha`. An unreadable head and a head with no local
 * commit are both usage errors rather than a silent fall back to something
 * else, because the caller asked for "the head" and cannot be handed a guess.
 */
function resolveOmittedSha(
  prNumber: number,
  readHead: (prNumber: number) => string | undefined,
  commitExists: (sha: string) => boolean
): GateArgs {
  let head: string | undefined;
  try {
    head = readHead(prNumber);
  } catch {
    head = undefined;
  }
  if (head === undefined) {
    throw new UsageError(
      `--sha omitted and could not read the head of PR #${prNumber}. ` +
        'Pass `--sha $(git rev-parse HEAD)` instead.'
    );
  }
  if (!commitExists(head)) {
    throw new UsageError(
      `The head of PR #${prNumber} (${head}) does not name a local commit. ` +
        'Fetch first, or run from the checkout that holds the branch.'
    );
  }
  return { prNumber, sha: head };
}

async function verifyExplicitSha(
  args: GateArgs,
  prHead: (prNumber: number) => string | undefined,
  settle: (ms: number) => Promise<void>,
  log: (message: string) => void
): Promise<void> {
  const headVerdict = await confirmHeadSha(args.sha, args.prNumber, prHead, settle);
  if (headVerdict.kind === 'mismatch') {
    throw new UsageError(describeHeadMismatch(args.prNumber, args.sha, headVerdict.prHead));
  }
  if (headVerdict.kind === 'unknown') {
    // Say so rather than failing open in silence: "checked and matched" and
    // "could not check" are different states, and only one of them means the
    // drift protection was actually active for this arm.
    log('⚠️  Could not read the PR head; arming without the drift check.');
  }
}

export async function runCiGate(
  prNumber: number,
  options: { sha?: string },
  overrides: Partial<GateRunDeps> = {}
): Promise<void> {
  const log = overrides.log ?? ((message: string) => console.log(message));
  const checks = overrides.checks ?? ((pr: number, watch: boolean) => runChecks(pr, watch, log));
  const settle = overrides.settle ?? sleep;
  const prHead = overrides.prHead ?? fetchPrHeadSha;
  const commitExists = overrides.commitExists ?? gitHasCommit;
  const shaOmitted = options.sha === undefined;

  // The "Waiting" line comes BEFORE any synchronous network call (the head read
  // on the omitted path, the head check on the explicit one) on purpose. A hang
  // in either would otherwise produce zero output until the Monitor's external
  // kill — the exact "a broken gate looks like a slow one" shape this command
  // exists to remove.
  let args: GateArgs;
  if (shaOmitted) {
    log(`⏱️  Waiting for CI on PR #${prNumber} (resolving head)…`);
    args = resolveOmittedSha(prNumber, prHead, commitExists);
    log(`--sha omitted; using PR #${prNumber}'s head ${args.sha.slice(0, 8)}…`);
  } else {
    args = validateGateArgs(prNumber, options.sha, commitExists);
    log(`⏱️  Waiting for CI on PR #${args.prNumber} @ ${args.sha.slice(0, 8)}…`);
    // The omitted path skips this: its SHA IS the head, so there is nothing to compare.
    await verifyExplicitSha(args, prHead, settle, log);
  }

  const outcome = await waitForCi(
    args.sha,
    // `sha => fetchRuns(sha, log)`, not the bare reference: fetchRuns' page-
    // ceiling warning would otherwise fall back to its own console.warn default
    // and go to stderr, while every other diagnostic here goes through `log` to
    // stdout. That warning reports the one condition the gate structurally
    // cannot see past, so it must not be the one least likely to surface.
    overrides.wait ?? {
      fetch: (sha: string) => fetchRuns(sha, log),
      now: () => Date.now(),
      wait: sleep,
      log,
      crossCheckReview: fetchReviewCheckRun,
    }
  );

  // Every outcome reports the current check state — even a timeout or a
  // startup_failure, where what the checks DO say is the useful next datum.
  if (outcome === 'releasable') {
    checks(args.prNumber, true);
    // Carried from the bash gate this replaces, deliberately rather than by
    // inertia: `--watch` exits on ITS last poll, and the check-run list is the
    // same eventually-consistent surface whose indexing lag is documented in
    // docs/reference/tooling/pr-monitoring.md § Outcomes. Re-querying in
    // the same instant can read a list that has not caught up. Five seconds
    // is cheap against a ~20-minute wait.
    await settle(GATE_DEFAULTS.SETTLE_MS);
  }

  log(SENTINELS[outcome]);
  (overrides.reviewRounds ?? reportReviewRounds)(args.prNumber, log);
  checks(args.prNumber, false);

  if (outcome !== 'releasable') process.exitCode = 1;
}
