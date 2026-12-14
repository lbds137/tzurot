/**
 * The check-runs cross-check behind the gate's review-missing verdict.
 *
 * `gh:ci-gate` learns about the review run from `actions/runs?head_sha=`, a
 * search-indexed list that can omit a run which has in fact completed. The
 * commit's check-runs view is a per-commit ref lookup, a different read path,
 * so the gate consults it before declaring the review run missing.
 */

import { REPO } from './github-api.js';
import { ghCall } from './ghCall.js';

/**
 * The JOB id in `.github/workflows/claude-code-review.yml`. Check-runs carry
 * job names, not workflow names, so this differs from `REVIEW_WORKFLOW`.
 */
export const REVIEW_CHECK_NAME = 'claude-review';

/** Bound on the check-runs lookup, so a hang degrades to an `error` sighting. */
export const CHECK_RUNS_FETCH_TIMEOUT_MS = 15_000;

/** What the check-runs view shows for the review job on one SHA. */
export type ReviewSighting =
  | { kind: 'completed'; conclusion: string | null; runId: number | undefined }
  | { kind: 'in-flight'; status: string; runId: number | undefined }
  | { kind: 'absent' }
  | { kind: 'error'; detail: string };

interface CheckRunEntry {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  details_url?: string;
}

/** Only the Actions app's own check counts: another app could post a same-named one. */
function isReviewEntry(entry: unknown): entry is CheckRunEntry {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  const app = e.app as { slug?: unknown } | null | undefined;
  return (
    e.name === REVIEW_CHECK_NAME &&
    app?.slug === 'github-actions' &&
    typeof e.id === 'number' &&
    typeof e.status === 'string'
  );
}

function parseRunId(detailsUrl: string | undefined): number | undefined {
  const match = /\/actions\/runs\/(\d+)\//.exec(detailsUrl ?? '');
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/**
 * Pure. An in-flight entry outranks a completed one (a rerun in progress is
 * proof of dispatch, and mirrors how `isCiSettled` treats a pending run);
 * among completed entries the highest `id` (the newest check-run) is reported.
 */
export function classifyReviewCheckRuns(checkRuns: unknown[]): ReviewSighting {
  const entries = checkRuns.filter(isReviewEntry);
  const inFlight = entries.find(e => e.status !== 'completed');
  if (inFlight !== undefined) {
    return { kind: 'in-flight', status: inFlight.status, runId: parseRunId(inFlight.details_url) };
  }
  if (entries.length === 0) return { kind: 'absent' };
  const newest = entries.reduce((a, b) => (b.id > a.id ? b : a));
  return {
    kind: 'completed',
    conclusion: newest.conclusion,
    runId: parseRunId(newest.details_url),
  };
}

/**
 * Reads the review job's check-runs for the SHA and classifies them. Any
 * failure (gh error, unparseable output, a non-array body) becomes an `error`
 * sighting instead of a throw; the reviewCheckRun test "does not throw ..."
 * pins that.
 */
export function fetchReviewCheckRun(sha: string): ReviewSighting {
  try {
    const raw = ghCall(
      [
        'api',
        // filter=all: the default (latest) ranks server-side and could hide an
        // older in-flight rerun from the in-flight-outranks-completed rule below.
        `repos/${REPO}/commits/${encodeURIComponent(sha)}/check-runs?check_name=${REVIEW_CHECK_NAME}&per_page=100&filter=all`,
        '--jq',
        '.check_runs',
      ],
      CHECK_RUNS_FETCH_TIMEOUT_MS
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { kind: 'error', detail: `unparseable response: ${raw.trim().slice(0, 120)}` };
    }
    if (!Array.isArray(parsed)) {
      return { kind: 'error', detail: 'expected an array of check-runs' };
    }
    return classifyReviewCheckRuns(parsed);
  } catch (error) {
    return { kind: 'error', detail: error instanceof Error ? error.message : String(error) };
  }
}

export type ExpiredGraceVerdict = 'releasable' | 'review-missing' | 'keep-waiting';

/**
 * Decides what an expired review grace means, given the check-runs view.
 *
 * The runs list is a search index and can omit a run that completed; the
 * check-runs view is a per-commit ref lookup. A completed `claude-review`
 * there releases the gate. An in-flight one is proof the workflow dispatched,
 * so the gate keeps waiting (MAX_WAIT_MS still bounds it). Only when neither
 * source shows the run, or the cross-check itself failed, is the verdict
 * `review-missing`, and the message says which of the two it was.
 *
 * An injected `crossCheck` that throws is folded into an `error` sighting,
 * the same fail-safe stance `confirmHeadSha` takes with its fetcher.
 */
export function resolveExpiredGrace(
  crossCheck: () => ReviewSighting,
  ctx: { workflowName: string; graceMinutes: number; log: (message: string) => void }
): ExpiredGraceVerdict {
  const { workflowName, graceMinutes, log } = ctx;
  let sighting: ReviewSighting;
  try {
    sighting = crossCheck();
  } catch (error) {
    sighting = { kind: 'error', detail: error instanceof Error ? error.message : String(error) };
  }
  const runSuffix =
    (sighting.kind === 'completed' || sighting.kind === 'in-flight') && sighting.runId !== undefined
      ? ` in run ${sighting.runId}`
      : '';

  switch (sighting.kind) {
    case 'completed':
      log(
        `⚠️  The runs list (actions/runs?head_sha=) has no "${workflowName}" run for this SHA, ` +
          `but the check-runs view shows ${REVIEW_CHECK_NAME} completed ` +
          `(${sighting.conclusion ?? 'no conclusion'})${runSuffix}. Releasing on the check-runs view.`
      );
      return 'releasable';
    case 'in-flight':
      log(
        `⏳ The runs list omits the "${workflowName}" run, but the check-runs view shows ` +
          `${REVIEW_CHECK_NAME} ${sighting.status}${runSuffix}; waiting on it.`
      );
      return 'keep-waiting';
    case 'absent':
      log(
        `❌ CI finished but no "${workflowName}" run exists for this SHA after ${graceMinutes}m — ` +
          'neither the runs list (actions/runs?head_sha=) nor the check-runs view shows one. ' +
          'Nothing ran, so there is nothing to rerun: re-query the run list; if it is still ' +
          'absent, the workflow did not dispatch — check its on: filter against the PR event ' +
          '(docs/reference/tooling/pr-monitoring.md § Outcomes).'
      );
      return 'review-missing';
    case 'error':
      log(
        `❌ CI finished but the runs list has no "${workflowName}" run for this SHA after ` +
          `${graceMinutes}m, and the check-runs cross-check failed (${sighting.detail}), so ` +
          'non-dispatch is unconfirmed: re-query with `gh pr checks <N>` (the report below) ' +
          'before concluding the workflow did not dispatch.'
      );
      return 'review-missing';
  }
}
