# PR Monitoring — gate reasoning and fire-time procedure

The arming constraints live in `.claude/rules/05-tooling.md` § PR Monitoring
(slimmed to the arming rules); this page holds the reasoning behind them AND
the fire-time procedure, for whoever is handling a fired monitor or changing
the invocation or the gate (`packages/tooling/src/gh/ci-gate.ts`, behaviour
pinned by `ci-gate.test.ts`).

## The `-C "$(git rev-parse --show-toplevel)"` root anchor

The Monitor runs in a subprocess whose cwd is not guaranteed to be the
checkout, and a bare `pnpm ops` from a subdirectory exits 254 with
`Command "ops" not found`. `git rev-parse --show-toplevel` resolves from any
subdirectory of the checkout that holds the branch — including a worktree,
where it returns the WORKTREE root, not the main checkout.

## Why the SHA is a substitution, never a pasted value

A hand-completed SHA passes any format check, so the gate refuses one that
names no local commit (`git cat-file`) rather than watching it. The
substitution removes the transcription step entirely.

The substitution resolves when the Monitor executes, not when you pushed. Two
things change what it resolves to:

- a branch hop in that checkout between the push and the arm (filing a tracker
  task between pushes is the usual one);
- a shell whose cwd is a different checkout than the worktree holding the
  branch — the substitution runs in the persistent shell cwd, so a
  worktree-held branch armed from the repo root resolves the main checkout's
  `HEAD`.

Either value still names a real local commit, so the `git cat-file` check
passes. The gate then reads the PR's head SHA from GitHub and refuses a
`--sha` that is not it, printing both, so the cost is a re-arm rather than a
mis-watch. That head read is fail-open — when GitHub cannot be read the gate
arms anyway and prints that the drift check did not run — which is why arming
promptly still matters. Omitting `--sha` watches the PR's current head instead,
so no drift check is needed (the SHA is the head); the canonical command above
is unchanged. An EMPTY `--sha` is refused rather than defaulted: it means the
caller's substitution misfired. Omitting it right after a push gives up the
"the commit I just pushed" guarantee: GitHub may not have indexed the push yet,
so the gate can watch the previous head. Use the explicit form right after a push.

## Waiting

A `sleep` and a hand-written poll loop were both measured emitting a premature
`CI_COMPLETE`; the gate waits for the `CI` run to complete and for nothing else
on that SHA to be in flight before handing off to `gh pr checks --watch`. It
also asserts that a `Claude Code Review` run exists for the SHA and has
completed — a run that has not been created yet is invisible to the in-flight
check, so inferring quiescence from its absence released the gate before the
review had posted; if none appears within `REVIEW_RUN_GRACE_MS` of CI
settling, the gate first checks the commit's check-runs view (a ref lookup,
unlike the search-indexed runs list, which can omit a completed run): a
completed `claude-review` there releases the gate, and an in-flight one keeps
it waiting. Only when neither source shows the run (or the cross-check errors,
which the message names) does it print `CI_GATE_REVIEW_MISSING` and exit
non-zero.

## When the monitor fires — the four steps

All four must happen — do not stop after step 1 even if every check passed:

1. Note the final CI state from `gh pr checks N`, **and run the SHA-pinned
   run-list query in § Outcomes below**. Numbers and enumerations in the PR
   body and the commit body are re-derived against the head REF
   (`git grep <pat> HEAD`, `git show HEAD:<path>`), never the working tree.
2. Fetch new reviewer feedback from all **three** endpoints
   (`gh api /issues/N/comments` does not cover them together):
   - `pnpm ops gh:pr-comments N` — conversation + inline line-level review
     comments (where human reviewers leave blocking feedback)
   - `pnpm ops gh:pr-reviews N` — review summaries (Approve / Request Changes /
     Comment)
   - `pnpm ops gh:pr-info N` — PR-level state

   Track the last reported comment's timestamp so a later push doesn't
   re-report it, and **include human reviewers** alongside the bots.
   **claude-review health**: a green check means the action _completed_, not
   that a body was posted — if no new `claude[bot]` comment exists after a
   green run, `gh run rerun <run-id>` before proceeding.

3. In one concise message, report CI pass/fail **and** any new review findings
   (blocking vs. non-blocking); if there are no new reviews, say so. **Read
   every `###` section of each review body — do not rely on the trailing
   Summary** — and every `claude[bot]` entry when there are several.

4. **Apply review feedback — invoke `/tzurot-review-response` first, before
   touching anything.**

If CI fails or CodeQL flags a new alert, surface it via `PushNotification`.

## Outcomes — read WHICH sentinel printed

Only the first means CI finished:

- `CI_COMPLETE` — CI finished, nothing else was in flight, and the review run
  completed → proceed to the review fetch
- `CI_GATE_TIMEOUT` — the gate gave up at 25 min → re-arm; do NOT assume CI
  passed
- `CI_GATE_STARTUP_FAILURE` — a run died before dispatch (invisible in
  `gh pr checks`) → `gh run rerun <run-id>`, then re-arm
- `CI_GATE_REVIEW_MISSING` — CI finished but neither the runs list nor the
  check-runs view showed a `Claude Code Review` run for the SHA within the
  5-min grace, or the cross-check errored (the message says which) →
  re-query with `gh pr checks <N>` or the run by id before concluding
  non-dispatch; if it is still absent, close and reopen the PR
  (`gh pr close <N> && gh pr reopen <N>`) to re-dispatch the review
  (`.github/workflows/claude-code-review.yml` triggers on `reopened` in
  `on.pull_request.types`). If that still does not dispatch a run, check the
  workflow's `on:` filter against the PR event
- _none of them_ — the Monitor's own 30-min `timeout_ms` killed the process →
  re-arm

**A green `gh pr checks` list is not proof CI ran.** A run that dies before
dispatch (`startup_failure`) creates zero check-runs, so it is absent from the
list while the surviving workflows print green. Confirm the run list for the
head SHA:

```bash
pnpm ops gh:runs-for-sha
```

It prints one line per run (`<status> <conclusion> <name> <run id>`) and
cross-checks `head_branch` when `head_sha` comes back empty. Its outcome is
signalled by a sentinel, and exits 0 on every outcome:

- no sentinel: the head_sha index returned these runs, and that is the list.
  Only the head_sha query was checked for this case, so a partly indexed list
  (some workflows missing) is possible though not observed. A missing expected
  workflow (CI, Claude Code Review) is not proof of non-dispatch: cross-check it
  with `gh pr checks <N>`.
- `RUNS_INDEX_GAP`: `head_sha` returned nothing but `head_branch` shows runs for
  this SHA; those runs are the truth, and `head_sha` is unreliable right now.
- `RUNS_NOT_INDEXED_YET`: the SHA was pushed under 10 minutes ago, so the empty
  result is not evidence. Re-query in a minute. The age is the push time from
  the branch's activity feed; when the feed has no push for the SHA, the commit
  date is used instead and the line says so (`committed N min ago (push time
unavailable)`). The commit date comes from local git first, then the commits
  API.
- `RUNS_ABSENT_UNCONFIRMED`: neither query shows a run. When no clock can date
  the SHA (not in the activity feed, local git, or the commits API), the line
  says `age is unknown` and says re-querying will not settle it: it is never
  `RUNS_NOT_INDEXED_YET`, so an unknown age never asks for a re-query. Otherwise
  the line names the clock that decided the age. When `head_branch` was checked,
  it also says that check covers only the newest 100 runs on that branch.
  `head_sha` has held **permanent** false absences, so confirm with
  `gh pr checks <N>` or a run by id (`gh run view <id>`) before concluding
  non-dispatch.

**An empty `head_sha` result is not evidence at any age**: it has stayed empty
for more than 10 minutes after the run completed. Don't substitute a
client-side filter over `gh run list`, and don't use `gh run list --branch`
either: both returned the same false absence in that window. Anything not
`completed success` (or `skipped`) is a finding; **pin on the SHA, never a
timestamp window**.

**A red check with zero steps never ran — that's infrastructure, not your
diff**, and is rerun-eligible per `00-critical.md`'s failure-shape table.
`gh pr checks` renders it like a real failure, so read the step count when a
job fails without an obvious cause:

```bash
gh api "repos/{owner}/{repo}/actions/runs/<run-id>/jobs?per_page=100" \
  --jq '.jobs[] | "\(.conclusion // "-") steps=\(.steps | length) \(.name)"'
```

**Wait on the gate, never on a `sleep` or a hand-written poll loop** — both
were measured emitting a premature `CI_COMPLETE`.

**"Monitor script failed (exit 1)" can be cosmetic**: the final
`gh pr checks` exits non-zero whenever ANY check is red, and `fixup-check` is
intentionally red on a fixup-bearing branch until autosquash — read the event
stream for the outcome.

## The review-round count

After the sentinel, the gate counts claude-review cycles on the PR. From ≥1
cycle it prints `📋 REVIEW ROUNDS ARE DISPATCH WORK` — the trigger for
`/tzurot-review-response` § 3a: batch the round's findings into ONE worker
dispatch. At ≥6 it also prints `⚠️ REVIEW_ROUND_CAP` — the trigger for § 5a:
stop iterating in this context and hand the open findings to a fresh-context
implementer or the owner. An `unavailable` line means the count did not run,
not that the PR is under the cap.

The count is advisory and fail-open. One known inflation: a PR editing the
claude workflow files still creates a review-workflow run per push while the
action self-skips, so a workflow-sync PR can trip `REVIEW_ROUND_CAP` on push
churn rather than real rounds.

## Re-surfaced comments after a restart

The last-reported-comment timestamp lives in conversation state, so after a
session restart a re-fetch may re-surface already-reported comments once —
expected, not a dedup bug.

## Merge mechanics

When a merge follows a verification run in the same turn (a re-fetched check
list, a review re-read), chain them with `&&` so a failed check halts before
the destructive step. When the target branch moved under a long-lived feature
branch, re-derive diffstats and counts against the MERGE-BASE, not the
target's current HEAD.
