#!/bin/bash
# Fixture check for develop-code-commit-guard.sh — run after ANY edit to the
# hook. Asserts the exit-code table over the command shapes that have
# historically been missed: the first live-probe round only exercised
# single-line `-m "..."` commits and shipped a strip step that silently
# no-opped on the repo's canonical heredoc commit format.
#
# Colocated with the hook (not packages/tooling) because it IS the hook's
# verification mechanism — a bash exit-code harness over a bash hook, run
# manually on hook edits, with no ops-CLI surface.
#
# Usage: .claude/hooks/develop-code-commit-guard.probe.sh   (from repo root)

set -uo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOOK="$SCRIPT_DIR/develop-code-commit-guard.sh"
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)

TMP_BASE=$(mktemp -d)
# The header-check ack key is date-scoped (UTC day), not per-run: without a
# per-run ack file here, a second run of this probe on the same day would
# find every header block already acked from the first run and silently pass
# every header case. TMP_BASE is fresh per invocation and removed by the EXIT
# trap, so this file never survives across runs.
export DEVELOP_COMMIT_HEADER_ACK_FILE="$TMP_BASE/commit-header-ack"
WT="$TMP_BASE/probe-wt"
FEATURE_WT="$TMP_BASE/probe-feature-wt"
MAIN_WT="$TMP_BASE/probe-main-wt"
# A develop worktree NESTED inside the feature worktree, under `.claude/worktrees/`
# (gitignored there, so it does not dirty the feature tree): the target of the
# relative-cd row, reachable from FEATURE_WT with no `..` step.
NESTED_REL=".claude/worktrees/probe-nested-dev"
NESTED_WT="$FEATURE_WT/$NESTED_REL"
CREATED_BRANCHES=""
cleanup() {
  git -C "$REPO_ROOT" worktree remove "$WT" --force 2>/dev/null
  # The nested one lives inside FEATURE_WT, so it goes first.
  git -C "$REPO_ROOT" worktree remove "$NESTED_WT" --force 2>/dev/null
  git -C "$REPO_ROOT" worktree remove "$FEATURE_WT" --force 2>/dev/null
  git -C "$REPO_ROOT" worktree remove "$MAIN_WT" --force 2>/dev/null
  git -C "$REPO_ROOT" branch -D probe/feature-fixture 2>/dev/null
  # A failed delete here is the one cleanup failure worth SAYING, because these
  # names are `develop`/`main`: if worktree removal above lost a race, the branch
  # is still checked out and this silently no-ops, leaving a stray one behind for
  # the rest of the job. Loud beats swallowed — everything else here is
  # best-effort by design.
  for b in $CREATED_BRANCHES; do
    git -C "$REPO_ROOT" branch -D "$b" 2>/dev/null ||
      echo "WARNING: could not delete fabricated branch '$b' — remove it by hand" >&2
  done
  rm -rf "$TMP_BASE"
}
# EXIT alone is enough for the timeout path, and that is measured rather than
# assumed: SIGTERM'ing a bash script while it is blocked in a foreground child
# DOES run its EXIT trap (probed — trap body observed, exit 143). So a probe
# killed at guard:hook-probes' 120s ceiling still removes its worktrees and any
# fabricated branches. SIGKILL remains the one path that skips this, which is
# the residual documented on add_named_worktree below.
trap cleanup EXIT

# Put a worktree on a branch with an EXACT name. The hook decides from
# `rev-parse --abbrev-ref HEAD`, so the branch's NAME is what matters, not its
# history — which is both what makes the fallback below sound and why a
# probe-scoped name like `probe/develop` would test nothing.
#
# --force: the primary checkout routinely sits ON develop (doc commits,
# post-release), and worktree add refuses a branch checked out elsewhere.
# Safe here — the probe never commits, it only reads branch + status.
#
# WHY THE GATE IS `GITHUB_ACTIONS` AND NOT `ACT` AND NOT `CI`. `CI` alone is far
# too broad — plenty of non-ephemeral environments export it (test runners, shell
# profiles), and there the fabrication would land in a REAL working repo, which
# is the outcome this gate exists to prevent.
#
# `GITHUB_ACTIONS` alone is not sufficient either, and this is the part worth
# reading: nektos/act sets ALL THREE of `GITHUB_ACTIONS=true`, `CI=true` and
# `ACT=true`. act exists to reproduce the runner environment, so it deliberately
# looks like one. A contributor running act against their real clone to debug
# the lint job is therefore precisely the scenario that would otherwise get
# branches fabricated in a live repo.
#
# Evidence, stated so it can be re-checked: act is NOT installed on this machine
# (`which act` — nothing), so a live capture was unavailable and this comes from
# act's own ASSIGNMENT SITES in pkg/runner/run_context.go — `withGithubEnv` sets
# GITHUB_ACTIONS and CI, `GetEnv` sets ACT. That is the producer, not a doc page
# that could have drifted from it. If act ever lands on a dev box here, a live
# `act -n` env dump would upgrade this from producer-read to runtime-confirmed;
# until then do not weaken the gate on the assumption that it might be wrong.
#
# `ACT` is act's own documented opt-out for exactly this, so requiring
# GITHUB_ACTIONS AND NOT ACT is the pair that means "a genuine ephemeral
# runner". Do not simplify either half away.
#
# WHY THE FALLBACK IS CI-ONLY. `actions/checkout` fetches only the PR ref, so
# on a runner neither `develop` nor `main` exists locally; the unconditional
# `worktree add … develop` this replaced died there with "invalid reference:
# develop" the first time guard:hook-probes ran the harness — the checkout-shape
# dependency the gate was written to expose. Fabricating the branch is fine
# there (ephemeral, never pushed) and a bad trade anywhere else: a fresh
# `git clone` has `main` and no local `develop`, so a contributor running
# `pnpm quality` would silently gain a `develop` pointing at main's HEAD, and
# their next `git checkout develop` would land on it instead of tracking
# origin/develop. Off CI the probe keeps its original LOUD failure — an
# actionable message beats a fabricated branch. (The exposure is `pnpm quality`,
# not `git push`: `.husky/pre-push` composes its own list and omits this guard.)
#
# Residual, accepted, CI-only: a stray survivor of a hard kill is ADOPTED rather
# than re-created — show-ref finds it, takes the real-branch path, and never
# records it in CREATED_BRANCHES, so it is never cleaned either. Harmless (only
# the name is read), and the cleanup that would fix it needs a heuristic telling
# "stray" from "real", which when wrong DELETES a real branch.
add_named_worktree() { # <path> <branch-name>
  local path="$1" name="$2"
  if git -C "$REPO_ROOT" show-ref --verify --quiet "refs/heads/$name"; then
    git -C "$REPO_ROOT" worktree add --force "$path" "$name" >/dev/null
  elif [ -n "${GITHUB_ACTIONS:-}" ] && [ -z "${ACT:-}" ]; then
    # Record AFTER the create succeeds, never before. CREATED_BRANCHES is the
    # cleanup loop's list of things that exist; putting a name in it up front
    # means a failed `worktree add` leaves the loop trying to delete a branch
    # that was never made, which prints "could not delete fabricated branch —
    # remove it by hand" and sends someone hunting a stray that isn't there.
    git -C "$REPO_ROOT" worktree add --force -b "$name" "$path" HEAD >/dev/null || return 1
    CREATED_BRANCHES="$CREATED_BRANCHES $name"
  else
    echo "FATAL: no local branch '$name'. This probe needs one to test the hook's" >&2
    echo "       branch check. Create it:  git fetch origin $name:$name" >&2
    echo "       (Branches are only fabricated on a real GitHub Actions runner," >&2
    echo "        where the checkout is ephemeral — never on a working repo, and" >&2
    echo "        never under act, which sets GITHUB_ACTIONS but also ACT.)" >&2
    # exit, not return: the callers add a generic "(git error above)" line, which
    # would be a lie here — no git command ran, let alone failed. Leaving by the
    # front door keeps that message for actual git failures. The EXIT trap still
    # runs, so cleanup is unaffected.
    exit 1
  fi
}

add_named_worktree "$WT" develop || {
  echo "FATAL: could not create develop worktree (git error above)" >&2
  exit 1
}
# Second worktree on a FEATURE branch: pins the hook's highest-traffic path
# (stay silent off develop/main) — the branch of the control flow that would
# regress invisibly (fail-open) if the branch check were ever broken. Started
# from HEAD rather than develop for the same checkout-shape reason.
git -C "$REPO_ROOT" worktree add --force -b probe/feature-fixture "$FEATURE_WT" HEAD >/dev/null || {
  echo "FATAL: could not create feature worktree (git error above)" >&2
  exit 1
}
# Third worktree ON main: pins the other blocking branch of the
# check (main is guarded exactly like develop).
add_named_worktree "$MAIN_WT" main || {
  echo "FATAL: could not create main worktree (git error above)" >&2
  exit 1
}
# Fourth worktree ON develop, nested under the feature worktree.
add_named_worktree "$NESTED_WT" develop || {
  echo "FATAL: could not create nested develop worktree (git error above)" >&2
  exit 1
}
# A separate, unrelated repository: the target of the cross-repo rows below
# (a `git -C <dir> commit` or `cd <dir> && git commit` lands THERE, not in the
# develop checkout this hook guards). Lives under TMP_BASE, so the EXIT trap
# removes it.
OTHER_REPO="$TMP_BASE/probe-other-repo"
git init -q "$OTHER_REPO" || {
  echo "FATAL: could not create the other-repo fixture (git error above)" >&2
  exit 1
}
# A symlink from the other repo back into the develop checkout: `-C
# $OTHER_REPO/l/..` normalises LEXICALLY to $OTHER_REPO, but git chdirs
# PHYSICALLY through the link, so the commit lands in the develop checkout.
ln -s "$WT/services" "$OTHER_REPO/l" || {
  echo "FATAL: could not create the other-repo symlink fixture" >&2
  exit 1
}

FAILURES=0

# run <expected-exit> <label> <command> [space-separated dirty relpaths]
# TARGET_WT selects the worktree (defaults to the develop one).
TARGET_WT=""
# PAYLOAD_CWD, when non-empty, rides in the payload as `.cwd` (the Bash shell's
# persisted cwd); unset, the payload is the bare tool_name/tool_input pair.
PAYLOAD_CWD=""
run() {
  local expected="$1" label="$2" cmd="$3" dirty="${4:-}" wt="${TARGET_WT:-$WT}" f
  for f in $dirty; do
    mkdir -p "$wt/$(dirname "$f")"
    printf 'probe\n' > "$wt/$f"
  done
  jq -n --arg c "$cmd" --arg d "${PAYLOAD_CWD:-}" \
    '{tool_name:"Bash",tool_input:{command:$c}} + (if $d == "" then {} else {cwd:$d} end)' \
    | CLAUDE_PROJECT_DIR="$wt" "$HOOK" >/dev/null 2>&1
  local actual=$?
  for f in $dirty; do
    rm -f "$wt/$f"
  done
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# run_msg <expected-exit> <label> <command> <needle> [space-separated dirty relpaths]
# Adapted from run() above: same TARGET_WT/CLAUDE_PROJECT_DIR/dirty-file
# setup-teardown, but additionally captures stderr and asserts it contains
# <needle> — run() throws stderr away, so the block MESSAGE text itself had
# no coverage until this helper.
run_msg() {
  local expected="$1" label="$2" cmd="$3" needle="$4" dirty="${5:-}" wt="${TARGET_WT:-$WT}" f out actual
  for f in $dirty; do
    mkdir -p "$wt/$(dirname "$f")"
    printf 'probe\n' > "$wt/$f"
  done
  out=$(jq -n --arg c "$cmd" --arg d "${PAYLOAD_CWD:-}" \
    '{tool_name:"Bash",tool_input:{command:$c}} + (if $d == "" then {} else {cwd:$d} end)' \
    | CLAUDE_PROJECT_DIR="$wt" "$HOOK" 2>&1)
  actual=$?
  for f in $dirty; do
    rm -f "$wt/$f"
  done
  if [ "$actual" -ne "$expected" ]; then
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
    return
  fi
  if ! printf '%s' "$out" | grep -qF "$needle"; then
    printf 'FAIL  (message missing %q)  %s\n' "$needle" "$label"
    FAILURES=$((FAILURES + 1))
    return
  fi
  printf 'PASS  (exit %d, message ok)  %s\n' "$actual" "$label"
}

# run_reason <expected-reason-substring> <label> <command>
# The exit-code table CANNOT discriminate the taskopen branch: every `TASK-N`
# subject also opens uppercase, so the subject-case rule blocks it even with
# taskopen deleted. Asserting the banner's REASON is what pins the branch.
run_reason() {
  local needle="$1" label="$2" cmd="$3" wt="${TARGET_WT:-$WT}" out
  out=$(jq -n --arg c "$cmd" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | CLAUDE_PROJECT_DIR="$wt" "$HOOK" 2>&1 >/dev/null)
  if printf '%s' "$out" | grep -qF "$needle"; then
    printf 'PASS  (reason)  %s\n' "$label"
  else
    printf 'FAIL  (reason missing: %s)  %s\n' "$needle" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# run_staged <expected-exit> <label> <command> <space-separated paths to
# create AND stage> [space-separated paths to create but leave unstaged]
# The override path judges the INDEX of a standalone commit, so its cases
# need files IN the index — run()'s dirty files never leave the working
# tree. Stages the first list, dirties the second (the override ignores it —
# pinning THAT is the point of the second list), resets the fixture index
# after each case (the cleanup the rename case below also uses).
run_staged() {
  local expected="$1" label="$2" cmd="$3" staged="${4:-}" dirty="${5:-}" wt="${TARGET_WT:-$WT}" f actual
  for f in $staged; do
    mkdir -p "$wt/$(dirname "$f")"
    printf 'probe\n' > "$wt/$f"
  done
  for f in $dirty; do
    mkdir -p "$wt/$(dirname "$f")"
    printf 'probe\n' > "$wt/$f"
  done
  [ -n "$staged" ] && git -C "$wt" add -- $staged
  jq -n --arg c "$cmd" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | CLAUDE_PROJECT_DIR="$wt" "$HOOK" >/dev/null 2>&1
  actual=$?
  git -C "$wt" reset -q --hard HEAD
  for f in $staged $dirty; do
    rm -f "$wt/$f"
  done
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# run_staged_msg: run_staged plus the stderr needle assert from run_msg.
run_staged_msg() {
  local expected="$1" label="$2" cmd="$3" needle="$4" staged="${5:-}" dirty="${6:-}" wt="${TARGET_WT:-$WT}" f out actual
  for f in $staged; do
    mkdir -p "$wt/$(dirname "$f")"
    printf 'probe\n' > "$wt/$f"
  done
  for f in $dirty; do
    mkdir -p "$wt/$(dirname "$f")"
    printf 'probe\n' > "$wt/$f"
  done
  [ -n "$staged" ] && git -C "$wt" add -- $staged
  out=$(jq -n --arg c "$cmd" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | CLAUDE_PROJECT_DIR="$wt" "$HOOK" 2>&1)
  actual=$?
  git -C "$wt" reset -q --hard HEAD
  for f in $staged $dirty; do
    rm -f "$wt/$f"
  done
  if [ "$actual" -ne "$expected" ]; then
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
    return
  fi
  if ! printf '%s' "$out" | grep -qF "$needle"; then
    printf 'FAIL  (message missing %q)  %s\n' "$needle" "$label"
    FAILURES=$((FAILURES + 1))
    return
  fi
  printf 'PASS  (exit %d, message ok)  %s\n' "$actual" "$label"
}

CANONICAL_HEREDOC='git add -A && git commit -m "$(cat <<'\''EOF'\''
feat(ai-worker): add pgvector memory retrieval

Body mentioning git commit and TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 in prose.

Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)"'

EARLY_HEREDOC='cat <<EOF > notes.txt
some generated content
EOF
git commit -m "x"'

run 2 "plain single-line commit, dirty ts"        'git add -A && git commit -m "x"'                        'services/probe.ts'
run_msg 2 "long-lived-branch block names the branch-switch remedy" \
  'git add -A && git commit -m "x"' 'issue the branch switch as its OWN Bash call' \
  'services/probe.ts'
run 2 "CANONICAL heredoc commit form, dirty ts"   "$CANONICAL_HEREDOC"                                     'services/probe.ts'
run 2 "heredoc earlier in compound, dirty ts"     "$EARLY_HEREDOC"                                         'services/probe.ts'
run 2 "git -C global-flag form, dirty ts"         'git -C /some/path commit -m "x"'                        'services/probe.ts'
run 2 "escape token in MESSAGE prose only"        'git commit -m "prose TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1"' 'services/probe.ts'
run 2 "dirty .claude/rules carve-out"             'git commit -m "x"'                                      '.claude/rules/probe.md'
run 2 "dirty workflow yml"                        'git commit -m "x"'                                      '.github/workflows/probe.yml'
run 2 "dirty json manifest"                       'git commit -m "x"'                                      'packages/probe/package.json'
run 2 "dirty .mts module"                         'git commit -m "x"'                                      'services/probe.mts'
run 2 "dirty .cts module"                         'git commit -m "x"'                                      'services/probe.cts'
run 2 "dirty yaml config"                         'git commit -m "x"'                                      'services/probe/config.yaml'
run 2 "dirty Dockerfile"                          'git commit -m "x"'                                      'services/probe/Dockerfile'

# The board-file exemption: planning/cadence-ledger.json is committable to
# develop without a PR (00-critical.md § Direct doc commits), and the `*.json`
# arm of the gated set used to block a tree whose ONLY change was that file.
# The two block rows are what keep the exemption exact: the same basename under
# a code path still blocks (the exemption is a path, not a filename), and the
# ledger beside a real code file still blocks (the exemption removes one line
# from the gated set, it does not waive the gate).
run 0 "cadence ledger alone is a board file"      'git commit -m "x"'                                      'planning/cadence-ledger.json'
run 2 "the ledger path under backlog/ is gated"   'git commit -m "x"'                                      'backlog/cadence-ledger.json'
run 2 "a cadence-ledger.json under a code path"   'git commit -m "x"'                                      'packages/probe/cadence-ledger.json'
run 2 "cadence ledger beside a dirty ts"          'git commit -m "x"'                                      'planning/cadence-ledger.json services/probe.ts'
# run() deletes each dirty path afterwards; the ledger is TRACKED, so restore it
# rather than leave a deletion in the develop fixture for every later case.
git -C "$WT" checkout -- planning/cadence-ledger.json 2>/dev/null

# --- the quote scanner ------------------------------------------------------
# An EARLIER quoted argument carrying an apostrophe used to erase the whole
# `git commit` that followed it. Measured against the two-pass strip this
# replaces: the first case stripped to `echo S`, detection returned False, and
# the guard exited 0 — an unreviewed code commit on develop because someone
# wrote a contraction. The ordering matters and both directions are pinned:
# apostrophes AFTER the commit were always harmless (the swallow happens
# downstream of the match), so a one-sided case would pass on the OLD code too.
run 2 "apostrophe in an EARLIER quoted arg"       'echo "it'"'"'s" && git commit -m "won'"'"'t"'            'services/probe.ts'
run 2 "apostrophe only AFTER the commit"          'git commit -m "won'"'"'t"'                               'services/probe.ts'
# The mirror direction, and it is honestly labelled: this case passes on the OLD
# two-pass code too (that version stripped single-quoted spans FIRST, so this
# shape never reached the double-quote pass). It is here to pin the mirror
# against a future "fix" that swaps the pass order back — which is the tempting
# wrong repair, because swapping makes the apostrophe case above pass while
# breaking this one.
run 2 "double quote inside single-quoted arg"     "echo 'say \"hi\"' && git commit -m x"                    'services/probe.ts'

# --- command substitutions nested inside quotes -----------------------------
# A BYPASS of this blocking hook, measured in all three forms: bash executes the
# inner command in every one, but the quote strip erases a substitution nested
# inside a quoted argument, so the first two stripped to `echo S` and the guard
# exited 0. Wrapping a captured commit result in a status echo needs no
# adversarial intent — it is an ordinary shape.
run 2 "quoted \$( ) substitution around a commit"  'echo "$(git commit -m x)"'                              'services/probe.ts'
run 2 "quoted backtick substitution around a commit" 'echo "`git commit -m x`"'                             'services/probe.ts'
# The control: unquoted was always detected, because the strip leaves it intact.
# Without this row a regression that broke only the quoted forms would look like
# a whole-feature failure rather than the narrower thing it is.
run 2 "unquoted substitution was already detected"  'echo $(git commit -m x)'                               'services/probe.ts'

# The other half of the substitution scan, and the reason it strips heredoc
# bodies first: a commit MESSAGE discussing git commit habits is data. Without
# the strip this span reads as a commit invocation and an innocent `echo`
# blocks. The escape token is exact-case and this body carries none, so the
# verdict here comes from the strip and nothing else.
SPAN_HEREDOC_PROSE='echo "$(cat <<'\''EOF'\''
notes about git commit habits on this repo
EOF
)"'
run 0 "heredoc BODY inside a span is not a commit"  "$SPAN_HEREDOC_PROSE"                                   'services/probe.ts'

# A span inside SINGLE quotes is inert prose to bash — this `echo` runs no
# commit — so the substitution scan skips it rather than blocking. The pair
# row is what keeps that skip from becoming a bypass: the SAME text in DOUBLE
# quotes really executes the commit and must still block.
run 0 "a span in SINGLE quotes is prose, not a commit"  "echo 'run \$(git commit)'"                         'services/probe.ts'
run 2 "the same span in DOUBLE quotes still blocks"      "echo \"run \$(git commit)\""                      'services/probe.ts'

# The single-quote skip FAILS CLOSED. Each row is a shape where bash runs the
# commit inside a substitution but a quote-tracking skip that did not know the
# construct would have skipped it. Fixtures come from here-documents so the
# invoking command line never carries the target text. The comment-apostrophe
# and ANSI-C rows are ALSO caught by the top-level strip (an odd quote count
# leaves strip_quoted unterminated, so the guard scans raw text); their
# span-level fallback triggers are pinned in shellQuotes.test.ts instead.
read -r -d '' SKIP_BYPASS_DOLLAR_DOLLAR <<'FIX'
echo $$'a\' "$(git commit -m x)" 'b'
FIX
run 2 "skip bypass: \$\$ is not an ANSI-C opener"                    "$SKIP_BYPASS_DOLLAR_DOLLAR" 'services/probe.ts'
read -r -d '' SKIP_BYPASS_DOLLAR_DOLLAR_TICK <<'FIX'
echo $$'a\' "`git commit -m x`" 'b'
FIX
run 2 "skip bypass: \$\$ is not an ANSI-C opener (backtick)"         "$SKIP_BYPASS_DOLLAR_DOLLAR_TICK" 'services/probe.ts'
read -r -d '' SKIP_BYPASS_COMMENT <<'FIX'
true # x\
echo "
it's $(git commit -m x)" 'z'
FIX
run 2 "skip bypass: a comment's trailing backslash does not continue it" "$SKIP_BYPASS_COMMENT" 'services/probe.ts'
read -r -d '' SKIP_BYPASS_EARLY_SPAN <<'FIX'
echo "$(echo ")")" x "y' $(git commit -m x) 'z"
FIX
run 2 "skip bypass: a span that ends early cannot desync the quote state" "$SKIP_BYPASS_EARLY_SPAN" 'services/probe.ts'
read -r -d '' SKIP_BYPASS_COMMENT_APOSTROPHE <<'FIX'
# don't
echo $(git commit -m x) 'x'
FIX
run 2 "skip bypass: an apostrophe in a comment cannot hide the next line" "$SKIP_BYPASS_COMMENT_APOSTROPHE" 'services/probe.ts'
read -r -d '' SKIP_BYPASS_SH_C <<'FIX'
sh -c 'echo $(git commit -m x)'
FIX
run 2 "skip bypass: sh -c executes its single-quoted argument"       "$SKIP_BYPASS_SH_C" 'services/probe.ts'
read -r -d '' SKIP_BYPASS_EVAL <<'FIX'
eval 'echo $(git commit -m x)'
FIX
run 2 "skip bypass: eval executes its single-quoted argument"        "$SKIP_BYPASS_EVAL" 'services/probe.ts'
read -r -d '' SKIP_BYPASS_ANSI_C <<'FIX'
echo $'a\'' $(git commit -m x) 'x'
FIX
run 2 "skip bypass: a real ANSI-C escaped quote cannot hide a live span" "$SKIP_BYPASS_ANSI_C" 'services/probe.ts'
# A non-heredoc quoted argument INSIDE a span that merely mentions the target
# is prose, not an invocation — the span scan strip_quoteds each span exactly as
# the top level does. Capturing the output of a command whose --body text says
# "git commit" is an ordinary shape; without the per-span strip it would falsely
# block a command that runs no git at all.
run 0 "quoted prose in a span is not a commit"      'RESULT=$(gh pr comment 5 --body "reminder: git commit early and often")' 'services/probe.ts'

# A BARE heredoc (not inside a substitution) whose body mentions $(git commit)
# as prose — the exact shape this repo's own hook-dev commit messages produce.
# The helper strips heredoc bodies from the WHOLE raw command before extracting
# spans, so the $(git commit) sitting in inert data is gone before it can be
# pulled out as a span. A per-span strip could not see it (the extracted span
# carries no heredoc marker).
BARE_HEREDOC_SUBST='cat <<'\''EOF'\'' > docs/notes.md
We fixed the $(git commit -m x) bypass.
EOF'
run 0 "a bare heredoc body mentioning a commit substitution is data" "$BARE_HEREDOC_SUBST" 'services/probe.ts'

# BYPASS REGRESSION: an UNTERMINATED `<<WORD`-shaped string in earlier quoted
# prose must not truncate the real commit substitution that follows. The whole-
# command heredoc strip keeps the tail on an unterminated opener, so the real
# $(git commit) span survives and blocks. (Dropping the tail was a measured
# bypass — the guard exited 0 on a live commit.)
UNTERM_HEREDOC_BYPASS='echo "notes: <<EOF"
echo "$(git commit -m x)"'
run 2 "unterminated heredoc opener does not truncate a later commit span" "$UNTERM_HEREDOC_BYPASS" 'services/probe.ts'

# --- line continuations -----------------------------------------------------
# Breaking a long invocation across lines with `\` is an ordinary style choice,
# not obfuscation — and it defeated detection outright: the scanner emitted a
# placeholder where bash emits nothing, so `git` and `commit` were no longer
# adjacent and the guard exited 0 on a real commit. The flag-carrying variant is
# the realistic one, since long `-C <path>` invocations are what get wrapped.
run 2 "line continuation before the subcommand"   "$(printf 'git \\\n  commit -m "x"')"       'services/probe.ts'
run 2 "line continuation after a global flag"     "$(printf 'git -C /some/path \\\n  commit -m x')" 'services/probe.ts'
# The splice must also produce the NON-match: with no space around it, bash
# joins the words into one token and `gitcommit` is not a commit.
run 0 "continuation joining words is not a commit" "$(printf 'git\\\ncommit -m x')"          'services/probe.ts'

# --- case-insensitivity -----------------------------------------------------
# Both the bash pre-filters and the python regex had to change: a case-sensitive
# pre-filter short-circuits before python runs, so fixing the regex alone fixes
# nothing. Mixed case is the case that catches a half-fix on either side.
run 2 "uppercase GIT COMMIT"                      'GIT COMMIT -m "x"'                                      'services/probe.ts'
run 2 "mixed-case Git Commit"                     'Git Commit -m "x"'                                      'services/probe.ts'
run 2 "uppercase behind a global flag"            'GIT -C /some/path COMMIT -m "x"'                        'services/probe.ts'

# The shared libs are runtime dependencies of this hook, and a missing one
# fails OPEN. Nothing above distinguishes "libs present" from "libs gone" on
# the ALLOW cases, so this asserts the import paths themselves rather than
# trusting them.
for lib in shell_quotes.py git_commit.py; do
  if [ ! -f "$SCRIPT_DIR/lib/$lib" ]; then
    echo "FAIL  shared lib .claude/hooks/lib/$lib is missing" >&2
    FAILURES=$((FAILURES + 1))
  fi
done
# Plumbing subcommands are not `git commit`: `-` is a non-word character, so
# a bare `commit\b` matched them and blocked a tree-writing plumbing call.
run 0 "plumbing: git commit-tree stays silent"    'git commit-tree abc1234 -m x'                           'services/probe.ts'
run 0 "plumbing: git commit-graph stays silent"   'git commit-graph write'                                 'services/probe.ts'
run 0 "plumbing: commit-tree behind -C flag"      'git -C /some/path commit-tree abc1234'                  'services/probe.ts'
# The escape token is exact-case while DETECTION is case-insensitive, and that
# asymmetry is deliberate (env var names are case-sensitive in bash). It was
# argued at length in a comment and pinned by nothing, which is the one claim in
# this hook that had no test. It needs one precisely because the asymmetry looks
# like an oversight: a future contributor "fixing" it with (?i) would let
# `tzurot_allow_...=1` unlock the guard while the REAL variable was never set —
# an unreviewed commit, from a change that looks like a consistency cleanup.
run 2 "lowercase escape token does NOT unlock"    'tzurot_allow_develop_code_commit=1 git commit -m "x"'   'services/probe.ts'
run 2 "mixed-case escape token does NOT unlock"   'Tzurot_Allow_Develop_Code_Commit=1 git commit -m "x"'   'services/probe.ts'

run 0 "escape hatch in command position"          'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "x"'   'services/probe.ts'
# A bare heredoc before the commit is a second command, so the token call is
# not standalone (the canonical heredoc MESSAGE is pinned standalone below).
run_msg 2 "override: a bare heredoc before the commit is a second segment, refused" \
  "TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 $EARLY_HEREDOC" 'cannot be verified' 'services/probe.ts'
run 0 "non-git command"                           'echo hello'                                             'services/probe.ts'

# --- the override judges the commit SET, not the dirty tree ----------------
# The token used to be a blanket pass: the case that sat here expected exit 0
# for `TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add -A && git commit` — the
# staged-code-rides-along shape the override check exists to stop. Under the
# token the commit must now STAND ALONE, so its set is exactly the index:
# staged gated files block by name, and any other command shape is refused
# into the "cannot be verified" banner (the standalone-rule rows below).
run_staged_msg 2 "override: staged .ts blocks, banner names the file" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "x"' 'services/probe.ts' \
  'services/probe.ts'
run_staged 0 "override: staged tracker file passes, dirty code ignored" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "x"' \
  'tracker/tasks/probe.md' 'services/probe.ts'
run_msg 2 "override: in-command add of code is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add services/probe.ts && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: in-command add of a doc file is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add docs/probe-notes.md && git commit -m "x"' \
  'cannot be verified' 'docs/probe-notes.md'
run_msg 2 "override: in-command blanket add (git add .) cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add . && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: in-command add -A cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add -A && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: in-command glob add cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add services/*.ts && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: in-command directory add cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add services/ && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: add inside a command substitution is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 out="$(git add services/probe.ts)" && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
# --- quoted / escaped add targets --------------------------------------------
# These shapes defeated the earlier in-command add parse one at a time (a
# quoted target read as the placeholder `S`, an escaped space split one path
# in two). Under the standalone rule an add beside the token commit is refused
# whatever its spelling, so every row here — doc twins included — blocks.
run_msg 2 "override: quoted add of a gated file is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add "services/probe.ts" && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: quoted add behind -- is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add -- "services/probe.ts" && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: quoted add of a doc file is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add "docs/probe-notes.md" && git commit -m "x"' \
  'cannot be verified' 'docs/probe-notes.md'
# The helpers split dirty/staged lists on spaces, so these fixtures are
# created inline.
mkdir -p "$WT/services" "$WT/docs"
printf 'probe\n' > "$WT/services/my probe.ts"
run_msg 2 "override: quoted add of a spaced gated path is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add "services/my probe.ts" && git commit -m "x"' \
  'cannot be verified'
rm -f "$WT/services/my probe.ts"
printf 'probe\n' > "$WT/docs/my notes.md"
run_msg 2 "override: quoted add of a spaced doc path is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add "docs/my notes.md" && git commit -m "x"' \
  'cannot be verified'
rm -f "$WT/docs/my notes.md"
printf 'probe\n' > "$WT/services/my file.ts"
run_msg 2 "override: backslash-escaped spaced gated path is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add services/my\ file.ts && git commit -m "x"' \
  'cannot be verified'
rm -f "$WT/services/my file.ts"
printf 'probe\n' > "$WT/docs/my notes.md"
run_msg 2 "override: backslash-escaped spaced doc path is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add docs/my\ notes.md && git commit -m "x"' \
  'cannot be verified'
rm -f "$WT/docs/my notes.md"
run_msg 2 "override: an unterminated quoted add target cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add "services/probe.ts && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'

# --- auto-stage commit shapes under the override -----------------------------
# `git commit -a`/`--all` and a pathspec-limited `git commit <path>` stage
# tracked files' working-tree content AT COMMIT TIME: no `git add` crosses the
# hook and the index never changes, so the index read cannot see what the
# commit will capture — these flags are refused even on a standalone commit.
# The fixture is a TRACKED modified .ts — `-a` stages only tracked files, so
# an untracked fixture would not pin the real shape.
printf 'probe\n' > "$WT/services/bot-client/src/index.ts"
run_msg 2 "override: commit -am auto-stage cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -am "x"' \
  'cannot be verified'
run_msg 2 "override: commit --all auto-stage cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --all -m "x"' \
  'cannot be verified'
run_msg 2 "override: pathspec-limited commit cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit services/bot-client/src/index.ts -m "x"' \
  'cannot be verified'
# The control: a plain `-m` commit under the token with the SAME tracked dirty
# gated file must stay exit 0 — the no-auto-stage path must not regress.
# `--pathspec-from-file` is a pathspec by another spelling: the listed paths
# are staged at commit time, so both spellings fail closed like a pathspec.
run_msg 2 "override: commit --pathspec-from-file=<f> cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --pathspec-from-file=probe-list.txt -m "x"' \
  'cannot be verified'
run_msg 2 "override: commit --pathspec-from-file <f> cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --pathspec-from-file probe-list.txt -m "x"' \
  'cannot be verified'
# --include/--only stage only the paths they are given, and a path argument is
# already the pathspec branch.
run_msg 2 "override: commit --include <path> cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --include services/bot-client/src/index.ts -m "x"' \
  'cannot be verified'
run_msg 2 "override: commit --only <path> cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --only services/bot-client/src/index.ts -m "x"' \
  'cannot be verified'
# Ordinary long flags stay passing: only the auto-stage spellings fail closed.
run 0 "override: commit --no-verify --amend --file=<f> passes" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --no-verify --amend --file=probe-msg.txt'
run 0 "override: plain -m commit passes with a tracked dirty gated file" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "x"'
git -C "$WT" checkout -- services/bot-client/src/index.ts

# --- index-writing git verbs beside the token commit -------------------------
# Each verb below can change the index before the commit runs. An earlier
# design kept a verb allowlist for these; the standalone rule refuses any
# second command, so each row now pins that a would-be index writer beside
# the token is refused. Each is a shape that once exited 0 under the token
# with a gated file in play.
for verb_cmd in \
  'git apply --index probe.patch' \
  'git apply --cached probe.patch' \
  'git mv services/bot-client/src/index.ts docs/probe-moved.md' \
  'git rm services/bot-client/src/index.ts' \
  'git restore --staged --source=HEAD~1 services/bot-client/src/index.ts' \
  'git checkout HEAD~1 -- services/bot-client/src/index.ts' \
  'git cherry-pick -n HEAD~1' \
  'git cherry-pick --no-commit HEAD~1' \
  'git merge --squash HEAD~1' \
  'git read-tree HEAD~1' \
  'git update-index --add services/probe.ts' \
  'git reset HEAD~1 -- services/bot-client/src/index.ts' \
  'git -C . update-index --add services/probe.ts'; do
  run_msg 2 "override: index-writing verb beside the commit cannot be verified: $verb_cmd" \
    "TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 $verb_cmd && git commit -m \"x\"" \
    'cannot be verified' 'services/probe.ts'
done
# An index-writing verb inside a command substitution executes too.
run_msg 2 "override: index-writing verb inside a substitution cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 out="$(git update-index --add services/probe.ts)" && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
# `stage` is `add` by another name, refused beside the token like add.
run_msg 2 "override: git stage of a gated file is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git stage services/probe.ts && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: git stage of a doc file is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git stage docs/probe-notes.md && git commit -m "x"' \
  'cannot be verified' 'docs/probe-notes.md'

# Directory pathspecs WITHOUT a trailing slash stage everything under them;
# the earlier add parse needed the filesystem to see that. Refused now as a
# second command, the rows stay as regression pins.
run_msg 2 "override: bare directory add (no trailing slash) cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add services && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: nested directory add (no trailing slash) cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add services/bot-client && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'
# A directory deleted from disk but present in HEAD: `git add <dir>` stages
# the deletions. Refused as a second command like the rows above.
mv "$WT/services/bot-client/src" "$TMP_BASE/probe-moved-src"
run_msg 2 "override: add of a directory deleted from disk (in HEAD) cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add services/bot-client/src && git commit -m "x"' \
  'cannot be verified'
mv "$TMP_BASE/probe-moved-src" "$WT/services/bot-client/src"

# Add targets the shell expands before git sees them — the last shapes the
# earlier add parse had to enumerate; refused beside the token now.
for exp_target in 'services/probe.{ts,md}' '$PROBE_TARGET' '${PROBE_TARGET}' \
  '`echo services/probe.ts`' '$(echo services/probe.ts)' '"$PROBE_TARGET"'; do
  run_msg 2 "override: shell-expanded add target cannot be verified: $exp_target" \
    "TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add $exp_target && git commit -m \"x\"" \
    'cannot be verified' 'services/probe.ts'
done

# Read-only verbs and a doc add around the token commit: these passed under
# the earlier verb allowlist and are refused now — the standalone rule admits
# no second command, read-only or not.
run_msg 2 "override: status + doc add + commit is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git status && git add docs/probe-notes.md && git commit -m "docs: x"' \
  'cannot be verified' 'docs/probe-notes.md services/probe.ts'
run_msg 2 "override: git -C . add of a doc file is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git -C . add docs/probe-notes.md && git commit -m "docs: x"' \
  'cannot be verified' 'docs/probe-notes.md'
run_msg 2 "override: read-only verbs around a doc commit are refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git --no-pager diff --cached && git add docs/probe-notes.md && git commit -m "docs: x" && git log --oneline -1 && git show --stat HEAD && git rev-parse HEAD && git branch --show-current && git ls-files docs' \
  'cannot be verified' 'docs/probe-notes.md'
run_msg 2 "override: doc add + CANONICAL heredoc commit is refused (not standalone)" \
  "TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add docs/probe-notes.md && ${CANONICAL_HEREDOC#git add -A && }" \
  'cannot be verified' 'docs/probe-notes.md services/probe.ts'
run_msg 2 "override: git -C . add of a gated file is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git -C . add services/probe.ts && git commit -m "x"' \
  'cannot be verified' 'services/probe.ts'

# --- commits inside a substitution -------------------------------------------
# The earlier design scanned each span's segments; these rows passed under it
# as doc-only commits. A token commit inside a substitution is not standalone,
# so all of them are refused now, controls included.
run_msg 2 "override: quoted prose in a span beside a doc commit is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 OUT=$(gh pr comment 5 --body "reminder: git commit early and often") && git add docs/probe-notes.md && git commit -m "docs: x"' \
  'cannot be verified' 'docs/probe-notes.md'
run_msg 2 "override: a span commit with a multi-word quoted message is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 OUT=$(git add docs/probe-notes.md && git commit -m "fix bug in docs")' \
  'cannot be verified' 'docs/probe-notes.md'
run_msg 2 "override: a span commit followed by a chained command is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 OUT=$(git add docs/probe-notes.md && git commit -m y && git status)' \
  'cannot be verified' 'docs/probe-notes.md'
run_msg 2 "override: an auto-stage commit in a span still blocks" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 OUT=$(git commit -am x)' \
  'cannot be verified'
run_msg 2 "override: an auto-stage commit in a double-quoted span still blocks" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 OUT="$(git commit -am x)"' \
  'cannot be verified'
run_msg 2 "override: an auto-stage commit in a later span segment still blocks" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 OUT="$(git add docs/probe-notes.md && git commit -am x)"' \
  'cannot be verified' 'docs/probe-notes.md'
run_msg 2 "override: a pathspec commit with a quoted message in a span still blocks" \
  "TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 OUT=\"\$(git status && git commit -m 'x' services/bot-client/src/index.ts)\"" \
  'cannot be verified'

# A `~`-leading add target is tilde-expanded by bash before git sees it — one
# more shape the earlier add parse had to enumerate; refused beside the token.
run_msg 2 "override: a tilde add target cannot be verified" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add ~/notes.md && git commit -m "x"' \
  'cannot be verified'

run_staged 2 "no override: a staged code file still blocks" \
  'git commit -m "x"' 'services/probe.ts'
# An in-command add of even a version-only manifest bump is a second command:
# a release bump stages its manifests in one Bash call and commits under the
# token in the next (the staged-bump rows at the end of this file).
sed -i 's/"version": "[^"]*"/"version": "9.9.9-probe.3"/' "$WT/package.json"
run_msg 2 "override: in-command add of a version-only manifest bump is refused (not standalone)" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add package.json && git commit -m "x"' \
  'cannot be verified'
git -C "$WT" checkout -- package.json 2>/dev/null
sed -i 's/"version": "[^"]*"/"version": "9.9.9-probe.4"/' "$WT/package.json"
printf '"probe": "x"\n' >> "$WT/package.json"
run 2 "override: in-command add of a manifest with a non-version edit blocks" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git add package.json && git commit -m "x"'
git -C "$WT" checkout -- package.json 2>/dev/null

# --- the standalone rule ------------------------------------------------------
# Under the token the commit must stand alone, and its set is then exactly the
# index. Rows marked RED-FIRST exited 0 on the previous in-command-parse
# design (commit 8f214db7f) and were pasted red before the redesign landed.
# RED-FIRST: a bare subshell glued its `)` onto the add target, so the old
# suffix classifier saw `services/probe.ts)` and passed it.
run_msg 2 "override: standalone rule: a bare subshell add before the token commit is refused" \
  '(git add services/probe.ts) && TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "docs: x"' \
  'cannot be verified' 'services/probe.ts'
run_msg 2 "override: standalone rule: a spaced subshell add before the token commit is refused" \
  '( git add services/probe.ts ) && TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "docs: x"' \
  'cannot be verified' 'services/probe.ts'
# The repo's canonical commit form, standalone, with a doc-only index: the
# one substitution the rule admits. The control for every refusal here.
run_staged 0 "override: standalone rule: CANONICAL heredoc commit with a doc-only index passes" \
  "TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 ${CANONICAL_HEREDOC#git add -A && }" \
  'tracker/tasks/probe.md' 'services/probe.ts'
run_staged_msg 2 "override: standalone rule: a staged gated hook file blocks, naming it" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "docs: x"' '.claude/hooks/probe-gated.sh' \
  'tracker/tasks/probe.md .claude/hooks/probe-gated.sh'
# Ordinary flags, value-taking ones included, keep a standalone commit
# passing: `--cleanup strip` consumes `strip`, `-SABCD1234` carries its key
# attached, `--gpg-sign=` likewise.
run_staged 0 "override: standalone rule: ordinary flags pass" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --no-verify --signoff --allow-empty -q --cleanup strip --fixup=HEAD -m "docs: x"' \
  'tracker/tasks/probe.md'
run_staged 0 "override: standalone rule: an attached -S key passes" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -SABCD1234 -m "docs: x"' 'tracker/tasks/probe.md'
run_staged 0 "override: standalone rule: --gpg-sign=<key> passes" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --gpg-sign=ABCD1234 -m "docs: x"' 'tracker/tasks/probe.md'
# Git globals between `git` and `commit` keep a standalone token commit passing
# (value-taking globals consume their value; joined `--git-dir=` is one word).
run_staged 0 "override: standalone rule: git -c <k=v> before commit passes" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git -c user.email=x@y commit -m "docs: x"' 'tracker/tasks/probe.md'
run_staged 0 "override: standalone rule: git -C . before commit passes" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git -C . commit -m "docs: x"' 'tracker/tasks/probe.md'
run_staged 0 "override: standalone rule: joined --git-dir=.git before commit passes" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git --git-dir=.git commit -m "docs: x"' 'tracker/tasks/probe.md'
# The two refusals that name the shape of the command after the token.
run_staged_msg 2 "override: standalone rule: a non-commit git verb after globals is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git --no-pager log commit' 'a git verb other than commit' \
  'tracker/tasks/probe.md'
run_staged_msg 2 "override: standalone rule: a non-git command after the token is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 echo git commit -m x' 'a command other than git after the token' \
  'tracker/tasks/probe.md'
# `-S` takes its key ATTACHED only: git reads a separate next word as a
# PATHSPEC (measured, git 2.50.1: `git commit -S f.ts` committed the unstaged
# f.ts; `-S ABCD1234` failed "pathspec 'ABCD1234' did not match"). Reading it
# as a key would let `-S services/x.ts` commit an unstaged gated file.
run_staged_msg 2 "override: standalone rule: a separate -S word is a pathspec, refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -S ABCD1234 -m "docs: x"' 'pathspec argument' \
  'tracker/tasks/probe.md'
# RED-FIRST: git accepts any unique prefix of a long option, so
# `--pathspec-from=` stages the listed paths like `--pathspec-from-file=`
# (measured, git 2.50.1); the old parse matched the full spelling only.
run_staged_msg 2 "override: standalone rule: an abbreviated --pathspec-from-file is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --pathspec-from=probe-list.txt -m "docs: x"' \
  'cannot be verified' 'tracker/tasks/probe.md'
# RED-FIRST: `-p` stages hunks interactively at commit time.
run_staged_msg 2 "override: standalone rule: -p (patch) is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -p -m "docs: x"' 'stages content' \
  'tracker/tasks/probe.md'
# The heredoc message is admitted only in its strict shape. Fixtures come
# from here-documents so the invoking command line never carries them.
read -r -d '' HEREDOC_OPENER_CHAIN <<'FIX'
TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "$(cat <<'EOF' && git add services/probe.ts
docs: x
EOF
)"
FIX
run_staged_msg 2 "override: standalone rule: a command on the heredoc opener line is refused" \
  "$HEREDOC_OPENER_CHAIN" 'cannot be verified' 'tracker/tasks/probe.md' 'services/probe.ts'
read -r -d '' HEREDOC_AFTER_TERMINATOR <<'FIX'
TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "$(cat <<'EOF'
docs: x
EOF
git add services/probe.ts
)"
FIX
run_staged_msg 2 "override: a command between the heredoc terminator and the close is refused" \
  "$HEREDOC_AFTER_TERMINATOR" 'cannot be verified' 'tracker/tasks/probe.md' 'services/probe.ts'
# RED-FIRST: an UNQUOTED delimiter expands `$(…)` inside the body, so the add
# runs; the old scan stripped the body as inert.
read -r -d '' HEREDOC_UNQUOTED_DELIM <<'FIX'
TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "$(cat <<EOF
docs: x $(git add services/probe.ts)
EOF
)"
FIX
run_staged_msg 2 "override: standalone rule: an unquoted-delimiter heredoc message is refused" \
  "$HEREDOC_UNQUOTED_DELIM" 'cannot be verified' 'tracker/tasks/probe.md' 'services/probe.ts'
run_staged_msg 2 "override: standalone rule: a substitution inside the -m message is refused" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "docs: $(git add services/probe.ts)"' \
  'cannot be verified' 'tracker/tasks/probe.md' 'services/probe.ts'
# Pin: the canonical heredoc message does not admit a SECOND live substitution
# elsewhere on the commit line (here an --author value).
read -r -d '' HEREDOC_PLUS_SECOND_SUBST <<'FIX'
TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit --author="$(git log -1 --format=%an)" -m "$(cat <<'EOF'
docs: x
EOF
)"
FIX
run_staged_msg 2 "override: standalone rule: a second substitution beside the heredoc message is refused" \
  "$HEREDOC_PLUS_SECOND_SUBST" 'command substitution or backtick other than the heredoc message' \
  'tracker/tasks/probe.md'
# RED-FIRST (review finding 2): the version-bump exception now carries the
# no-override path's every-gated-file-is-a-package.json restriction. A tracked
# .ts whose staged diff is a single `"version":` line is not a release bump.
printf '  "version": "9.9.9-probe.6",\n' >> "$WT/services/bot-client/src/index.ts"
git -C "$WT" add services/bot-client/src/index.ts
run_msg 2 "override: a staged version-only edit to a non-manifest gated file blocks" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "docs: x"' 'services/bot-client/src/index.ts'
git -C "$WT" reset -q --hard HEAD

# --- pathological flag runs must not hang the session ---------------------
# The flag-value group in the shared GIT_COMMIT_RE (lib/git_commit.py) carried
# the same ambiguity that was MEASURED backtracking exponentially in a sibling
# guard's pattern:
# with a bare `\S+` value, every token in a run of flags can be read either as
# the previous flag's value or as a new flag, so a FAILING match explores
# exponentially many partitions — 26 dummy flags took 231ms there, doubling
# every two, and ~34 would hang for minutes.
#
# This hook is PreToolUse on every Bash call AND it blocks, so a hang here
# blocks every Bash call until the timeout.
#
# TWO THINGS THIS CASE GOT WRONG, both fixed together because either alone
# leaves it useless:
#
# 1. The fixture reached nothing. `-x0 -x1 …` is SINGLE-dash, and the
#    re-partitioning that actually blows this pattern up comes from `-{1,2}`
#    on a DOUBLE dash (`--flag` = `--`+`flag` or `-`+`-flag`). The case passed
#    in milliseconds while the real shape ran for minutes, and it would not
#    have noticed the fix being reverted. Now double-dash, each with a value.
#
# 2. The bound was measured, not enforced. A wall clock read AFTER the call
#    cannot catch a hang — it can only report one that already finished.
#    Catastrophic backtracking does not finish, so this case would have wedged
#    the probe until guard:hook-probes' 120s ceiling killed the whole job, with
#    no attributable diagnostic. `timeout` turns that into exit 124 and a named
#    failure.
#
# Bounded on wall clock rather than on a verdict, because the verdict was
# always correct — it just took forever to reach.
long_flags=$(python3 -c "print(' '.join(f'--flag{i} val{i}' for i in range(60)))")
redos_start=$(date +%s%N)
jq -n --arg c "git $long_flags nocommit" \
  '{tool_name:"Bash",tool_input:{command:$c}}' \
  | timeout 10 "$HOOK" >/dev/null 2>&1
redos_rc=$?
redos_ms=$(( ($(date +%s%N) - redos_start) / 1000000 ))
if [ "$redos_rc" -eq 124 ]; then
  printf 'FAIL  (timed out at 10s)  pathological flag run is backtracking\n'
  FAILURES=$((FAILURES + 1))
elif [ "$redos_rc" -ne 0 ]; then
  printf 'FAIL  (exit %d, expected 0)  60 dummy flags\n' "$redos_rc"
  FAILURES=$((FAILURES + 1))
elif [ "$redos_ms" -ge 2000 ]; then
  printf 'FAIL  (%dms, expected <2000ms)  pathological flag run is backtracking\n' "$redos_ms"
  FAILURES=$((FAILURES + 1))
else
  printf 'PASS  (%dms)  60 dummy flags stays well inside the bound\n' "$redos_ms"
fi
# Raw-payload pre-check boundary: the hook exits before forking jq when the RAW
# stdin has no git…commit token pair. `git status` has no `commit` at all;
# `echo commit && git status` has the tokens in the WRONG ORDER, and the glob
# needs git BEFORE commit — matching the decoded check it replaces. Both must
# stay silent, and a commit whose tokens sit behind a chain must still block
# (covered by the blocking cases above).
run 0 "pre-check: git verb with no commit token"  'git status --porcelain'                                 'services/probe.ts'
run 0 "pre-check: tokens in the wrong order"      'echo commit && git status'                              'services/probe.ts'
run 0 "clean tree commit"                         'git add -A && git commit -m "x"'
run 0 "docs-only dirty file"                      'git commit -m "x"'                                      'docs/probe-notes.md'
# Accepted-tradeoff pin: dirty-tree (not staged-set) design means an
# incidental lockfile diff blocks even a doc-only commit — escape hatch or
# stash is the sanctioned path.
run 2 "mixed tree: doc + incidental lockfile"     'git commit -m "x"'                                      'docs/probe-notes.md probe-lock.yaml'
# Highest-traffic path: feature branches never block, whatever is dirty.
TARGET_WT="$FEATURE_WT"
run 0 "feature branch, dirty ts stays silent"     'git add -A && git commit -m "x"'                        'services/probe.ts'
TARGET_WT=""

# Main is guarded exactly like develop.
TARGET_WT="$MAIN_WT"
run 2 "main branch, dirty ts blocks"              'git add -A && git commit -m "x"'                        'services/probe.ts'
TARGET_WT=""

# --- a leading `git switch … &&` decides the branch -------------------------
# The hook runs BEFORE the command, so the live branch is the one the command
# STARTS on; a leading `&&`-joined switch moves the commit before it runs
# (lib/branch_switch.py).
run 0 "switch: leading git switch -c feature && commit passes" \
  'git switch -c feat/x && git add a.ts && git commit -m y' 'services/probe.ts'
run 0 "switch: leading git checkout -b feature && commit passes" \
  'git checkout -b feat/x origin/develop && git commit -m y' 'services/probe.ts'
run 0 "switch: leading git switch --create feature && commit passes" \
  'git switch --create feat/x && git commit -m y' 'services/probe.ts'
# The canonical heredoc message is the one substitution a trusted chain may
# carry (a bare `cat <<MARKER`), including a body that mentions a moving verb.
run 0 "switch: a chain of allowlisted git subcommands passes" \
  'git switch -c x && git add a.ts && git status && git commit -m y' 'services/probe.ts'
run 0 "switch: leading switch && canonical heredoc commit passes" \
  "$(printf '%s\n' 'git switch -c feat/x && git add a.ts && git commit -m "$(cat <<'"'"'EOF'"'"'' \
    'fix: x' '' 'it'"'"'s safe to git switch develop; then cd away' 'EOF' ')"')" 'services/probe.ts'
# A switch TO a long-lived branch still blocks — from develop, and from a
# feature checkout, where the live branch alone would have passed.
run 2 "switch: leading git switch -C develop && commit blocks" \
  'git switch -C develop && git commit -m y' 'services/probe.ts'
run 2 "switch: leading git checkout -b main && commit blocks" \
  'git checkout -b main && git commit -m y' 'services/probe.ts'
TARGET_WT="$FEATURE_WT"
run 2 "switch: from a feature branch, git switch develop && commit blocks" \
  'git switch develop && git commit -m y' 'services/probe.ts'
TARGET_WT=""
# Shapes that are NOT read keep the live branch (develop here, so they block):
# a `;` join runs the commit even when the switch fails; plain checkout is
# branch-or-path ambiguous; a switch that is not the first segment; a global
# flag before the subcommand switches another checkout.
run 2 "switch: a ; join keeps the live branch" \
  'git switch -c feat/x; git commit -m y' 'services/probe.ts'
run 2 "switch: a newline join keeps the live branch" \
  "$(printf 'git switch -c feat/x\ngit commit -m y')" 'services/probe.ts'
# `&&&` is `&&` followed by a background `&`: the stray `&` is a non-`&&`
# join, so the switch is not read and the live branch decides (fails closed).
run 2 "switch: a &&& join keeps the live branch" \
  'git switch -c x &&& git commit -m y' 'services/probe.ts'
run 2 "switch: plain git checkout <name> is not read" \
  'git checkout feat/x && git commit -m y' 'services/probe.ts'
run 2 "switch: a switch that is not the first segment is not read" \
  'git status && git switch -c feat/x && git commit -m y' 'services/probe.ts'
run 2 "switch: a global flag before switch is not read" \
  'git -C /some/path switch -c feat/x && git commit -m y' 'services/probe.ts'
run 2 "switch: an expanded branch name is not read" \
  'git switch -c $BRANCH && git commit -m y' 'services/probe.ts'
# The leading switch is honoured only when NOTHING later in the command can
# move the branch or the checkout: each of these commits on develop at
# runtime, so each keeps the live branch (develop) and blocks.
run 2 "switch: a later git switch back to develop is not trusted" \
  'git switch -c x && git switch develop && git commit -m y' 'services/probe.ts'
run 2 "switch: a later git checkout develop is not trusted" \
  'git switch -c x && git checkout develop && git commit -m y' 'services/probe.ts'
run 2 "switch: a ; anywhere in the command is not trusted" \
  'git switch -c x && git commit -m y; git switch develop; git commit -am z' 'services/probe.ts'
# No second switch needed: when `switch -c x` fails (x exists), the `&&` chain
# is skipped but the commit after the `;` still runs on develop.
run 2 "switch: a ; after the chain is not trusted even with no later switch" \
  'git switch -c x && git commit -m y; git commit -am z' 'services/probe.ts'
run 2 "switch: a subshell later in the chain is not trusted" \
  'git switch -c x && (git switch develop) && git commit -m y' 'services/probe.ts'
run 2 "switch: a later switch inside a quoted substitution is not trusted" \
  'git switch -c x && git commit -m "$(git switch develop)"' 'services/probe.ts'
run 2 "switch: a later prefixed command that moves the branch is not trusted" \
  'git switch -c x && command git checkout develop && git commit -m y' 'services/probe.ts'
run 2 "switch: a later bash -c wrapper is not trusted" \
  "git switch -c x && bash -c 'git switch develop' && git commit -m y" 'services/probe.ts'
run 2 "switch: a later git alias (not allowlisted) is not trusted" \
  'git switch -c x && git co develop && git commit -m y' 'services/probe.ts'
run 2 "switch: a later git branch -M is not trusted" \
  'git switch -c x && git branch -M develop && git commit -m y' 'services/probe.ts'
# An UNQUOTED heredoc delimiter makes bash expand `$(…)` and backticks in the
# body before the commit runs, so a body can move the branch: each of these
# commits on develop at runtime. A QUOTED delimiter (`<<'EOF'`, `<<"EOF"`)
# suppresses that expansion, so the same body is data and the target holds.
run 2 "switch: an unquoted heredoc body substitution is not trusted" \
  "$(printf '%s\n' 'git switch -c x && git commit -F - <<EOF' 'fix: m $(git switch -q develop)' 'EOF')" \
  'services/probe.ts'
run 2 "switch: an unquoted heredoc inside the canonical cat message is not trusted" \
  "$(printf '%s\n' 'git switch -c x && git commit -m "$(cat <<EOF' 'fix: m $(git switch -q develop)' 'EOF' ')"')" \
  'services/probe.ts'
run 2 "switch: an unquoted heredoc body backtick is not trusted" \
  "$(printf '%s\n' 'git switch -c x && git commit -F - <<EOF' 'fix: m `git switch -q develop`' 'EOF')" \
  'services/probe.ts'
run 2 "switch: an unquoted <<- heredoc body substitution is not trusted" \
  "$(printf '%s\n' 'git switch -c x && git commit -F - <<-EOF' 'fix: m $(git switch -q develop)' 'EOF')" \
  'services/probe.ts'
run 0 "switch: a single-quoted heredoc delimiter keeps the body inert" \
  "$(printf '%s\n' "git switch -c x && git commit -F - <<'EOF'" 'fix: m $(git switch -q develop)' 'EOF')" \
  'services/probe.ts'
run 0 "switch: a double-quoted heredoc delimiter keeps the body inert" \
  "$(printf '%s\n' 'git switch -c x && git commit -F - <<"EOF"' 'fix: m $(git switch -q develop)' 'EOF')" \
  'services/probe.ts'
run 0 "switch: the canonical quoted cat message keeps a substitution body inert" \
  "$(printf '%s\n' "git switch -c x && git commit -m \"\$(cat <<'EOF'" 'fix: m $(git switch -q develop)' 'EOF' ')"')" \
  'services/probe.ts'
# A here-string `<<<` is not a heredoc: plain text there is trusted, and a
# substitution in it is caught by the raw substitution check.
run 0 "switch: a here-string message is not read as a heredoc" \
  'git switch -c x && git commit -F - <<< "fix: m"' 'services/probe.ts'
run 2 "switch: a substitution in a here-string is not trusted" \
  'git switch -c x && git commit -F - <<< "$(git switch -q develop)"' 'services/probe.ts'
# `--output` on a later log/diff/show writes an arbitrary file (a ref, the
# HEAD file), so it is not inert.
run 2 "switch: a later log --output=<file> is not trusted" \
  'git switch -c x && git log -1 --output=.git/HEAD && git commit -m y' 'services/probe.ts'
run 2 "switch: a later diff --output <file> is not trusted" \
  'git switch -c x && git diff --output .git/HEAD && git commit -m y' 'services/probe.ts'
run 2 "switch: a later show with a quoted --output= is not trusted" \
  'git switch -c x && git show "--output=.git/HEAD" && git commit -m y' 'services/probe.ts'
# `git mv` onto `.git/HEAD` rewrites HEAD (git exits 0 despite "invalid
# path"), so the commit lands on develop: `mv` and `rm` are not inert, and any
# later word naming a `.git` path component voids the target whatever its verb.
run 2 "switch: a later git mv onto .git/HEAD is not trusted" \
  'git switch -c feat/q && git add h.txt && git mv -f h.txt .git/HEAD && git commit -am x' 'services/probe.ts'
run 2 "switch: a later git rm is not trusted" \
  'git switch -c x && git rm -q a.ts && git commit -m y' 'services/probe.ts'
run 2 "switch: a later word with a ./.git/ component is not trusted" \
  'git switch -c x && git add ./.git/HEAD && git commit -m y' 'services/probe.ts'
run 2 "switch: a later word with an upper-case .GIT component is not trusted" \
  'git switch -c x && git add x/.GIT/y && git commit -m y' 'services/probe.ts'
run 2 "switch: a later redirect target with a .git component is not trusted" \
  'git switch -c x && git log -1 >.git/config && git commit -m y' 'services/probe.ts'
run 0 "switch: a .gitignore path is not a .git component" \
  'git switch -c x && git add .gitignore && git commit -m y' 'services/probe.ts'
# A numeric fd redirect (`2>&1`, `>&2`) is not a background `&`; a pipe stays
# a non-`&&` join.
run 0 "switch: a trailing 2>&1 redirect is not a separator" \
  "git switch -c feat/n && git add src/a.ts && git commit -m 'feat: x' 2>&1" 'services/probe.ts'
run 0 "switch: a >&2 redirect is not a separator" \
  'git switch -c feat/n && git status >&2 && git commit -m y' 'services/probe.ts'
run 2 "switch: a pipe after a 2>&1 redirect is not trusted" \
  'git switch -c feat/n && git commit -m y 2>&1 | tail -5' 'services/probe.ts'
run 2 "switch: a background & after a 2>&1 redirect is not trusted" \
  'git switch -c feat/n && git commit -m y 2>&1 &' 'services/probe.ts'
# `git push --receive-pack=<cmd>` to a local path runs <cmd>, which can switch
# this checkout's branch (measured: git 2.50.1 moved HEAD to develop, exit 0).
run 2 "switch: a later git push --receive-pack is not trusted" \
  "git switch -c x && git push --receive-pack='git switch -q develop; git-receive-pack' . HEAD:refs/heads/y && git commit -m y" \
  'services/probe.ts'
# The switch target is the branch of THIS checkout: a later -C sends the
# commit to another checkout, so the target says nothing about it. From a
# feature worktree, this commits into the develop worktree.
printf 'probe\n' > "$WT/services/probe-sibling.ts"
TARGET_WT="$FEATURE_WT"
run 2 "switch: a later git -C <develop checkout> commit is not trusted" \
  "git switch -c x && git -C $WT commit -m y"
TARGET_WT=""
rm -f "$WT/services/probe-sibling.ts"
# A GIT_DIR / GIT_WORK_TREE environment relocates every later git call, so
# neither the switch target nor the -C directory can be trusted.
run 2 "cross-repo: a GIT_DIR export voids the -C directory" \
  "export GIT_DIR=$WT/.git GIT_WORK_TREE=$WT; git -C $OTHER_REPO commit -m y" 'services/probe.ts'

# --- cross-repo commits ------------------------------------------------------
# The first two rows commit in another repository, so the develop checkout's
# branch and dirty tree must not be judged. A directory whose toplevel resolves
# and differs is silent; everything the helper cannot place keeps the live
# evaluation.
run 0 "cross-repo: git -C <other repo> commit" \
  "git -C $OTHER_REPO commit -m x" 'services/probe.ts'
run 0 "cross-repo: cd <other repo> && git commit" \
  "cd $OTHER_REPO && git commit -m x" 'services/probe.ts'
run 0 "cross-repo: git -C <other worktree> commit" \
  "git -C $FEATURE_WT commit -m x" 'services/probe.ts'
# A sibling worktree's branch is read at hook time, but a non-inert other
# segment can move that worktree before the commit runs: here the leading
# switch puts the feature worktree on develop, so the commit lands on develop.
# With any non-inert other segment the sibling is judged as if on develop
# (fail closed) — its dirty tree still decides. The second row is the accepted
# over-block: the hook cannot see what `make` runs, so it is not inert.
printf 'probe\n' > "$FEATURE_WT/services/probe-sibling.ts"
run 2 "cross-repo: a switch of the sibling worktree before its commit is not trusted" \
  "git -C $FEATURE_WT switch -q develop && git -C $FEATURE_WT commit -am x" 'services/probe.ts'
run 2 "cross-repo: a non-inert other segment judges a feature sibling as develop" \
  "make && git -C $FEATURE_WT commit -m x"
rm -f "$FEATURE_WT/services/probe-sibling.ts"
# A failing helper (lib/branch_switch.py raising) leaves the switch target and
# commit directory empty, so the live evaluation decides. The same two commands
# pass above with a working helper ("switch: leading git switch -c feature &&
# commit passes", "cross-repo: git -C <other repo> commit"); here they block.
BROKEN_HOOK_DIR="$TMP_BASE/broken-helper-hooks"
mkdir -p "$BROKEN_HOOK_DIR"
cp -R "$SCRIPT_DIR/lib" "$BROKEN_HOOK_DIR/lib"
cp "$HOOK" "$BROKEN_HOOK_DIR/develop-code-commit-guard.sh"
printf 'raise RuntimeError("probe: simulated helper failure")\n' > "$BROKEN_HOOK_DIR/lib/branch_switch.py"
REAL_HOOK="$HOOK"
HOOK="$BROKEN_HOOK_DIR/develop-code-commit-guard.sh"
run 2 "helper failure: a leading switch is not read, the live develop branch blocks" \
  'git switch -c feat/x && git add a.ts && git commit -m y' 'services/probe.ts'
run 2 "helper failure: a -C to another repo is not read, this checkout is judged" \
  "git -C $OTHER_REPO commit -m x" 'services/probe.ts'
HOOK="$REAL_HOOK"
# A sibling WORKTREE of this same repository is still this repo's commit: the
# gate re-points at that checkout, so a commit into a worktree ON develop with
# dirty code blocks even though the checkout the hook runs in is a feature
# branch with a clean tree. The dirty file lives in the develop worktree only.
printf 'probe\n' > "$WT/services/probe-sibling.ts"
TARGET_WT="$FEATURE_WT"
run 2 "cross-repo: git -C <sibling worktree on develop> commit blocks" \
  "git -C $WT commit -m x"
TARGET_WT=""
# The same sibling reached by a cd/pushd/env -C that is not the chain's first
# segment, run from the FEATURE worktree (whose own state passes, so each exit 2
# below is the sibling being judged, not this checkout). A relative cd from the
# starting checkout is resolved against it: a subdirectory of this tree has this
# toplevel and is judged live (exit 0), a nested worktree is judged as itself; a directory
# change the hook cannot resolve blocks outright with its remedy.
TARGET_WT="$FEATURE_WT"
run 2 "cross-repo: a later cd into the develop sibling worktree blocks" \
  "git status && cd $WT && git commit -m y"
run 2 "cross-repo: pushd into the develop sibling worktree blocks" \
  "git status && pushd $WT && git commit -m y"
run 2 "cross-repo: env -C <develop sibling worktree> git commit blocks" \
  "env -C $WT git commit -m y"
run 0 "cross-repo: a relative cd into a subdir of this feature checkout passes" \
  'git status && cd services && git commit -m y'
# A plain relative cd (or -C) from the feature checkout that reaches a develop
# worktree nested under it is judged in THAT worktree: its dirty code blocks.
printf 'probe\n' > "$NESTED_WT/services/probe-nested.ts"
run 2 "cross-repo: a relative cd into a develop worktree nested in this checkout blocks" \
  "cd $NESTED_REL && git commit -m y"
run 2 "cross-repo: a relative -C into a develop worktree nested in this checkout blocks" \
  "git -C $NESTED_REL commit -m y"
rm -f "$NESTED_WT/services/probe-nested.ts"
run 2 "cross-repo: a bare commit and a commit after cd into the develop sibling block" \
  "git commit -m a && cd $WT && git commit -m b"
# A `;` (or newline, or `||`) after a cd leaves open that the cd did not run:
# the commit lands in this feature checkout OR the develop sibling, so the
# locations span two checkouts and the command blocks (the live feature state
# alone, which would pass, is not where the commit is certain to land).
run_msg 2 "cross-repo: commits in more than one checkout block" \
  "git status; cd $WT; git commit -m y" 'more than one checkout'
run 2 "cross-repo: a newline-joined cd into the develop sibling blocks" \
  "git status
cd $WT
git commit -m y"
run 2 "cross-repo: a || after a cd into the develop sibling blocks" \
  "cd $WT || true; git commit -m y"
run 2 "cross-repo: a || true && chain after a cd into the develop sibling blocks" \
  "cd $WT || true && git commit -m y"
# One command, one checkout: a `;` AFTER the cd'd commit or BEFORE the cd (with
# `&&` between the cd and the commit) leaves the sibling as the only location,
# which is judged as itself (dirty code on develop).
run 2 "cross-repo: a ; after the commit still judges the develop sibling" \
  "cd $WT && git commit -m y; git status"
run 2 "cross-repo: a ; before the cd still judges the develop sibling" \
  "git status; cd $WT && git commit -m y"
# Two locations, one toplevel: a cd back into this very checkout beside the
# start is ONE checkout (dedupe), so the clean feature state decides.
run 0 "cross-repo: a ; cd into this checkout's root dedupes to one checkout" \
  "git status; cd $FEATURE_WT; git commit -m y"
# The same through a subdirectory: `<start>` and `services` differ as text and
# match only once each resolves to its toplevel.
run 0 "cross-repo: a ; cd into a subdir of this checkout dedupes by toplevel" \
  "git status; cd services; git commit -m y"
# A location that does not resolve to a toplevel counts as the starting
# checkout, so this reads like a bare commit here.
run 0 "cross-repo: a ; cd into a nonexistent dir counts as this checkout" \
  "git status; cd /nonexistent-dir-xyz; git commit -m y"
run_msg 2 "cross-repo: an unreadable directory change before the commit blocks" \
  'cd - && git commit -m y' 'git -C <absolute dir> commit'
TARGET_WT=""
rm -f "$WT/services/probe-sibling.ts"
# The override token through the same re-point: from a FEATURE worktree with a
# clean index, `TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git -C <develop worktree>
# commit` must judge THAT worktree's index exactly as the same commit run
# inside it would — a staged gated file blocks, a staged doc passes even with
# unstaged code beside it (the override ignores the dirty tree). Judged in the
# feature worktree instead, the first row would exit 0 on the branch check;
# judged by the working-tree gate instead of the override, the second would
# block on the unstaged code.
override_sibling() { # <expected> <label> <staged relpath> [unstaged relpath]
  local expected="$1" label="$2" staged="$3" dirty="${4:-}" f
  for f in $staged $dirty; do
    mkdir -p "$WT/$(dirname "$f")"
    printf 'probe\n' > "$WT/$f"
  done
  git -C "$WT" add -- $staged
  TARGET_WT="$FEATURE_WT"
  run "$expected" "$label" "TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git -C $WT commit -m 'docs: x'"
  TARGET_WT=""
  git -C "$WT" reset -q --hard HEAD
  for f in $staged $dirty; do
    rm -f "$WT/$f"
  done
}
override_sibling 2 "cross-repo: override token, -C <sibling on develop>, staged code blocks" \
  'services/probe-ovr.ts'
override_sibling 0 "cross-repo: override token, -C <sibling on develop>, staged doc passes beside unstaged code" \
  'tracker/probe-ovr.md' 'services/probe-ovr-dirty.ts'
run 2 "cross-repo: cd <this checkout> && git commit still blocks" \
  "cd $WT && git commit -m x" 'services/probe.ts'
run 2 "cross-repo: a second commit in this checkout still blocks" \
  "git -C $OTHER_REPO commit -m x && git commit -m y" 'services/probe.ts'
run 2 "cross-repo: a ; join after cd keeps the live checkout" \
  "cd $OTHER_REPO; git commit -m x" 'services/probe.ts'
run 2 "cross-repo: a relative -C directory is not resolved" \
  'git -C ../elsewhere commit -m x' 'services/probe.ts'
# A `..` step is resolved physically by git and the shell (through a symlink
# it leaves the directory the text names), so no path with one is read.
run 2 "cross-repo: a -C path with a .. step through a symlink is not read" \
  "git -C $OTHER_REPO/l/.. commit -am x" 'services/probe.ts'
run 2 "cross-repo: a cd with a .. step blocks as unreadable" \
  "cd $OTHER_REPO/l/.. && git commit -am x" 'services/probe.ts'
run 2 "cross-repo: a relative -C join with a .. step is not read" \
  "git -C $OTHER_REPO -C l/.. commit -am x" 'services/probe.ts'
run 2 "cross-repo: a commit inside a substitution still blocks" \
  "git -C $OTHER_REPO commit -m \"\$(git commit -m y)\"" 'services/probe.ts'
run 2 "cross-repo: a commit inside a bash -c wrapper still blocks" \
  "git -C $OTHER_REPO commit -m x && bash -c 'git commit -m y'" 'services/probe.ts'
# A `-c <key>=<value>` global flag can relocate the work tree (core.worktree)
# or run commands, so any `-c` voids the directory read and the live checkout
# is judged.
run 2 "cross-repo: a -c global flag voids the -C directory" \
  "git -c core.worktree=$WT -C $OTHER_REPO commit -m x" 'services/probe.ts'
# A non-inert earlier segment can re-point the directory after the hook has
# resolved it: here $LNK resolves to the other repo at hook time, and the `ln`
# re-targets it at the develop checkout before the commit runs. Such a command
# never earns the different-repository silence; the live checkout is judged.
LNK="$TMP_BASE/probe-lnk"
ln -sfn "$OTHER_REPO" "$LNK"
run 2 "cross-repo: a non-inert earlier segment voids the different-repo silence" \
  "ln -sfn $WT $LNK && git -C $LNK commit -m x" 'services/probe.ts'

# --- payload cwd (the Bash shell's persisted cwd) ----------------------------
# The Bash tool keeps its cwd between calls and the payload carries it as
# `.cwd`; the guard starts there, falling back to the project dir. Each row's
# project dir (CLAUDE_PROJECT_DIR) and shell cwd differ on purpose.
# Project = develop checkout (dirty code), shell sits in a feature worktree:
# the bare commit lands on the feature branch.
PAYLOAD_CWD="$FEATURE_WT"
run 0 "cwd: a bare commit from a shell in a feature worktree is judged there" \
  'git commit -m x' 'services/probe.ts'
# A relative cd resolves against the shell's cwd, not the project dir: only the
# nested develop worktree (under the shell's feature worktree) holds the code.
printf 'probe\n' > "$NESTED_WT/services/probe-nested.ts"
run 2 "cwd: a relative cd is resolved against the shell cwd" \
  "cd $NESTED_REL && git commit -m y"
rm -f "$NESTED_WT/services/probe-nested.ts"
# Shell sits in an unrelated repository: a bare commit there is not this repo's.
PAYLOAD_CWD="$OTHER_REPO"
run 0 "cwd: a bare commit from a shell in another repository is silent" \
  'git commit -m x' 'services/probe.ts'
# A non-inert segment could re-point the directory: fall back to the project dir.
run 2 "cwd: a non-inert segment from a foreign shell falls back to the project dir" \
  "make && git -C $OTHER_REPO commit -m x" 'services/probe.ts'
# The unreadable-directory block fires whatever the shell's cwd.
run 2 "cwd: an unreadable directory change still blocks from a foreign shell" \
  'cd - && git commit -m y'
# Same repository, subdirectory: judged as the checkout it is in.
PAYLOAD_CWD="$WT/services"
run 2 "cwd: a shell in a subdirectory of this checkout is judged as this checkout" \
  'git commit -m x' 'services/probe.ts'
# A cwd that cannot be entered falls back to the project dir.
PAYLOAD_CWD="$TMP_BASE/no-such-dir"
run 2 "cwd: a nonexistent payload cwd falls back to the project dir" \
  'git commit -m x' 'services/probe.ts'
# Project = feature worktree (clean), shell sits in the develop worktree.
PAYLOAD_CWD="$WT"
printf 'probe\n' > "$WT/services/probe-cwd.ts"
TARGET_WT="$FEATURE_WT"
run 2 "cwd: a bare commit from a shell in the develop worktree blocks" \
  'git commit -m x'
# A -C into a Tzurot checkout from a foreign shell is still judged.
PAYLOAD_CWD="$OTHER_REPO"
run 2 "cwd: git -C <develop checkout> from a foreign shell is still judged" \
  "git -C $WT commit -m x"
TARGET_WT=""
PAYLOAD_CWD=""
rm -f "$WT/services/probe-cwd.ts"

# Rename decomposition: a staged gated→non-gated rename must still block.
# Without --no-renames it renders as one `R old.ts -> new.md` line whose
# END is the non-gated extension — the historical slip; decomposed D/A
# lines check the .ts side independently. Uses a real tracked .ts and a
# hard reset scoped to the throwaway probe worktree.
git -C "$WT" mv services/bot-client/src/index.ts docs/probe-renamed.md 2>/dev/null
jq -n '{tool_name:"Bash",tool_input:{command:"git commit -m \"x\""}}' \
  | CLAUDE_PROJECT_DIR="$WT" "$HOOK" >/dev/null 2>&1
RENAME_EXIT=$?
git -C "$WT" reset -q --hard HEAD
if [ "$RENAME_EXIT" -eq 2 ]; then
  printf 'PASS  (exit 2)  staged gated→non-gated rename blocks\n'
else
  printf 'FAIL  (exit %d, expected 2)  staged gated→non-gated rename blocks\n' "$RENAME_EXIT"
  FAILURES=$((FAILURES + 1))
fi

# Malformed tool input fails OPEN (visibility guard, never a work-stopper).
printf 'not json at all' | CLAUDE_PROJECT_DIR="$WT" "$HOOK" >/dev/null 2>&1
if [ $? -eq 0 ]; then
  printf 'PASS  (exit 0)  malformed tool-input fails open\n'
else
  printf 'FAIL  malformed tool-input should fail open\n'
  FAILURES=$((FAILURES + 1))
fi

# --- commit header pre-check ------------------------------------------
# Isolates the header check from the develop/gated-file check below it: no
# case here passes a dirty file, so a bad header must block on a CLEAN tree
# (the header runs BEFORE the branch/gated-file gate) and a good header must
# exit 0 with nothing dirty at all.

# Exactly 101 characters: "feat: " (6) + 95 'w' characters = 101 — one over
# commitlint's header-max-length of 100.
SUBJECT_101="feat: $(printf 'w%.0s' $(seq 1 95))"
# Exactly 100 characters (the boundary, one under the block) — the
# discriminating pair against SUBJECT_101: without this case, the length
# check could be `>= 100` or `> 90` and nothing here would notice.
SUBJECT_100="feat: $(printf 'w%.0s' $(seq 1 94))"
# A valid lowercase 90-character subject.
SUBJECT_90="feat: $(printf 'w%.0s' $(seq 1 84))"

# A SECOND, distinct over-length subject (105 chars, different prefix and
# fill word) so this case's ack key never collides with SUBJECT_101's —
# the ack key hashes the SUBJECT text, and a shared key would let the first
# case's block silently ack the second.
SUBJECT_105_HEREDOC="docs: $(printf 'q%.0s' $(seq 1 99))"

# The canonical heredoc commit form carrying the over-length first line
# instead of a short one. \$ is escaped so bash does not attempt the
# substitution while building this string — the resulting value is inert
# text, exactly like CANONICAL_HEREDOC above.
HEREDOC_LONG_SUBJECT="git add -A && git commit -m \"\$(cat <<'EOF'
$SUBJECT_105_HEREDOC

Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)\""

run 2 "101-char subject blocks (header-max-length)"         "git commit -m \"$SUBJECT_101\""
run 0 "100-char subject at the boundary passes"              "git commit -m \"$SUBJECT_100\""
run 2 "subject opens with a task id"                          'git commit -m "TASK-12 foo"'
# Discriminates the taskopen BRANCH, which the exit-code case above cannot:
# with taskopen deleted the commit still blocks (subject-case catches the
# uppercase T), so only the reason text distinguishes the two rules.
run_reason "opens with a task id" "task-id opener reports the taskopen reason, not subject-case" 'git commit -m "TASK-13 bar"'
run 2 "subject starts uppercase"                              'git commit -m "Fix: x"'
run 0 "valid lowercase 90-char subject passes"                "git commit -m \"$SUBJECT_90\""
run 0 "heredoc form with a valid subject passes"              "$CANONICAL_HEREDOC"
run 2 "heredoc form with an over-length 105-char subject blocks" "$HEREDOC_LONG_SUBJECT"
# commitlint subject-case fires on the FIRST character of the subject, which
# is lowercase here ("f" of "feat") — the violation is in the remainder
# after the conventional-commit prefix is stripped ("Add thing").
run 2 "subject-case: uppercase after a conventional-commit prefix blocks" 'git commit -m "feat(scope): Add thing"'
# A substituted message is judged only up to its first unescaped `$(` or
# backtick (commitlint judges the expanded message in commit-msg): the
# leading-substitution rows show a leading substitution leaves an empty prefix
# (scored ok); the mid-string rows show the cut-then-judge path; the fillers
# keep each unexpanded value over 100 characters so a missing cut would trip
# the length rule.
PRINTF_BODY="fix: short subject\\n\\n$(printf 'p%.0s' $(seq 1 100))"
BACKTICK_BODY="fix: short subject\\n\\n$(printf 'b%.0s' $(seq 1 100))"
MID_PRINTF_BODY="thing\\n\\n$(printf 'm%.0s' $(seq 1 100))"
LEADING_WS_BODY="fix: leading ws\\n\\n$(printf 'l%.0s' $(seq 1 100))"
SINGLE_QUOTED_BODY="$(printf 's%.0s' $(seq 1 100))"
ESCAPED_SUB_BODY="$(printf 'e%.0s' $(seq 1 100))"
EVEN_BACKSLASH_SUB_BODY="$(printf 'd%.0s' $(seq 1 100))"
ARITH_SUB_BODY="$(printf 'a%.0s' $(seq 1 100))"
MID_BACKTICK_BODY="$(printf 'k%.0s' $(seq 1 100))"
run 0 "command-substitution subject (printf) is skipped by pre-check"     "git commit -m \"\$(printf '$PRINTF_BODY')\""
run 0 "backtick command-substitution subject is skipped by pre-check"     "git commit -m \"\`printf '$BACKTICK_BODY'\`\""
run 0 "mid-string command substitution is cut before pre-check length"    "git commit -m \"fix: thing \$(printf '$MID_PRINTF_BODY')\""
run 2 "mid-string substitution still judges the literal prefix on case"   "git commit -m \"Fix thing \$(printf 'x')\""
run 2 "an escaped substitution opener is literal text and still judged (length)" "git commit -m \"fix: \\\$($ESCAPED_SUB_BODY)\""
run 0 "an even backslash run before a substitution is a real substitution (cut)" "git commit -m \"fix: \\\\\$(printf '$EVEN_BACKSLASH_SUB_BODY')\""
run 0 "arithmetic expansion is cut like a substitution"                   "git commit -m \"fix: \$((1+1)) $ARITH_SUB_BODY\""
run 0 "a mid-string backtick substitution is cut"                         "git commit -m \"fix: thing \`printf '$MID_BACKTICK_BODY'\`\""
run 0 "leading whitespace before command substitution is skipped by pre-check" "git commit -m \" \$(printf '$LEADING_WS_BODY')\""
run 2 "single-quoted text opening with \$(...) is judged literally (length)" 'git commit -m '"'"'$(printf '"$SINGLE_QUOTED_BODY"')'"'"''

# --- header sub-check naming (the `which:` banner line) ---------------------
# The ack file is keyed by subject hash, so a subject reused from a case above
# would already be acked by the time these run and pass through unblocked on
# the second evaluation — every subject below is fresh to this file.
SUBJECT_101_WHICH="feat: $(printf 'z%.0s' $(seq 1 95))"
run_msg 2 "which: names header-max-length with the measured length" \
  "git commit -m \"$SUBJECT_101_WHICH\"" 'which: header-max-length (101 > 100)'
run_msg 2 "which: names subject-case" \
  'git commit -m "Wiring Check Subject"' 'which: subject-case'
run_msg 2 "which: names task-id-leading-subject" \
  'git commit -m "TASK-9001 wiring probe subject"' 'which: task-id-leading-subject'

# --- header subject extraction is scoped to the commit's OWN segment -------
# An earlier command's own -m in the same chain (e.g. `git stash push -m
# "..."`) must not supply the "subject" the header check evaluates — that
# earlier value has nothing to do with the actual `git commit` invocation.
# REGRESSION CASE: the earlier -m opens uppercase; the real commit's subject
# is fine, so this must NOT block.
run 0 "chained -m before the real commit does not supply its subject" \
  'git stash push -m "WIP before rebase" && git commit -m "feat: x"'
# The mirror: an earlier -m is fine, but the chain's LAST real `git commit`
# carries the bad subject — pins that the fix did not simply disable the
# check by always grabbing the FIRST commit-shaped segment.
run 2 "the chain's actual last commit still blocks on its own subject" \
  'git commit -m "fine one" && git commit -m "Bad Subject"'
# Every commit segment is evaluated, not just the last one: a bad FIRST
# commit blocks even though the chain also carries a later clean one — a
# chain halts at its first rejected commit, so that first bad subject is the
# one a developer actually hits. Distinct subjects per case (exit-code vs.
# reason) so neither shares an ack key with the other new cases above.
run 2 "the chain's FIRST commit blocks even with a later clean one" \
  'git commit -m "Reversed Bad Subject One" && git commit -m "fine two"'
run_reason "Reversed Bad Subject Two" "reversed-order reason names the FIRST segment's subject, not the second" \
  'git commit -m "Reversed Bad Subject Two" && git commit -m "fine three"'

# --- header check does not fire on a SUBSTITUTION-ONLY match ---------------
# REGRESSION CASE: a `sed` replacement quoting a commit EXAMPLE in backticks,
# joined to a preceding `-m` by sed's own `\&` escaping (needed to emit a
# literal `&` rather than sed's "whole match" meaning). The whole `s|...|`
# argument is single-quoted, so bash never executes any of this — the
# backticks are inert prose describing a shell command, not a real
# invocation. The substitution scan now skips a span opening inside single
# quotes, so detection no longer fires here at all; the header check must not
# fire either, and the row pins that end state: it used to run on the full raw
# command anyway, and its own chain-split does not recognize `\&\&` as a
# separator, so it picked up the stash's `-m` (the FIRST one in the glued
# segment) as though it were the quoted commit's subject and blocked on text
# nobody ever committed.
BACKTICKED_COMMIT_EXAMPLE='sed -i '"'"'s|old|see (`git stash push -m "WIP before rebase" \&\& git commit -m "feat: x"`) here|'"'"' body.md'
run 0 "backticked commit example joined by escaped && is not a real commit" "$BACKTICKED_COMMIT_EXAMPLE"

# The bare-parenthesis sibling — identical text minus the backticks, so no
# substitution span exists at all and detection never fires by any path.
# Already passed before the fix; pinned here so the fix is not mistaken for
# having achieved case1 by disabling the header check outright.
BARE_COMMIT_EXAMPLE='sed -i '"'"'s|old|see (git stash push -m "WIP before rebase" \&\& git commit -m "feat: x") here|'"'"' body.md'
run 0 "bare-parenthesis equivalent (no substitution span) also passes" "$BARE_COMMIT_EXAMPLE"

# DISCRIMINATION: a REAL commit with its own bad subject, in the SAME command
# as backticked prose quoting a DIFFERENT commit's subject. Proves the fix
# narrows the header check's trigger rather than suppressing it outright —
# the real, top-level `git commit` still gets checked and still blocks, on
# its OWN subject, never the quoted example's. Two distinct subjects (exit-
# code vs. reason) so neither call's ack key silently absorbs the other's.
run 2 "a real bad commit blocks on its own subject beside quoted prose" \
  'git commit -m "Never Should Surface One" && sed -i '"'"'s|old|see (`git stash push -m "WIP before rebase" \&\& git commit -m "feat: x"`) here|'"'"' body.md'
run_reason "Never Should Surface Two" "reason names the REAL commit's subject, not the quoted example's" \
  'git commit -m "Never Should Surface Two" && sed -i '"'"'s|old|see (`git stash push -m "WIP before rebase" \&\& git commit -m "feat: x"`) here|'"'"' body.md'

# --- header check is independent of the develop/main escape hatch ----------
# TZUROT_ALLOW_DEVELOP_CODE_COMMIT unlocks the gated-file/branch gate only —
# the header pre-check runs on every branch and must not honour it.
run 2 "escape token does not unlock the header pre-check" \
  'TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m "Bad Subject Two"'

# --- heredoc subject extraction recognizes --message, not just -m ----------
SUBJECT_LONG_MESSAGE="chore: $(printf 'z%.0s' $(seq 1 100))"
HEREDOC_LONG_MESSAGE="git add -A && git commit --message \"\$(cat <<'EOF'
$SUBJECT_LONG_MESSAGE

Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)\""
run 2 "heredoc form via --message with an over-length subject blocks" "$HEREDOC_LONG_MESSAGE"

# --- heredoc subject extraction recognizes the --message=$(...) `=` form ---
# REGRESSION CASE: the heredoc regex required whitespace after -m/--message
# while _plain_subject accepts `=` too. `--message=$(cat …)` used to skip the
# heredoc branch entirely, find no inline -m/--message argument on the plain-
# form fallback either, and pass an over-length subject through unchecked.
SUBJECT_LONG_MESSAGE_EQ="chore: $(printf 'y%.0s' $(seq 1 100))"
HEREDOC_EQ_LONG_MESSAGE="git add -A && git commit --message=\$(cat <<'EOF'
$SUBJECT_LONG_MESSAGE_EQ

Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)"
run 2 "heredoc form via --message=(...) (equals, no space) with an over-length subject blocks" "$HEREDOC_EQ_LONG_MESSAGE"

# --- classification runs on quote-stripped text, not raw (the class fix) ---
# REGRESSION CASE: a `sed` replacement quoting a commit EXAMPLE in an EARLIER
# chain segment, joined by a plain `&&` (not sed's own `\&\&` escaping — that
# shape was already covered above). The naive chain-split classified segment
# 1 (the sed invocation) as a commit invocation because `is_commit_invocation`
# matched the quoted example's `git commit` tokens literally, ignoring the
# surrounding single quotes — so it extracted "Round Three Ignored Subject"
# as though IT were the real commit's subject and blocked before ever
# reaching the real, valid commit in segment 2. The fix classifies from the
# quote-stripped `cmd`, where the quoted example collapses to a placeholder
# and carries no `git`/`commit` tokens to match.
ROUND3_REPRO='sed -i '"'"'s/old/git commit -m "Round Three Ignored Subject"/'"'"' notes.md && git commit -m "feat: round three real commit"'
run 0 "quoted commit-shaped prose in an earlier segment does not block a valid later commit" "$ROUND3_REPRO"

# DISCRIMINATION: the mirror of the round-3 case, with the REAL commit's own
# subject now bad. Proves the classification fix narrows what counts as a
# commit segment rather than suppressing the header check outright — the
# real, later `git commit` still gets evaluated and still blocks, on its OWN
# subject, never the quoted example's. Distinct subjects for the exit-code
# vs. reason checks so neither call's ack key silently absorbs the other's.
ROUND3_MIRROR='sed -i '"'"'s/old/git commit -m "Round Three Ignored Subject Two"/'"'"' notes.md && git commit -m "Round Three Real Bad Subject One"'
run 2 "the mirror: a real bad commit after quoted prose in an earlier segment still blocks" "$ROUND3_MIRROR"
ROUND3_MIRROR_REASON='sed -i '"'"'s/old/git commit -m "Round Three Ignored Subject Three"/'"'"' notes.md && git commit -m "Round Three Real Bad Subject Two"'
run_reason "Round Three Real Bad Subject Two" "reason names the REAL later commit's subject, not the quoted prose's" "$ROUND3_MIRROR_REASON"

# --- the heredoc branch gets the round-3 treatment too (round-4 class fix) -
# REGRESSION CASE: round 3 fixed classification for the PLAIN -m path only —
# the heredoc branch still ran a single whole-raw `re.search` for
# `-m "$(cat <<TOKEN' ... TOKEN)"` with no check that the match sits inside an
# inert quoted span. An `echo` of the canonical commit-message form (the exact
# shape `05-tooling.md` and `/tzurot-git-workflow` document as literal prose,
# and this probe file's own $CANONICAL_HEREDOC fixture) joined by `&&` to a
# REAL, later, plain-`-m` commit put the fake example leftmost in raw, so the
# whole-raw search picked "Round Four Ignored Subject" as the header verdict's
# subject before the real commit was ever evaluated. The fix gives the
# heredoc branch the same classify-from-quote-stripped-text/extract-from-raw
# split the plain path already had, via a per-match sentinel so the chain
# split can't be shredded by the heredoc body's own embedded newlines.
ROUND4_HEREDOC_REPRO='echo '\''Canonical form: git commit -m "$(cat <<EOF
Round Four Ignored Subject
EOF
)"'\'' && git commit -m "feat: round four real commit"'
run 0 "quoted heredoc-shaped commit example in an earlier segment does not block a valid later commit" "$ROUND4_HEREDOC_REPRO"

# DISCRIMINATION: the mirror of the round-4 case, with the REAL later commit's
# own subject now bad. Proves the classification fix narrows what counts as a
# commit segment rather than suppressing the heredoc header check outright —
# the real, later `git commit` still gets evaluated and still blocks, on its
# OWN subject, never the quoted example's. Distinct subjects for the exit-code
# vs. reason checks so neither call's ack key silently absorbs the other's.
ROUND4_MIRROR='echo '\''Canonical form: git commit -m "$(cat <<EOF
Round Four Ignored Subject Two
EOF
)"'\'' && git commit -m "Round Four Real Bad Subject One"'
run 2 "the mirror: a real bad commit after quoted heredoc-shaped prose in an earlier segment still blocks" "$ROUND4_MIRROR"
ROUND4_MIRROR_REASON='echo '\''Canonical form: git commit -m "$(cat <<EOF
Round Four Ignored Subject Three
EOF
)"'\'' && git commit -m "Round Four Real Bad Subject Two"'
run_reason "Round Four Real Bad Subject Two" "reason names the REAL later commit's subject, not the quoted heredoc-shaped prose's" "$ROUND4_MIRROR_REASON"

# --- -am and other combined short-flag clusters ending in `m` --------------
# `_plain_subject`'s alternation was literal `-m`/`--message`, so
# `git commit -am "..."` matched no inline argument and the header check
# silently reported "ok" regardless of the subject. Extended to recognize a
# combined short-flag cluster ending in `m`, anchored to a fresh flag
# boundary so it cannot match mid-word inside an unrelated long flag.
run 2 "combined short flag -am carries the message argument"       'git commit -am "Bad Uppercase Subject One"'
run 2 "combined short flag -cam carries the message argument"      'git commit -cam "Bad Uppercase Subject Cam"'
run 0 "a cluster NOT ending in m is not treated as a message flag" 'git commit -ac "Bad Looking Quoted String"'
run 0 "--amend -m is unaffected by the cluster alternative"        'git commit --amend -m "totally fine amend subject"'

# --- header check runs on the feature branch too (branch-independence) -----
# The header pre-check is deliberately NOT gated behind the develop/main
# check — it runs on every branch. Every other header case above runs
# against the default develop worktree; nothing until now pinned that the
# check also fires away from develop/main, so a regression that accidentally
# moved it behind the branch gate would pass the whole suite unnoticed.
TARGET_WT="$FEATURE_WT"
run 2 "header check fires on a feature branch, not just develop/main" 'git commit -m "Feature Branch Header Subject"'
TARGET_WT=""

# Version-bump exception: tracked package.json files whose diffs touch only
# their "version" line pass; a bump touching anything else blocks; an
# untracked manifest blocks (covered above by "dirty json manifest").
bump_probe() {
  local expected="$1" label="$2" extra_edit="${3:-}"
  sed -i 's/"version": "[^"]*"/"version": "9.9.9-probe.1"/' "$WT/package.json"
  sed -i 's/"version": "[^"]*"/"version": "9.9.9-probe.1"/' "$WT/services/bot-client/package.json"
  if [ "$extra_edit" = "codefile" ]; then
    printf 'probe\n' > "$WT/services/probe.ts"
  fi
  if [ "$extra_edit" = "blank" ]; then
    printf '\n' >> "$WT/services/bot-client/package.json"
  elif [ -n "$extra_edit" ]; then
    printf '"probe": "x"\n' >> "$WT/services/bot-client/package.json"
  fi
  jq -n '{tool_name:"Bash",tool_input:{command:"git add -A && git commit -m \"x\""}}' \
    | CLAUDE_PROJECT_DIR="$WT" "$HOOK" >/dev/null 2>&1
  local actual=$?
  git -C "$WT" checkout -- package.json services/bot-client/package.json 2>/dev/null
  rm -f "$WT/services/probe.ts"
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}
bump_probe 0 "version-only bump across manifests passes"
bump_probe 2 "bump plus a non-version manifest edit blocks" extra
bump_probe 2 "bump plus a whitespace-only manifest edit blocks" blank
# The exact shape the guard exists for: a correct bump riding with real
# code — the non-manifest gated file short-circuits the exception.
bump_probe 2 "bump plus an unrelated dirty code file blocks" codefile

# The override path's version-bump mirror: the manifest set is judged on the
# STAGED diff (--cached) for index-borne files, not the working diff —
# unstaged noise on an index-borne manifest must not defeat a genuine bump,
# and a staged non-version edit must still block.
bump_probe_override() {
  local expected="$1" label="$2" extra_edit="${3:-}"
  sed -i 's/"version": "[^"]*"/"version": "9.9.9-probe.5"/' "$WT/package.json"
  sed -i 's/"version": "[^"]*"/"version": "9.9.9-probe.5"/' "$WT/services/bot-client/package.json"
  if [ "$extra_edit" = "extra" ]; then
    printf '"probe": "x"\n' >> "$WT/services/bot-client/package.json"
  fi
  git -C "$WT" add -- package.json services/bot-client/package.json
  if [ "$extra_edit" = "codefile" ]; then
    printf 'probe\n' > "$WT/services/probe.ts"
    git -C "$WT" add services/probe.ts
  fi
  if [ "$extra_edit" = "noise" ]; then
    printf '"probe-noise": "y"\n' >> "$WT/services/bot-client/package.json"
  fi
  jq -n '{tool_name:"Bash",tool_input:{command:"TZUROT_ALLOW_DEVELOP_CODE_COMMIT=1 git commit -m \"x\""}}' \
    | CLAUDE_PROJECT_DIR="$WT" "$HOOK" >/dev/null 2>&1
  local actual=$?
  git -C "$WT" reset -q --hard HEAD
  rm -f "$WT/services/probe.ts"
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}
bump_probe_override 0 "override: staged version-only bump across manifests passes"
bump_probe_override 0 "override: staged bump passes with unstaged noise on the same manifest" noise
bump_probe_override 2 "override: staged bump plus a non-version manifest edit blocks" extra
bump_probe_override 2 "override: staged bump plus a staged code file blocks" codefile

if [ "$FAILURES" -gt 0 ]; then
  printf '\n%d probe(s) FAILED\n' "$FAILURES" >&2
  exit 1
fi
printf '\nAll probes passed\n'
