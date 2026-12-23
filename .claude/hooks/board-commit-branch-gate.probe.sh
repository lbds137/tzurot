#!/bin/bash
# Fixture check for board-commit-branch-gate.sh — run after ANY edit to the
# hook. Builds a scratch repo per case so branch + staged-set state is real,
# then asserts the exit-code table: a board-only commit on a feature branch
# blocks (exit 2); the same commit on develop, a mixed commit on a feature
# branch, a release-branch board commit, and the env-var bypass all pass.
#
# Colocated with the hook per the repo's probe convention: a bash exit-code
# harness over a bash hook, run manually on hook edits and by
# `pnpm ops guard:hook-probes`.
#
# Usage: .claude/hooks/board-commit-branch-gate.probe.sh   (from repo root)

set -uo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOOK="$SCRIPT_DIR/board-commit-branch-gate.sh"

FAILURES=0
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# make_repo <branch> — fresh repo checked out on <branch>, cwd left inside it.
make_repo() {
  local branch="$1" dir
  dir=$(mktemp -d "$WORK/repo.XXXXXX")
  git -C "$dir" init -q -b develop
  git -C "$dir" -c user.email=probe@x -c user.name=probe commit -q --allow-empty -m init
  if [ "$branch" != "develop" ]; then
    git -C "$dir" checkout -q -b "$branch"
  fi
  echo "$dir"
}

# run <expected-exit> <label> <repo-dir> [env-bypass]
run() {
  local expected="$1" label="$2" dir="$3" bypass="${4:-}"
  local actual
  (
    cd "$dir" || exit 99
    [ -n "$bypass" ] && export TZUROT_ALLOW_BOARD_ON_FEATURE=1
    jq -n '{tool_name:"Bash",tool_input:{command:"git commit -m msg"}}' \
      | "$HOOK" >/dev/null 2>&1
  )
  actual=$?
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# run_msg <expected-exit> <label> <command> <needle>
# Asserts the exit code AND that the block message contains <needle>. The
# existing run() throws stderr away, so the message text itself had no
# coverage: a remedy line could be deleted and every probe stay green.
run_msg() {
  local expected="$1" label="$2" cmd="$3" needle="$4"
  shift 4
  local dir out actual
  dir=$(make_repo feat/x)
  mkdir -p "$dir/tracker/tasks"
  echo t > "$dir/tracker/tasks/task-1 - probe.md"
  git -C "$dir" add tracker/
  out=$(
    cd "$dir" || exit 99
    jq -n --arg c "$cmd" '{tool_name:"Bash",tool_input:{command:$c}}' \
      | "$HOOK" 2>&1
  )
  actual=$?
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

# assert_cmd <expected-exit> <command> <label> — the canonical BLOCKING fixture
# (feature branch, board-only staged set) with a custom command string. Every
# bypass-detection case shares that fixture on purpose: an existing case already
# proves it exits 2, so each gate downstream of the bypass check is held
# constant and the command text is the only variable.
assert_cmd() {
  local expected="$1" cmd="$2" label="$3" dir actual
  dir=$(make_repo feat/x)
  mkdir -p "$dir/tracker/tasks"
  echo t > "$dir/tracker/tasks/task-1 - probe.md"
  git -C "$dir" add tracker/
  (
    cd "$dir" || exit 99
    jq -n --arg c "$cmd" '{tool_name:"Bash",tool_input:{command:$c}}' \
      | "$HOOK" >/dev/null 2>&1
  )
  actual=$?
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# assert_add_cmd <expected-exit> <command> <label> — a feature-branch fixture
# with the board file, src/a.ts and a space-bearing src path all PRESENT but
# NOTHING staged, so the add pathspec is the only source of the assessed file
# set. assert_cmd is the wrong fixture for these: it stages tracker/ first, and
# that staged set alone already blocks — every case below would pass whatever
# the pathspec parsing did. Same nothing-staged shape as "a global flag on git
# add no longer hides its pathspec". The files are created so the fixture is a
# real specimen, not because the hook reads them: with nothing staged and no
# `.`/`-A` in the add, the assessed set is built from the command TEXT alone,
# and these cases would decide identically on an empty tree.
assert_add_cmd() {
  local expected="$1" cmd="$2" label="$3" dir actual
  dir=$(make_repo feat/x)
  mkdir -p "$dir/tracker/tasks" "$dir/src"
  echo t > "$dir/tracker/tasks/task-1 - probe.md"
  echo x > "$dir/src/a.ts"
  echo x > "$dir/src/my file.ts"
  (
    cd "$dir" || exit 99
    jq -n --arg c "$cmd" '{tool_name:"Bash",tool_input:{command:$c}}' \
      | "$HOOK" >/dev/null 2>&1
  )
  actual=$?
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# --- blocking shape: board-only staged set on a feature branch -------------
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
run 2 "tracker-only commit on feat/x blocks" "$DIR"

run_msg 2 "block message names the branch-switch remedy" \
  'git commit -m msg' 'issue the branch switch as its OWN Bash call'

# CURRENT.md counts as board too
DIR=$(make_repo feat/x)
echo c > "$DIR/CURRENT.md"
git -C "$DIR" add CURRENT.md
run 2 "CURRENT.md-only commit on feat/x blocks" "$DIR"

# --- passing shapes --------------------------------------------------------
# same staged set on develop
DIR=$(make_repo develop)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
run 0 "tracker-only commit on develop passes" "$DIR"

# mixed set (code + board) on a feature branch is ordinary feature work
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
echo x > "$DIR/src/a.ts"
git -C "$DIR" add tracker/ src/
run 0 "mixed code+tracker commit on feat/x passes" "$DIR"

# release-shaped branch: release-notes/doc edits belong there
DIR=$(make_repo chore/release-v9.9.9)
mkdir -p "$DIR/docs"
echo n > "$DIR/docs/notes.md"
git -C "$DIR" add docs/
run 0 "docs commit on chore/release-* passes" "$DIR"

# empty staged set (nothing to assess)
DIR=$(make_repo feat/x)
run 0 "empty staged set passes" "$DIR"

# env-var bypass
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
run 0 "bypass env var passes" "$DIR" bypass

# --- bypass detection ------------------------------------------------------
# All of these share one fixture via assert_cmd (the canonical blocking shape),
# so the command text is the only variable and each case is decided by the
# bypass check rather than by some gate downstream of it.

# THE DOCUMENTED FORM: an env-assignment prefix on the very command the hook
# inspects. A PreToolUse hook runs before that command, so the prefix never
# reaches the hook's own environment and has to be read out of the command text.
assert_cmd 0 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m msg' \
  'documented env-prefix bypass on the command line passes'

# Prefix position is still honoured after a separator and behind another
# assignment — both are real shell assignment syntax.
assert_cmd 0 'cd . && FOO=1 TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m msg' \
  'bypass after a separator and another assignment passes'

# MESSAGE PLACEMENTS. The token mid-message sits PRECEDED BY A SPACE on purpose:
# an anchor that accepted any whitespace boundary would match that spelling in
# the raw command, so only quote-stripping can reject it — flush against the
# opening quote the anchor alone would decide it and the raw-vs-FLAGS_VIEW
# choice would go untested. The unquoted single-token form is the one message
# shape strip_quoted cannot help with, since there is no quoted span to collapse.
assert_cmd 2 'git commit -m "wip: TZUROT_ALLOW_BOARD_ON_FEATURE=1 handling on the gate"' \
  'bypass token inside a commit message does not open a hole'
assert_cmd 2 'git commit -m TZUROT_ALLOW_BOARD_ON_FEATURE=1' \
  'unquoted single-token message is not a bypass'

# A bare mention with no `=` is not an assignment: one character away from the
# passing case above.
assert_cmd 2 'TZUROT_ALLOW_BOARD_ON_FEATURE git commit -m msg' \
  'bare token mention with no = is not a bypass'

# DISCONNECTED PLACEMENTS. The token IS at a segment start in each, so a
# prefix-position-only anchor accepts it — but in shell semantics it governs
# nothing: the commit already ran, and a trailing `VAR=val` with no command
# after it is inert. Appending one to a board-only commit is an ordinary idiom,
# squarely inside the hook's stated threat model. The last of these also covers
# grep anchoring `^` per LINE, which makes a lone token opening line 2 look like
# a segment start too.
for disconnected in \
  'git add tracker/ && git commit -m msg; TZUROT_ALLOW_BOARD_ON_FEATURE=1' \
  'git commit -m msg && TZUROT_ALLOW_BOARD_ON_FEATURE=1' \
  'TZUROT_ALLOW_BOARD_ON_FEATURE=1 echo unrelated && git commit -m msg' \
  "$(printf 'git commit -m msg\nTZUROT_ALLOW_BOARD_ON_FEATURE=1')"; do
  assert_cmd 2 "$disconnected" "disconnected bypass token does not authorize: ${disconnected%%$'\n'*}"
done

# OVER-AUTHORIZATION. A match anywhere would exit the hook for the WHOLE tool
# call, so one prefixed commit would waive the check for a bypass-free commit
# beside it — the only shape that would fail toward GRANTING rather than
# blocking. Both orderings, since the bypassed commit may come first or second.
assert_cmd 2 'git commit -m unrelated && TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m doc' \
  'a bypass on one commit does not waive a bypass-free commit after it'
assert_cmd 2 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m doc && git commit -m unrelated' \
  'a bypass on one commit does not waive a bypass-free commit before it'

# ...but a compound where EVERY commit carries the prefix is a legitimate bypass.
assert_cmd 0 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m a && TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m b' \
  'a compound where every commit carries the prefix passes'

# Three commits with the un-bypassed one in the MIDDLE. The count comparison
# should generalize past N=2 by construction, but this logic has now carried two
# separate bypass bugs, so the generalization gets pinned rather than inferred.
assert_cmd 2 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m a && git commit -m b && TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m c' \
  'a bypass-free commit in the middle of a three-commit chain still blocks'
assert_cmd 0 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m a && TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m b && TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m c' \
  'three commits all carrying the prefix pass'

# The same all-carry-the-prefix compound joined by each of the OTHER separators.
# `;`, `&` and `|` all open a new command, so the count comparison should treat
# them exactly as it treats `&&` — and this is the arm where that actually gets
# decided: the bypass pattern's left context is what has to recognise the
# separator before the second commit can be counted as bypassed. Narrowing that
# left context by one separator reddens only the spelling it dropped and leaves
# the `&&` cases above green, which is how each of these three earns its place.
#
# NOT parameterized, deliberately: the BLOCKING arms above (a bypass-free commit
# before, after, or in the middle of the chain). Those reach `block` through the
# count comparison alone, which never inspects the separator — every mutation
# that reddens their `;`/`&`/`|` spellings reddens the `&&` spellings above in
# the same run, so they would report coverage they do not add. Same reasoning as
# the not-probed note further down: a case that cannot fail on its own measures
# nothing. The three-commit chain is likewise left at `&&` only — it pins the
# N>2 generalization once, and the separator handling is already decided by the
# two-commit form below.
for sep in ';' '&' '|'; do
  assert_cmd 0 "TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m a ${sep} TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m b" \
    "a compound joined by ${sep} where every commit carries the prefix passes"
done

# SEPARATOR-TERMINATED ASSIGNMENTS. `;`, `&` and `|` end a word with or without
# surrounding space, so each of these is an unexported assignment followed by a
# SEPARATE commit that never sees the variable. A value class excluding only
# whitespace would swallow the separator and read the whole thing as one
# prefixed invocation — a false GRANT, which is the direction this check must
# never fail in.
for sep in ';' '&' '|'; do
  assert_cmd 2 "TZUROT_ALLOW_BOARD_ON_FEATURE=1${sep} git commit -m msg" \
    "an assignment terminated by ${sep} does not carry into the commit"
done

# THE MISTAKEN COMPOUND-OPERATOR ATTEMPT: joining the assignment to the commit
# with `&&` instead of using it as a bare prefix. Shell-wise it is the same inert
# shape as the separator-terminated cases above — an unexported assignment, then
# a SEPARATE command that never sees the variable — so refusing it is correct,
# and the hook names it in KNOWN GAPS. It is a plausible spelling for someone
# reaching for the documented bypass, which is why the refusal is pinned here
# rather than left to the reader of that block.
#
# Two neighbouring spellings are NOT probed. `export VAR=1 && git commit` really
# would export the variable, so its refusal is a genuine gap the hook already
# documents — pinning it would freeze a behaviour we may want to change. And
# `VAR=1&&git commit` (no spaces) cannot be reddened: the value class stops at
# the `&` and the whitespace the pattern then requires is absent, so it fails to
# match under every mutation that changes only the separator handling.
assert_cmd 2 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 && git commit -m msg' \
  'an assignment joined to the commit by && is not a bypass'

# QUOTE-STRIPPING FAILURE must not disarm the gate. strip_quoted returns None on
# an unterminated quote, and printing that emitted the literal "None" as
# FLAGS_VIEW — matching no commit, so the pre-filter exited and the whole hook
# went inert. Both shapes below land on that path: a bare unterminated quote,
# and ANSI-C quoting whose escaped \' the scanner reads as a terminator.
assert_cmd 2 'git commit -m "oops' \
  'an unterminated quote does not disarm the gate'
assert_cmd 2 "git commit -m \$'foo\\'s a word'" \
  'ANSI-C quoting with an escaped quote does not disarm the gate'

# ...and when the scan fails, the bypass must fail CLOSED. The fallback hands
# the RAW command to detection, which is right for detection but would let a
# commit MESSAGE spoof the bypass token — the one guarantee the whole
# FLAGS_VIEW design rests on. Detection arms on raw text; the bypass does not
# run at all. Both halves fail toward the harmless outcome for what they govern.
# NOT probed, deliberately: spoofing the bypass from inside a message during a
# scan failure. It has no failing fixture. The spoof needs the token in prefix
# position in the RAW text, which requires a separator inside the message, and
# the message itself must then contain a `git ... commit` for the pattern to
# reach — giving two commit invocations against one bypassed, so the
# all-commits-carry-it count blocks it before the scan-status guard is consulted.
# The guard in the hook is belt-and-braces for the day that count rule changes;
# a probe asserting it here would pass with the guard removed and measure nothing.

# An EMPTY value is not a bypass, matching the process-env path, which requires
# a non-empty value. The two paths are documented as equivalent; without the
# non-empty requirement in the pattern they would disagree on this one spelling.
assert_cmd 2 'TZUROT_ALLOW_BOARD_ON_FEATURE= git commit -m msg' \
  'an empty assignment value is not a bypass'

# -a auto-stage: board-only MODIFIED tracked file, nothing staged, -a as the
# LAST token (the trailing-token shape) must still block
DIR=$(make_repo develop)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
git -C "$DIR" -c user.email=probe@x -c user.name=probe commit -q -m board
git -C "$DIR" checkout -q -b feat/x
echo t2 > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git commit -m msg -a"}}'     | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  trailing -a with board-only modified set blocks\n'
else
  printf 'FAIL  (exit %d, expected 2)  trailing -a with board-only modified set blocks\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# -a with a MIXED modified set passes
DIR=$(make_repo develop)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
echo x > "$DIR/src/a.ts"
git -C "$DIR" add tracker/ src/
git -C "$DIR" -c user.email=probe@x -c user.name=probe commit -q -m base
git -C "$DIR" checkout -q -b feat/x
echo t2 > "$DIR/tracker/tasks/task-1 - probe.md"
echo x2 > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git commit -am msg"}}'     | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  -am with mixed modified set passes\n'
else
  printf 'FAIL  (exit %d, expected 0)  -am with mixed modified set passes\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# COMPOUND SHAPE: `git add <board> && git commit` in ONE command, nothing
# staged yet — the PreToolUse hook must see the add's pathspec, not the empty
# staged set. This is the most common real invocation.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add tracker/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  compound add+commit of board files blocks\n'
else
  printf 'FAIL  (exit %d, expected 2)  compound add+commit of board files blocks\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# compound add+commit of MIXED paths passes
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
echo x > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add tracker/ src/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  compound add+commit of mixed paths passes\n'
else
  printf 'FAIL  (exit %d, expected 0)  compound add+commit of mixed paths passes\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# --allow-empty must NOT trigger the --all auto-stage branch: board-only
# STAGED set + a dirty non-board file that auto-stage would wrongly admit
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo x > "$DIR/src/a.ts"
git -C "$DIR" add src/
git -C "$DIR" -c user.email=probe@x -c user.name=probe commit -q -m code
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
echo x2 > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git commit --allow-empty -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  --allow-empty does not smuggle dirty files past the board check\n'
else
  printf 'FAIL  (exit %d, expected 2)  --allow-empty does not smuggle dirty files past the board check\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# an unrelated command that merely CONTAINS "git commit" (quoted) never
# blocks, even with board files staged on a feature branch
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"grep -r \"git commit\" docs/"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  quoted \"git commit\" inside another command passes\n'
else
  printf 'FAIL  (exit %d, expected 0)  quoted \"git commit\" inside another command passes\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# MULTI-LINE HEREDOC MESSAGE (the repo's canonical commit shape): body prose
# containing "git add", "-a", "--all" must NOT feed the detectors. Code-only
# staged set on a feature branch + heredoc body mentioning git add -> passes.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/src"
echo x > "$DIR/src/a.ts"
git -C "$DIR" add src/
(
  cd "$DIR" || exit 99
  CMD='git commit -m "$(cat <<'"'"'EOF'"'"'
docs: explain how git add tracker/ works with -a and --all flags
EOF
)"'
  jq -n --arg c "$CMD" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  heredoc body mentioning git add/-a/--all does not spoof detection\n'
else
  printf 'FAIL  (exit %d, expected 0)  heredoc body mentioning git add/-a/--all does not spoof detection\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# TWO git add invocations in one compound — BOTH pathspecs must count.
# Non-board first, board second: a mixed commit, must PASS (the greedy
# single-pass extraction saw only the board tail and blocked it).
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
echo x > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add src/a.ts && git add tracker/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  two-add compound, non-board first, passes as mixed\n'
else
  printf 'FAIL  (exit %d, expected 0)  two-add compound, non-board first, passes as mixed\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# board first, non-board second: also mixed, also passes
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
echo x > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add tracker/ && git add src/a.ts && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  two-add compound, board first, passes as mixed\n'
else
  printf 'FAIL  (exit %d, expected 0)  two-add compound, board first, passes as mixed\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# two-add compound, BOTH board — still blocks
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks" "$DIR/backlog"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
echo b > "$DIR/backlog/now.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add tracker/ && git add backlog/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  two-add compound, both board, blocks\n'
else
  printf 'FAIL  (exit %d, expected 2)  two-add compound, both board, blocks\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# planning/ is a board folder too
DIR=$(make_repo feat/x)
mkdir -p "$DIR/planning"
echo p > "$DIR/planning/now.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add planning/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  planning-only add blocks\n'
else
  printf 'FAIL  (exit %d, expected 2)  planning-only add blocks\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# BARE directory pathspec (no trailing slash) — git treats `add tracker`
# identically to `add tracker/`, so it must still block
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add tracker && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  bare-directory add pathspec (no slash) blocks\n'
else
  printf 'FAIL  (exit %d, expected 2)  bare-directory add pathspec (no slash) blocks\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# a PATHSPEC containing "commit-graph" must not disable the hook
DIR=$(make_repo feat/x)
mkdir -p "$DIR/docs" "$DIR/tracker/tasks"
echo n > "$DIR/docs/commit-graph-notes.md"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add docs/commit-graph-notes.md tracker/ && git commit -m notes"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  commit-graph in a pathspec does not disable the gate\n'
else
  printf 'FAIL  (exit %d, expected 2)  commit-graph in a pathspec does not disable the gate\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# real plumbing subcommand still passes
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git commit-tree HEAD^{tree} -m x"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  git commit-tree plumbing passes\n'
else
  printf 'FAIL  (exit %d, expected 0)  git commit-tree plumbing passes\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# CONTRACTION-PAIRING class (the shared-scanner fix): an apostrophe in an
# earlier double-quoted arg + one in the commit message must NOT erase the
# `git commit` between them. Board-only staged on a feature branch -> blocks.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
(
  cd "$DIR" || exit 99
  CMD='echo "it'"'"'s" && git commit -m "won'"'"'t"'
  jq -n --arg c "$CMD" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  cross-quote contraction pairing does not erase the commit\n'
else
  printf 'FAIL  (exit %d, expected 2)  cross-quote contraction pairing does not erase the commit\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# ./-prefixed board pathspec still counts as board
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git add ./tracker/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  ./-prefixed board pathspec blocks\n'
else
  printf 'FAIL  (exit %d, expected 2)  ./-prefixed board pathspec blocks\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# --- the shared-pattern behaviour changes ----------------------------------
# Detection is the shared GIT_COMMIT_RE constant (lib/git_commit.py), carried
# by both hooks and pinned by the case table in
# gitCommitPattern.test.ts. Adopting it is not behaviour-neutral: each
# case below is a shape this gate did NOT see before, and every one of them
# arms the gate rather than disarming it. They share the canonical blocking
# fixture so the command text is the only variable.

# A value-taking global flag between `git` and the subcommand. The pattern's
# `(?:\s+-+[^-\s]\S*(?:\s+[^-\s]\S*)?)*` consumes the flag's VALUE; a flag class
# that only matched dash-leading words stopped at `user.name=x` and never
# reached `commit`.
assert_cmd 2 'git -c user.name=x commit -m msg' \
  'a value-taking global flag no longer defeats detection'

# Case. Shells accept `GIT COMMIT`, and the pattern's leading `(?i)` sees it.
# The raw short-circuit above the python block has to be case-insensitive too,
# which is what this case actually decides — a case-sensitive `case` statement
# exits before the pattern is ever consulted.
assert_cmd 2 'GIT COMMIT -m msg' \
  'uppercase GIT COMMIT still blocks'

# Right boundary. `(?![-\w])` consumes nothing, so a separator flush against
# `commit` is a match; requiring whitespace-or-end after it missed this.
assert_cmd 2 'git commit;git status' \
  'a commit flush against a chaining semicolon is detected'

# Left boundary. `\b` treats a preceding `-` as a boundary, where an explicit
# `[^[:alnum:]_-]` class excluded it. Over-arming: the branch and allowlist
# checks simply get to run on a command that may not be git at all.
assert_cmd 2 'my-git commit -m msg' \
  'a dash-prefixed wrapper name arms detection'

# Python's `\s` is Unicode-aware, so a non-breaking space between `git` and
# `commit` is a real match. Written as an ESCAPE: a raw U+00A0 is
# indistinguishable from a plain space on screen, and retyped as one this case
# would silently become a duplicate of the plain `git commit` case.
assert_cmd 2 "$(printf 'git\u00a0commit -m msg')" \
  'a non-breaking space between git and commit is detected'

# The mirror: a backslash-ESCAPED blank is not whitespace to bash \u2014 `git\ commit`
# is one word that runs no commit \u2014 and the resolvable view keeps it as a
# non-whitespace placeholder, so COMMIT_RE's `\s+` does not bridge it. The
# plain scanner emitted a real space here and over-armed; this pins the
# bash-faithful verdict so a future "fix" cannot quietly put the space back.
assert_cmd 0 'git\ commit -m msg' \
  'an escaped blank between git and commit is one word, not a commit'

# The same flag-value consumption on the `git add` half. Nothing is staged here,
# so the add pathspec is the ONLY source of the assessed file set — an add
# invocation missed because of its global flag left the set empty and passed.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git -C . add tracker/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  a global flag on git add no longer hides its pathspec\n'
else
  printf 'FAIL  (exit %d, expected 2)  a global flag on git add no longer hides its pathspec\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# ADD_RE case-insensitivity, independent of COMMIT_RE. Same fixture shape as
# the global-flag case above: nothing staged, so the `git add` pathspec is the
# ONLY source of the assessed file set — a missed uppercase `ADD` leaves the
# set empty and passes; a detected one contributes the board pathspec and
# blocks. The commit half is a plain lowercase `git commit`, always detected,
# so ADD_RE's case handling is the only variable this case can fail on.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"GIT ADD tracker/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  uppercase GIT ADD is detected independently of COMMIT_RE\n'
else
  printf 'FAIL  (exit %d, expected 2)  uppercase GIT ADD is detected independently of COMMIT_RE\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# ADD_RE Unicode-whitespace handling, independent of COMMIT_RE. Same fixture
# shape again. Written as an ESCAPE, matching the commit-side NBSP case above:
# a raw U+00A0 is indistinguishable from a plain space on screen, and retyped
# as one this case would silently become a duplicate of the plain `git add`
# case.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n --arg c "$(printf 'git\u00a0add tracker/ && git commit -m msg')" \
    '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  a non-breaking space between git and add is detected\n'
else
  printf 'FAIL  (exit %d, expected 2)  a non-breaking space between git and add is detected\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# AUTO-STAGE SCOPING. `-a` belongs to the invocation it is written on. Scanned
# over the whole command, the `-a` on `git branch` read as an auto-staging
# commit, pulled in the dirty non-board file, and the mixed set turned a
# board-only commit into a silent PASS. Board file staged, unrelated non-board
# file dirty, `-a` on a NON-commit git invocation -> must still block.
DIR=$(make_repo develop)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo x > "$DIR/src/a.ts"
git -C "$DIR" add src/
git -C "$DIR" -c user.email=probe@x -c user.name=probe commit -q -m code
git -C "$DIR" checkout -q -b feat/x
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
echo x2 > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git branch -a && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  -a on a non-commit git invocation does not auto-stage\n'
else
  printf 'FAIL  (exit %d, expected 2)  -a on a non-commit git invocation does not auto-stage\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# ...and the same fixture with `-a` on the COMMIT still auto-stages, so the case
# above pins the scoping rather than the auto-stage branch simply being dead.
DIR=$(make_repo develop)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo x > "$DIR/src/a.ts"
git -C "$DIR" add src/
git -C "$DIR" -c user.email=probe@x -c user.name=probe commit -q -m code
git -C "$DIR" checkout -q -b feat/x
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
echo x2 > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git branch && git commit -a -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  -a on the commit itself still auto-stages the dirty set\n'
else
  printf 'FAIL  (exit %d, expected 0)  -a on the commit itself still auto-stages the dirty set\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# non-commit git command never blocks
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git status"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit 0)  non-commit command passes\n'
else
  printf 'FAIL  (exit %d, expected 0)  non-commit command passes\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# --- NEWLINE-JOINED shapes --------------------------------------------------
# These pin real bash semantics: a bare `\n` between two commands is a
# command separator, so the FIRST command's effect does not carry into the
# second — the same way `;` doesn't. The grep→python port's separator class
# had no `\n`, so all three misread a two-command compound as one continuous
# invocation.

# REGRESSION GUARD: an env-assignment on its own line does NOT reach a
# `git commit` on the next — bash never exports it there, so this must still
# block like any bypass-free commit. Runtime-confirmed to false-GRANT
# (exit 0) before the fix: BYPASS_RE's junction after the token's value was
# `\s+`, which matches `\n`, reading the pair as one prefixed invocation.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
(
  cd "$DIR" || exit 99
  CMD='TZUROT_ALLOW_BOARD_ON_FEATURE=1
git commit -m msg'
  jq -n --arg c "$CMD" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  newline-joined assignment + commit still blocks (regression guard)\n'
else
  printf 'FAIL  (exit %d, expected 2)  newline-joined assignment + commit still blocks (regression guard)\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# NOT A GAP (the documentation used to claim otherwise): a backslash-continued
# prefix — assignment ending `\`, `git commit` on the next physical line — IS
# recognised and the bypass IS granted. `strip_quoted` collapses the
# continuation before BYPASS_RE ever runs, so the scanned view is one
# unbroken logical line, which is exactly what bash itself does with a
# backslash-newline continuation. Contrast with the bare-newline case above,
# which correctly blocks because a bare `\n` really is a command separator.
assert_cmd 0 "$(printf 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 \\\ngit commit -m msg')" \
  'backslash-continued bypass prefix is honoured, not a gap'

# REGRESSION GUARD: a `git add` on one line and `git commit` on the next is
# two separate commands sharing nothing but that the add really did stage the
# board file — the compound must still block. Runtime-confirmed to
# false-NEGATIVE (exit 0) before the fix: `segment_after`'s stop class had no
# `\n`, so the add's pathspec span ran forward into the next line's
# `git commit -m msg` tokens, `add_args` absorbed them as bogus non-board
# paths, and NON_BOARD went non-empty.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  CMD='git add tracker/
git commit -m msg'
  jq -n --arg c "$CMD" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  newline-joined add + commit of a board file still blocks (regression guard)\n'
else
  printf 'FAIL  (exit %d, expected 2)  newline-joined add + commit of a board file still blocks (regression guard)\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# PRE-EXISTING-BUG GUARD: `-a` belongs to `git branch` on the SECOND line, not
# to the commit on the first — the commit does not auto-stage, so only the
# staged board file is in the assessed set and this must block. This shape
# predates the grep→python port: the old bash `case` scanned the whole
# command for `-a`/`-am`/`--all` with no line boundary at all, so it
# misattributed the flag before the port ever touched auto-stage detection.
# Runtime-confirmed to false-NEGATIVE (exit 0) both before AND after the
# port, for the same underlying reason `segment_after` now fixes: forward
# scanning from the commit match crossed the newline into `branch -a`.
DIR=$(make_repo develop)
mkdir -p "$DIR/tracker/tasks" "$DIR/src"
echo x > "$DIR/src/a.ts"
git -C "$DIR" add src/
git -C "$DIR" -c user.email=probe@x -c user.name=probe commit -q -m code
git -C "$DIR" checkout -q -b feat/x
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
echo x2 > "$DIR/src/a.ts"
(
  cd "$DIR" || exit 99
  CMD='git commit -m msg
git branch -a'
  jq -n --arg c "$CMD" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  newline-joined commit + git branch -a still blocks (pre-existing-bug guard)\n'
else
  printf 'FAIL  (exit %d, expected 2)  newline-joined commit + git branch -a still blocks (pre-existing-bug guard)\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# KNOWN GAP (deliberate, fail-safe direction): a real, legitimately-prefixed
# commit sitting BESIDE an UNRELATED newline-split `git`⏎`commit` pair (no
# valid executing command behind it — bash treats the bare `\n` as a command
# separator) inflates the outer commit COUNT by one more than it inflates the
# bypass count, so COMMIT_COUNT=2 vs BYPASSED_COUNT=1 and the gate spuriously
# BLOCKS a bypass that was actually carried. This pins that KNOWN GAP as the
# behavior we currently accept, NOT as the behavior we want — see BYPASS_RE's
# own comment in board-commit-branch-gate.sh for why it is not being fixed
# (fixing it would mean relaxing the count comparison, which would also let a
# genuinely unbypassed commit ride through on a phantom's coattails).
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
(
  cd "$DIR" || exit 99
  CMD='TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m msg1
git
commit -m msg2'
  jq -n --arg c "$CMD" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  real prefixed commit beside an unrelated phantom newline-split commit spuriously blocks (KNOWN GAP, not a desired behavior)\n'
else
  printf 'FAIL  (exit %d, expected 2)  real prefixed commit beside an unrelated phantom newline-split commit spuriously blocks (KNOWN GAP, not a desired behavior)\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# A `bash -c "…"` wrapper around the whole board-only compound is not
# narrowed like a substitution would be — its string argument is a command
# bash actually runs, so the scan unwraps it and assesses the inner compound
# as a command in its own right. The board-only compound blocks exactly as
# it does unwrapped (exit 2), matching the gate's own named threat model
# (`git add tracker/ && git commit`) run through a wrapper that changes
# nothing about intent.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
git -C "$DIR" add tracker/
(
  cd "$DIR" || exit 99
  CMD='bash -c "git add tracker/ && git commit -m msg"'
  jq -n --arg c "$CMD" '{tool_name:"Bash",tool_input:{command:$c}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  bash -c wrapper around a board-only compound blocks like the unwrapped compound\n'
else
  printf 'FAIL  (exit %d, expected 2)  bash -c wrapper around a board-only compound blocks like the unwrapped compound\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# --- WRAPPER UNWRAPPING (bash -c / sh -c / eval) ---
# These pin the recursive unwrap in board-commit-branch-gate.sh's scan() and
# shell_quotes.wrapped_command_strings — each command reaches command
# position through zero or more nested wrappers before being assessed.

assert_cmd 2 'sh -c "git add tracker/ && git commit -m msg"' \
  'sh -c wrapper around a board-only compound blocks'

assert_cmd 2 'eval "git add tracker/ && git commit -m msg"' \
  'eval wrapper around a board-only compound blocks'

assert_cmd 2 'bash -lc "git add tracker/ && git commit -m msg"' \
  'a short-option cluster ending in -c is still a wrapper'

# Unwrapping must not OVER-block: a mixed inner compound (board + code) is
# ordinary feature work. Nothing is staged so the add pathspecs are the only
# source of the assessed set.
assert_add_cmd 0 'bash -c "git add tracker/ src/a.ts && git commit -m msg"' \
  'a wrapper around a MIXED inner compound still passes'

# The discriminating negative: echo does not EXECUTE its argument, so the
# wrapper-shaped text inside it stays inert prose. tracker/ IS staged
# (assert_cmd) on purpose — a wrongly-armed scan WOULD block here, so this
# case actually pins something; an inert case with nothing staged would be
# trivially exit 0 regardless.
assert_cmd 0 'echo "bash -c '"'"'git add tracker/ && git commit -m x'"'"'"' \
  'a wrapper quoted inside echo is not at command position and stays inert'

assert_cmd 0 'bash -c "TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m msg"' \
  'a bypass prefix on the inner commit is recognised through the wrapper'

# ACCEPTED, deliberately-pinned refusal in the fail-safe direction, not a bug:
# the prefix and the commit land on opposite sides of the wrapper boundary, so
# the counts land on opposite sides too and the comparison blocks. Do not
# relax the count comparison to make this pass as 0.
assert_cmd 2 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 bash -c "git commit -m msg"' \
  'a bypass prefix on the wrapper is refused, not honoured'

# The generic, actually-dangerous shape beside the bypass-token spelling
# above: ANY leading env-assignment, not just the bypass token, would
# otherwise hide the wrapper behind it and defeat the whole unwrap.
assert_cmd 2 'FOO=1 bash -c "git add tracker/ && git commit -m msg"' \
  'an unrelated env-assignment prefix does not hide the wrapper'

# The counts must SUM across the wrapper boundary rather than be decided at
# one level: an outer bypassed commit beside an inner unbypassed one must
# still block on the inner commit's account.
assert_cmd 2 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m outer && bash -c "git commit -m inner"' \
  'an outer-only bypass does not waive the wrapped commit beside it'

assert_cmd 0 'TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m outer && bash -c "TZUROT_ALLOW_BOARD_ON_FEATURE=1 git commit -m inner"' \
  'an outer and an inner commit each carrying the prefix pass together'

assert_cmd 2 'bash -c "sh -c '"'"'git add tracker/ && git commit -m msg'"'"'"' \
  'a wrapper nested inside a wrapper is still unwrapped'

# The MAX_WRAPPER_DEPTH boundary at the HOOK's own scan() recursion. The lib
# side is pinned separately (shellQuotes.test.ts, "stops recursing at the depth
# cap" over executed_segments), but scan() is a second, independent recursion
# with its own `depth < MAX_WRAPPER_DEPTH` check, so the boundary needs its own
# exit-code pin here. Depth 0 is the command itself, so the innermost compound
# below sits at depth 3 and is still assessed: the check runs at depth 2 and
# admits the recursion into depth 3.
assert_cmd 2 'bash -c "sh -c '"'"'bash -c \"git add tracker/ && git commit -m msg\"'"'"'"' \
  'three nested wrappers still unwrap to the board-only compound'

# One level deeper the compound lands at depth 4, where the check refuses to
# recurse, so it stays the placeholder text the quote strip produced for it —
# the gate counts no commit and passes. This pins the under-arm the hook
# header's WRAPPER UNWRAPPING paragraph documents; it is NOT a desired
# behaviour, only a nesting depth no habitual command shape reaches. tracker/
# IS staged (assert_cmd), so the pass is the depth cap and not an empty
# assessed file set — with the cap lifted this same fixture blocks. If
# MAX_WRAPPER_DEPTH is ever raised, this is the case to move: its expectation
# becomes 2 and a case one level deeper takes over the placeholder half.
assert_cmd 0 'bash -c "sh -c '"'"'bash -c \"sh -c \\\"git add tracker/ && git commit -m msg\\\"\"'"'"'"' \
  'a fourth wrapper level is left as a placeholder and passes'

# The quoted-pathspec resolution must survive unwrapping, which is why each
# recursion level builds its own indexed strip_quoted_indexed view rather than
# reusing a pre-stripped executed_segments segment.
assert_add_cmd 2 'bash -c '"'"'git add "tracker/tasks/task-1 - probe.md" && git commit -m msg'"'" \
  'a quoted space-bearing board pathspec inside a wrapper resolves and blocks'

# --- Backtracking-reliance pins ---------------------------------------------
# COMMIT_RE and ADD_RE's shared flag-consuming group has an optional trailing
# value slot: `(?:\s+-+[^-\s]\S*(?:\s+[^-\s]\S*)?)*`. For `git --no-pager
# commit`, that slot greedily tries to consume `commit` itself as
# `--no-pager`'s value, and the match only succeeds because Python backtracks
# and retries with the slot empty. These two cases pin that RELIANCE on
# backtracking (not just today's match result), so a future rewrite to an
# atomic/possessive group, or a port to a non-backtracking engine, cannot
# silently regress it.

# The hook-level complement to gitCommitPattern.test.ts's own
# `[true, 'git --no-pager commit -m "x"']` case, which already pins the
# COMMIT_RE half at the pattern level. This case pins the same reliance at the
# hook's actual exit-code boundary.
assert_cmd 2 'git --no-pager commit' \
  'a flag with a value-shaped next token still matches via backtracking (git commit)'

# ADD_RE has no cross-hook sibling and no case-table rows anywhere
# (`grep -c 'no-pager' .claude/hooks/board-commit-branch-gate.probe.sh` was 0
# before this case), so this is its only coverage anywhere. Same
# nothing-staged fixture shape as "a global flag on git add no longer hides
# its pathspec" — the add's pathspec is the only source of the assessed file
# set.
DIR=$(make_repo feat/x)
mkdir -p "$DIR/tracker/tasks"
echo t > "$DIR/tracker/tasks/task-1 - probe.md"
(
  cd "$DIR" || exit 99
  jq -n '{tool_name:"Bash",tool_input:{command:"git --no-pager add tracker/ && git commit -m msg"}}' \
    | "$HOOK" >/dev/null 2>&1
)
actual=$?
if [ "$actual" -eq 2 ]; then
  printf 'PASS  (exit 2)  a flag with a value-shaped next token still matches via backtracking (git add)\n'
else
  printf 'FAIL  (exit %d, expected 2)  a flag with a value-shaped next token still matches via backtracking (git add)\n' "$actual"
  FAILURES=$((FAILURES + 1))
fi

# --- QUOTED/ESCAPED add pathspecs (resolvable-view regression) -------------
# At base (before strip_quoted_indexed/resolve_placeholders), a QUOTED
# pathspec scanned through the view as `git add S`, so `add_args` was `['S']`
# — one non-board token, read as non-board, PASSING a board-only add — and the
# ESCAPED spelling (`tracker/tasks/task-1\ -\ probe.md`) split on whitespace
# into `['tracker/tasks/task-1', '-', 'probe.md']`, whose last piece
# (`probe.md`) is also non-board and PASSED. Both measured against the
# pre-fix hook. Both reached exit 0 through different tokens; both are fixed
# by the resolvable view these cases pin against.

# P1 — double-quoted board pathspec must resolve back to the real path and
# block. Compare "compound add+commit of board files blocks" (the existing
# `git add tracker/` directory-form case, unquoted) — that stays green
# unmodified, so this is the quoted-pathspec form of the same shape, not a
# duplicate of it.
assert_add_cmd 2 'git add "tracker/tasks/task-1 - probe.md" && git commit -m msg' \
  'double-quoted board pathspec with a space resolves and blocks'

# P2 — single-quoted board pathspec, same resolution path.
assert_add_cmd 2 'git add '"'"'tracker/tasks/task-1 - probe.md'"'"' && git commit -m msg' \
  'single-quoted board pathspec with a space resolves and blocks'

# P3 — backslash-escaped spaces in an unquoted pathspec. The fixture file
# exists under that exact name (tracker/tasks/task-1 - probe.md).
assert_add_cmd 2 'git add tracker/tasks/task-1\ -\ probe.md && git commit -m msg' \
  'backslash-escaped board pathspec resolves and blocks'

# P4 — pins what P1 does not: an EARLIER quoted span (the echo argument)
# before the add, so the index mapping is exercised end to end. A resolver
# that always took the FIRST span in the view — rather than counting
# QUOTED_SPAN occurrences before each token's own offset — would resolve the
# add's pathspec to "hello world" instead of the real board path.
assert_add_cmd 2 'echo "hello world" && git add "tracker/tasks/task-1 - probe.md" && git commit -m "board note"' \
  'a quoted span before the add does not shift the pathspec resolution'

# P5 — pins the non-over-block direction: resolution must not turn a quoted
# NON-board path into a board path. src/my file.ts exists and is not staged,
# so only the add's own pathspec decides this.
assert_add_cmd 0 'git add "src/my file.ts" && git commit -m msg' \
  'a quoted non-board pathspec with a space still resolves as non-board'

# P6 — a quoted board path beside an unquoted code path in the SAME add is a
# MIXED commit and passes, same as the two-add compound cases above but
# within one invocation's argument span.
assert_add_cmd 0 'git add "tracker/tasks/task-1 - probe.md" src/a.ts && git commit -m msg' \
  'a quoted board pathspec beside an unquoted code pathspec passes as mixed'

# P6b — TWO adds, each carrying its own quoted space-bearing pathspec: the
# second add's value index must continue past the first add's span, not
# restart at it. Board then code, so the set is mixed and passes; resolving
# the second add to the FIRST span's value would still read board-only and
# block, which is the failure this row would show.
assert_add_cmd 0 'git add "tracker/tasks/task-1 - probe.md" && git add "src/my file.ts" && git commit -m msg' \
  'two adds with their own quoted pathspecs resolve independently'

# P7 — a LITERAL placeholder codepoint (U+E000) in the command, ahead of the
# add. strip_quoted_indexed refuses any input already carrying one: in the
# view it is indistinguishable from a real placeholder, and the index for a
# token is a COUNT of placeholders before it, so a stray one would shift the
# resolved value of every LATER pathspec — P4's shape, but silently wrong
# instead of correct. Refusing routes the gate to its raw-text fallback
# (measured: field 1 comes back SCAN_FAILED), and in the raw view the pathspec
# token still carries its quote characters, so it does not match the board
# allowlist, the commit is not board-ONLY, and the gate PASSES. Measured
# exit 0. That is the documented fail-open direction the unterminated-quote
# fallback already takes, and it is named in the hook's Detection-gaps header.
#
# Written as an ESCAPE for the same reason as the NBSP cases above — a raw
# private-use character is invisible on screen — but as the codepoint's UTF-8
# BYTES (\xee\x80\x80 = U+E000) rather than printf's `\u` form: the `\u`
# spelling is itself liable to be normalised into a raw character in transit
# through an editing tool, which is precisely the invisibility being avoided.
assert_add_cmd 0 "$(printf 'echo \xee\x80\x80 && git add "tracker/tasks/task-1 - probe.md" && git commit -m msg')" \
  'a literal placeholder codepoint falls back to the raw text and passes'

# --- (?i)-slice guard under -O / PYTHONOPTIMIZE (Item B) --------------------
# Pins the `if not COMMIT_RE.pattern.startswith("(?i)"): raise SystemExit(...)`
# guard's message under BOTH normal and `-O`/PYTHONOPTIMIZE python execution,
# so a future accidental use of `assert` for this guard (which `-O` compiles
# out entirely) is caught rather than silently degrading to the WHOLE gate
# going fail-open with no indication beyond a mass probe failure.
GUARD_WORK=$(mktemp -d "$WORK/guardcheck.XXXXXX")
cp "$HOOK" "$GUARD_WORK/board-commit-branch-gate.sh"
MUTANT="$GUARD_WORK/board-commit-branch-gate.sh"
# The commit pattern is the shared-lib constant now, so the mutation lands in a
# TEMP COPY of the lib — a real directory, not the old symlink: HOOK_LIB is
# derived from the hook copy's own location, so the mutant resolves this copy
# while every other case keeps the real lib.
cp -r "$SCRIPT_DIR/lib" "$GUARD_WORK/lib"
MUTANT_LIB="$GUARD_WORK/lib/git_commit.py"
# Mutate ONLY the GIT_COMMIT_RE = re.compile( line's `(?i)` to `(?im)`, on the
# temp copy — never the real file. `(` and `)` are literal in a BRE sed
# pattern; `?` is literal too, so no escaping is needed for it.
sed -i '/^GIT_COMMIT_RE = re.compile(/s/(?i)/(?im)/' "$MUTANT_LIB"
# Verify the mutation landed on EXACTLY the GIT_COMMIT_RE line, and that
# nothing else in the lib copy changed: the diff against the real lib must be
# exactly one changed line, and that line must be GIT_COMMIT_RE's.
MUTATION_DIFF=$(diff "$SCRIPT_DIR/lib/git_commit.py" "$MUTANT_LIB" || true)
MUTATION_CHANGED_LINES=$(printf '%s\n' "$MUTATION_DIFF" | grep -c '^[<>]' || true)
GIT_COMMIT_RE_CHANGED=$(printf '%s\n' "$MUTATION_DIFF" | grep -c '^> GIT_COMMIT_RE = re.compile(r"(?im)' || true)
if [ "$MUTATION_CHANGED_LINES" -ne 2 ] || [ "$GIT_COMMIT_RE_CHANGED" -ne 1 ]; then
  printf 'FAIL  (mutation did not apply as expected)  (?i)-guard mutation setup\n'
  FAILURES=$((FAILURES + 1))
else
  GUARD_DIR=$(make_repo feat/x)
  mkdir -p "$GUARD_DIR/tracker/tasks"
  echo t > "$GUARD_DIR/tracker/tasks/task-1 - probe.md"
  git -C "$GUARD_DIR" add tracker/

  GUARD_ERR_1=$(mktemp "$WORK/guarderr1.XXXXXX")
  (
    cd "$GUARD_DIR" || exit 99
    PYTHONOPTIMIZE=1 jq -n '{tool_name:"Bash",tool_input:{command:"git commit -m msg"}}' \
      | PYTHONOPTIMIZE=1 "$MUTANT" >/dev/null 2>"$GUARD_ERR_1"
  )
  actual=$?
  if [ "$actual" -eq 0 ] && grep -qF \
    'COMMIT_RE no longer opens with the literal 4-char (?i) the slice below assumes' \
    "$GUARD_ERR_1"; then
    printf 'PASS  (exit %d)  (?i)-guard message under PYTHONOPTIMIZE=1\n' "$actual"
  else
    printf 'FAIL  (exit %d, expected 0 with the guard message on stderr)  (?i)-guard message under PYTHONOPTIMIZE=1\n' "$actual"
    FAILURES=$((FAILURES + 1))
  fi

  GUARD_ERR_2=$(mktemp "$WORK/guarderr2.XXXXXX")
  (
    cd "$GUARD_DIR" || exit 99
    jq -n '{tool_name:"Bash",tool_input:{command:"git commit -m msg"}}' \
      | "$MUTANT" >/dev/null 2>"$GUARD_ERR_2"
  )
  actual=$?
  if [ "$actual" -eq 0 ] && grep -qF \
    'COMMIT_RE no longer opens with the literal 4-char (?i) the slice below assumes' \
    "$GUARD_ERR_2"; then
    printf 'PASS  (exit %d)  (?i)-guard message without PYTHONOPTIMIZE\n' "$actual"
  else
    printf 'FAIL  (exit %d, expected 0 with the guard message on stderr)  (?i)-guard message without PYTHONOPTIMIZE\n' "$actual"
    FAILURES=$((FAILURES + 1))
  fi
fi

# assert_staged <expected-exit> <branch> <command> <label> <relpath>...
# A fresh repo on <branch> with each <relpath> created and STAGED, then the
# hook run over <command>. The branch and the staged set are the variables
# assert_cmd holds constant; these rows need to vary them.
assert_staged() {
  local expected="$1" branch="$2" cmd="$3" label="$4" dir actual f
  shift 4
  dir=$(make_repo "$branch")
  for f in "$@"; do
    mkdir -p "$dir/$(dirname "$f")"
    echo x > "$dir/$f"
    git -C "$dir" add -- "$f"
  done
  (
    cd "$dir" || exit 99
    jq -n --arg c "$cmd" '{tool_name:"Bash",tool_input:{command:$c}}' \
      | "$HOOK" >/dev/null 2>&1
  )
  actual=$?
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# --- a leading `git switch … &&` decides the branch --------------------------
# The live branch is the one the command STARTS on; a leading `&&`-joined
# switch moves the commit before it runs (lib/branch_switch.py).
assert_staged 0 feat/x 'git switch develop && git commit -m board' \
  "switch: leading git switch develop && board commit passes" tracker/tasks/t.md
assert_staged 2 develop 'git switch -c feat/x && git commit -m board' \
  "switch: leading git switch -c feature && board commit blocks" tracker/tasks/t.md
assert_staged 2 develop 'git checkout -b feat/x && git commit -m board' \
  "switch: leading git checkout -b feature && board commit blocks" tracker/tasks/t.md
# A `;` join runs the commit even when the switch fails, so the live branch
# still decides — in both directions.
assert_staged 2 feat/x 'git switch develop; git commit -m board' \
  "switch: a ; join keeps the live feature branch (blocks)" tracker/tasks/t.md
assert_staged 0 develop 'git switch -c feat/x; git commit -m board' \
  "switch: a ; join keeps the live develop branch (passes)" tracker/tasks/t.md
# Plain checkout is branch-or-path ambiguous; a switch behind another command
# is not the first segment; a global flag switches another checkout.
assert_staged 2 feat/x 'git checkout develop && git commit -m board' \
  "switch: plain git checkout <name> is not read" tracker/tasks/t.md
assert_staged 2 feat/x 'git status && git switch develop && git commit -m board' \
  "switch: a switch that is not the first segment is not read" tracker/tasks/t.md
assert_staged 2 feat/x 'git -C /elsewhere switch develop && git commit -m board' \
  "switch: a global flag before switch is not read" tracker/tasks/t.md
# The leading switch is honoured only when nothing later moves the branch: a
# second switch back to the feature branch commits there at runtime.
assert_staged 2 feat/x 'git switch develop && git switch feat/x && git commit -m board' \
  "switch: a later switch back to the feature branch is not trusted" tracker/tasks/t.md
# An UNQUOTED heredoc delimiter expands the body's `$(…)` before the commit
# runs, so a body can switch back to the feature branch; a QUOTED delimiter
# keeps the same body inert data.
assert_staged 2 feat/x \
  "$(printf '%s\n' 'git switch develop && git commit -F - <<EOF' 'docs: t $(git switch -q feat/x)' 'EOF')" \
  "switch: an unquoted heredoc body substitution is not trusted" tracker/tasks/t.md
assert_staged 0 feat/x \
  "$(printf '%s\n' "git switch develop && git commit -F - <<'EOF'" 'docs: t $(git switch -q feat/x)' 'EOF')" \
  "switch: a quoted heredoc delimiter keeps the body inert" tracker/tasks/t.md
# `git mv` onto `.git/HEAD` rewrites HEAD back to the feature branch, so the
# commit lands there; a numeric fd redirect (`2>&1`) is not a background `&`.
assert_staged 2 feat/x 'git switch develop && git mv -f h.txt .git/HEAD && git commit -m board' \
  "switch: a later git mv onto .git/HEAD is not trusted" tracker/tasks/t.md
assert_staged 0 feat/x 'git switch develop && git commit -m board 2>&1' \
  "switch: a trailing 2>&1 redirect is not a separator" tracker/tasks/t.md
# The `.git` component check on its own: `add` IS an allowlisted subcommand, so
# only the `.git` word voids the switch here, and the live feature branch is
# judged. The added path sits under tracker/ on purpose: this gate counts a
# same-command `git add` pathspec into the commit set, so a bare `.git/x`
# would read as a NON-board file and pass as a mixed commit whatever the
# switch check decided.
assert_staged 2 feat/x 'git switch develop && git add tracker/.git/x && git commit -m y' \
  "switch: a later git add of a .git/ path is not trusted" tracker/tasks/t.md

# --- conformance snapshot is feature content ---------------------------------
# docs/reference/conformance/ is generated by `pnpm ops surface:inventory
# --write` and belongs with the code change, so it is NOT a board path.
assert_staged 0 feat/x 'git commit -m snapshot' \
  "conformance: a conformance-only commit on a feature branch passes" \
  docs/reference/conformance/routes.json
assert_staged 0 feat/x 'git commit -m snapshot' \
  "conformance: conformance + tracker is a mixed commit and passes" \
  docs/reference/conformance/routes.json tracker/tasks/t.md
assert_staged 2 feat/x 'git commit -m board' \
  "conformance: a tracker-only commit still blocks" tracker/tasks/t.md

# A failing helper (lib/branch_switch.py raising) reads no switch target, so the
# live branch decides: the leading `git switch develop &&` row that passes above
# ("switch: leading git switch develop && board commit passes") blocks here.
BROKEN_HOOK_DIR="$WORK/broken-helper-hooks"
mkdir -p "$BROKEN_HOOK_DIR"
cp -R "$SCRIPT_DIR/lib" "$BROKEN_HOOK_DIR/lib"
cp "$HOOK" "$BROKEN_HOOK_DIR/board-commit-branch-gate.sh"
printf 'raise RuntimeError("probe: simulated helper failure")\n' > "$BROKEN_HOOK_DIR/lib/branch_switch.py"
REAL_HOOK="$HOOK"
HOOK="$BROKEN_HOOK_DIR/board-commit-branch-gate.sh"
assert_staged 2 feat/x 'git switch develop && git commit -m board' \
  "helper failure: a leading switch is not read, the live feature branch blocks" tracker/tasks/t.md
HOOK="$REAL_HOOK"
assert_staged 2 feat/x 'git commit -m board' \
  "conformance: other docs/reference paths stay board files" \
  docs/reference/conformance-notes.md

# --- the checkout the commit runs in -----------------------------------------
# The gate judges the checkout the commit lands in, not only the hook's own:
# a `git -C <dir>` / `cd <dir> &&` names it (lib/branch_switch.py lines 2-3),
# and the Bash shell's persisted cwd rides in the payload as `.cwd`. Sibling
# worktrees and unrelated repositories are built inside scratch repos, so no
# local develop/main of the real repo is needed; WORK's cleanup removes them.

# stage_board <dir> — create and stage a tracker file in <dir>.
stage_board() {
  mkdir -p "$1/tracker/tasks"
  echo t > "$1/tracker/tasks/t.md"
  git -C "$1" add tracker/
}

# make_sibling <repo> <develop|feat> [path] — a second worktree of <repo>, on
# develop (the repo is on a feature branch) or on a new feature branch (the
# repo is on develop); prints its path.
make_sibling() {
  local repo="$1" kind="$2" path="${3:-}"
  [ -z "$path" ] && path=$(mktemp -u "$WORK/sib.XXXXXX")
  if [ "$kind" = develop ]; then
    git -C "$repo" worktree add -q "$path" develop >/dev/null
  else
    git -C "$repo" worktree add -q -b feat/y "$path" >/dev/null
  fi
  echo "$path"
}

# run_in <expected-exit> <label> <hook-dir> <command> [payload-cwd] — the hook
# runs from <hook-dir>; <payload-cwd>, when given, rides as `.cwd`.
run_in() {
  local expected="$1" label="$2" dir="$3" cmd="$4" pcwd="${5:-}" actual
  (
    cd "$dir" || exit 99
    jq -n --arg c "$cmd" --arg d "$pcwd" \
      '{tool_name:"Bash",tool_input:{command:$c}} + (if $d == "" then {} else {cwd:$d} end)' \
      | "$HOOK" >/dev/null 2>&1
  )
  actual=$?
  if [ "$actual" -eq "$expected" ]; then
    printf 'PASS  (exit %d)  %s\n' "$actual" "$label"
  else
    printf 'FAIL  (exit %d, expected %d)  %s\n' "$actual" "$expected" "$label"
    FAILURES=$((FAILURES + 1))
  fi
}

# 1. hook on a feature branch (board staged there), commit -C into a develop sibling.
F=$(make_repo feat/x); stage_board "$F"; DS=$(make_sibling "$F" develop); stage_board "$DS"
run_in 0 "cross-checkout: -C into a develop sibling is judged there (passes)" "$F" "git -C $DS commit -m b"
# 2. hook on develop, commit -C into a feature sibling holding the board change.
D=$(make_repo develop); FS=$(make_sibling "$D" feat); stage_board "$FS"
run_in 2 "cross-checkout: -C into a feature sibling is judged there (blocks)" "$D" "git -C $FS commit -m b"
# 3. the same through a leading cd.
run_in 2 "cross-checkout: cd into a feature sibling is judged there (blocks)" "$D" "cd $FS && git commit -m b"
# 3b. `;`/newline/`||` joins are read as possible locations (lib/branch_switch.py,
# lib/commit_location.sh). Several checkouts keep the LIVE evaluation of the hook's
# own checkout (the develop guard owns that block): here develop takes the board
# commit, so it passes, where judging the feature sibling would block. A `;`
# after the cd'd commit leaves ONE location, which is judged as itself.
run_in 0 "cross-checkout: commits in more than one checkout keep the live evaluation" "$D" "git status; cd $FS; git commit -m b"
run_in 2 "cross-checkout: a ; after the commit still judges the feature sibling" "$D" "cd $FS && git commit -m b; git status"
run_in 2 "cross-checkout: a ; before the cd still judges the feature sibling" "$D" "git status; cd $FS && git commit -m b"
# Several checkouts keep the live evaluation of the hook's own checkout; develop
# takes board commits, and the develop guard owns the cross-checkout block.
D=$(make_repo develop); stage_board "$D"; FS=$(make_sibling "$D" feat); stage_board "$FS"
run_in 0 "cross-checkout: several checkouts on develop with a board change staged pass" "$D" "git status; cd $FS; git commit -m b"
# 4. a non-inert segment could move the sibling off its branch: judged as a feature branch.
F=$(make_repo feat/x); DS=$(make_sibling "$F" develop); stage_board "$DS"
run_in 2 "cross-checkout: an untrusted develop sibling is judged as a feature branch" "$F" "make && git -C $DS commit -m b"
# 5-7. another repository.
F=$(make_repo feat/x); stage_board "$F"; OTHER=$(make_repo develop)
run_in 0 "cross-checkout: -C into another repository is not this gate's" "$F" "git -C $OTHER commit -m b"
run_in 2 "cross-checkout: a non-inert segment keeps the live evaluation (other repo)" "$F" "make && git -C $OTHER commit -m b"
run_in 2 "cross-checkout: an unreadable directory change keeps the live evaluation" "$F" 'cd - && git commit -m b'
# 8. a relative directory joins onto the start directory.
D=$(make_repo develop); NEST=$(make_sibling "$D" feat "$D/.claude/worktrees/n"); stage_board "$NEST"
run_in 2 "cross-checkout: a relative -C joins onto the start directory (nested feature worktree)" "$D" \
  "git -C .claude/worktrees/n commit -m b"
# 9-13. the payload cwd.
F=$(make_repo feat/x); stage_board "$F"; DS=$(make_sibling "$F" develop); stage_board "$DS"; OTHER=$(make_repo develop)
run_in 0 "cwd: a bare commit from a shell in a develop sibling is judged there" "$F" 'git commit -m b' "$DS"
D=$(make_repo develop); FS=$(make_sibling "$D" feat); stage_board "$FS"
run_in 2 "cwd: a bare commit from a shell in a feature sibling is judged there" "$D" 'git commit -m b' "$FS"
run_in 0 "cwd: a bare commit from a shell in another repository is silent" "$F" 'git commit -m b' "$OTHER"
run_in 2 "cwd: a nonexistent payload cwd falls back to the hook checkout" "$F" 'git commit -m b' "$WORK/no-such-dir"
run_in 2 "cwd: -C into a feature sibling from a foreign shell is still judged" "$D" "git -C $FS commit -m b" "$OTHER"
# A shell in a subdirectory of this checkout is judged as this checkout.
F=$(make_repo feat/x); stage_board "$F"; mkdir -p "$F/services"
run_in 2 "cwd: a shell in a subdirectory of this checkout is judged as this checkout" "$F" 'git commit -m b' "$F/services"
# A foreign shell plus a non-inert segment: the develop sibling is untrusted, so
# it is judged as a feature branch even though it sits on develop.
F=$(make_repo feat/x); DS=$(make_sibling "$F" develop); stage_board "$DS"; OTHER=$(make_repo develop)
run_in 2 "cwd: an untrusted develop sibling is judged as a feature branch from a foreign shell" "$F" \
  "make && git -C $DS commit -m b" "$OTHER"
# The unreadable `cd -` on develop with a board-only change: the live evaluation
# passes it (develop takes board commits), unlike the feature-branch row above.
D=$(make_repo develop); stage_board "$D"
run_in 0 "cross-checkout: an unreadable directory change on develop keeps the live evaluation (passes)" "$D" 'cd - && git commit -m b'

# --- lib/branch_switch.py rule table -----------------------------------------
# The rows above pin the hook's final exit code; the unittest table pins which
# rule of the helper decides each command, so removing one rule reddens a row.
# Run here because guard:hook-probes runs this probe in CI.
UNITTEST_LOG="$WORK/branch_switch_test.log"
(cd "$SCRIPT_DIR/lib" && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest branch_switch_test) >"$UNITTEST_LOG" 2>&1
actual=$?
if [ "$actual" -eq 0 ]; then
  printf 'PASS  (exit %d)  %s\n' "$actual" "lib: branch_switch_test unittest table passes"
else
  printf 'FAIL  (exit %d, expected 0)  %s\n' "$actual" "lib: branch_switch_test unittest table passes"
  sed 's/^/      /' "$UNITTEST_LOG"
  FAILURES=$((FAILURES + 1))
fi

echo
if [ "$FAILURES" -gt 0 ]; then
  echo "board-commit-branch-gate probe: $FAILURES FAILURE(S)"
  exit 1
fi
echo "board-commit-branch-gate probe: all cases pass"
exit 0
