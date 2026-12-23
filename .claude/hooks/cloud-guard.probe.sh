#!/usr/bin/env bash
# Fixture check for .claude/hooks/cloud-guard.sh (TASK-383 L3) and the .claude/settings.json commands that register it.
# Ported from deck-platform tests/cloud-guard.probe.sh at d2887a5e (base cases, not re-diffed here); the "a refused
# test-only run is reported on its run branch" block is ported from the same path at fb5616c1d. Run it after ANY edit to either file.
# Hermetic: a stub gate (CLOUD_GUARD_GATE_CMD), a throwaway CLOUD_GUARD_STATE, hook input JSON on stdin. Nothing is fetched.
set -u
# No case reads the runner's stdin unpiped; this keeps one that forgets its pipe from hanging the probe.
exec </dev/null

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
G="$SCRIPT_DIR/cloud-guard.sh"
SETTINGS="$SCRIPT_DIR/../settings.json"
T=$(mktemp -d); trap 'chmod -R u+w "$T" 2>/dev/null; rm -rf "$T"' EXIT
# The default state dir is /tmp/cloud-guard: every case here names its own, and this one is the fallback for any that doesn't.
export CLOUD_GUARD_STATE="$T/state-default"
pass=0; fail=0
ok() { pass=$((pass + 1)); echo "ok:   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL: $1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# The registered settings commands: exactly one cloud-guard command per event. .claude/settings.json carries many
# hooks, so a loose match could read the wrong one; a count other than one exits 1 and the probe stops here.
# Prints the command, its onFailure and its matcher, one per line.
cmd() { python3 -I -c 'import json, sys
d = json.load(open(sys.argv[1]))["hooks"][sys.argv[2]]
hits = [(g.get("matcher", ""), h) for g in d for h in g["hooks"] if "cloud-guard" in h["command"]]
if len(hits) != 1:
    print(f"{sys.argv[2]}: {len(hits)} cloud-guard commands in settings.json, want exactly 1", file=sys.stderr)
    sys.exit(1)
m, h = hits[0]
print(h["command"]); print(h.get("onFailure", "")); print(m)
' "$SETTINGS" "$1"; }
for ev in SessionStart UserPromptSubmit PreToolUse; do
	cmd "$ev" >/dev/null || { echo "FAIL: settings.json: $ev must have exactly one cloud-guard command (see above)"; exit 1; }
done

mkdir -p "$T/stub" "$T/proj"
# Gate stub: logs its argv (one line per call), prints and exits per GATE_MODE.
cat >"$T/stub/gate" <<'S'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GATE_LOG"
case "${GATE_MODE:-go}" in
  go) echo "cloud-gate: go week=10% gate 75% (reading 1 min old)" ;;
  stop) echo "cloud-gate: stop: week=77% gate 75% (reading 1 min old)"; exit 1 ;;
  goexit1) echo "cloud-gate: go week=10%"; exit 1 ;;
  silent0) exit 0 ;;
  slow) sleep 2; echo "cloud-gate: go week=10% (slow)" ;;
  gone) echo "cloud-gate: gone" ;;
  errgo) echo "cloud-gate: go week=10%" >&2 ;;
  noisego) echo "warning: noise" >&2; echo "cloud-gate: go week=10%" ;;
  tabgo) printf 'cloud-gate: go week=10%%\tx\n' ;;
  hang) sleep 30 >/dev/null 2>&1; echo "cloud-gate: go week=10% (late)" ;;
esac
S
chmod +x "$T/stub/gate"
export GATE_LOG="$T/gate.log" CLOUD_GUARD_GATE_CMD="$T/stub/gate" CLAUDE_PROJECT_DIR="$T/proj"

n=0
fresh() { n=$((n + 1)); export CLOUD_GUARD_STATE="$T/state$n"; : >"$GATE_LOG"; }
hin() { printf '{"session_id":"%s","hook_event_name":"%s","tool_name":"Bash"%s}' "$1" "$2" "${3:-}"; }
pre() { hin "$1" PreToolUse | CLAUDE_CODE_REMOTE=true bash "$G" --pre-tool-use; }
calls() { wc -l <"$GATE_LOG" | tr -d ' '; }

# --- off the VM: nothing at all
fresh
out=$(hin s1 PreToolUse | env -u CLAUDE_CODE_REMOTE bash "$G" --pre-tool-use); rc=$?
check "not remote: exit 0, no output, gate not run, no state" '[ $rc -eq 0 ] && [ -z "$out" ] && [ "$(calls)" = 0 ] && [ ! -e "$CLOUD_GUARD_STATE" ]'

# --- go: first call judges and allows silently; later calls reuse the record
fresh
out=$(pre s1); rc=$?
check "go: exit 0 with no output (normal permission flow)" '[ $rc -eq 0 ] && [ -z "$out" ]'
check "go: allow recorded" 'grep -q "^allow	" "$CLOUD_GUARD_STATE/s1.decision"'
check "go: no launch class = implementation (strict)" '[ "$(cat "$GATE_LOG")" = "--class implementation" ]'
pre s1 >/dev/null
check "go: second call reuses the record (gate ran once)" '[ "$(calls)" = 1 ]'
check "guard copies itself and cloud-gate into the state dir" 'cmp -s "$G" "$CLOUD_GUARD_STATE/cloud-guard" && cmp -s "$SCRIPT_DIR/cloud-gate.sh" "$CLOUD_GUARD_STATE/cloud-gate"'
check "a new state dir is created mode 700" '[ "$(stat -c %a "$CLOUD_GUARD_STATE")" = 700 ]'
# A state dir under a missing parent: the parent is made, the state dir itself still 700.
export CLOUD_GUARD_STATE="$T/deep/a/state"; : >"$GATE_LOG"
out=$(pre s1n); rc=$?
check "state dir under a missing parent: created, mode 700, allowed" '[ $rc -eq 0 ] && [ "$(stat -c %a "$CLOUD_GUARD_STATE")" = 700 ] && grep -q "^allow	" "$CLOUD_GUARD_STATE/s1n.decision"'
# An existing state dir keeps its mode (creation-only, as before).
fresh; mkdir -m 755 "$CLOUD_GUARD_STATE"
pre s1e >/dev/null; rc=$?
check "existing state dir: mode untouched, allowed" '[ $rc -eq 0 ] && [ "$(stat -c %a "$CLOUD_GUARD_STATE")" = 755 ]'

# A deny is the blocking exit: 2, with the reason on stderr and nothing on stdout.
denied() { [ "$rc" -eq 2 ] && [ -z "$so" ] && printf '%s' "$se" | grep -q '^cloud-guard: deny: '; }
run_pre() { so=$(pre "$1" 2>"$T/se"); rc=$?; se=$(cat "$T/se"); }

# --- stop: a deny quoting the gate line, cached
fresh
GATE_MODE=stop run_pre s2
check "stop: exit 2, deny reason on stderr, stdout empty" denied
check "stop: reason quotes the gate line and says push nothing" 'printf "%s" "$se" | grep -q "cloud-gate: stop: week=77%" && printf "%s" "$se" | grep -q "push nothing"'
GATE_MODE=go run_pre s2
check "stop: deny is cached (a later go reading does not unlock the session)" 'denied && [ "$(calls)" = 1 ]'

# --- the go line and exit 0 must both hold
fresh
GATE_MODE=goexit1 run_pre s3
check "go line with non-zero exit: deny" denied
fresh
GATE_MODE=silent0 run_pre s3
check "exit 0 with no go line: deny" 'denied && printf "%s" "$se" | grep -q "printed nothing"'
fresh
GATE_MODE=gone run_pre s3
check "a prefix lookalike (cloud-gate: gone): deny" denied
fresh
GATE_MODE=tabgo run_pre s3
check "a go line carrying a tab (matched before display clean-up): deny" denied
fresh
GATE_MODE=errgo run_pre s3
check "go only on stderr, stdout empty: deny, stderr quoted" 'denied && printf "%s" "$se" | grep -q "stderr: cloud-gate: go"'
fresh
GATE_MODE=hang CLOUD_GUARD_GATE_S=1 run_pre s3
check "a gate that outlives its budget: deny (exit 124 recorded)" 'denied && grep -q "(exit 124)" "$CLOUD_GUARD_STATE/s3.decision"'
fresh
out=$(GATE_MODE=noisego pre s3); rc=$?
check "stderr noise beside a go on stdout: allow" '[ $rc -eq 0 ] && [ -z "$out" ] && grep -q "^allow	[0-9]*	cloud-gate: go week" "$CLOUD_GUARD_STATE/s3.decision"'
fresh
big=$(head -c 300000 /dev/zero | tr '\0' a)
out=$(printf '{"session_id":"s3b","tool_name":"Write","tool_input":{"content":"%s"}}' "$big" | CLAUDE_CODE_REMOTE=true bash "$G" --pre-tool-use); rc=$?
check "300 KB tool_input (past the argv limit): parsed, allowed" '[ $rc -eq 0 ] && [ -z "$out" ] && grep -q "^allow	" "$CLOUD_GUARD_STATE/s3b.decision"'
printf '["s3c"]' | CLAUDE_CODE_REMOTE=true bash "$G" --pre-tool-use >/dev/null 2>&1; rc=$?
check "JSON that is not an object: exit 2" '[ $rc -eq 2 ]'

# --- class from the launcher prompt (UserPromptSubmit), first prompt only, before any decision
fresh
printf '{"session_id":"s4","hook_event_name":"UserPromptSubmit","prompt":"# Cloud unit: x\\nLaunch class: test-only\\nLaunch class: implementation\\n"}' \
  | CLAUDE_CODE_REMOTE=true bash "$G" --user-prompt-submit; rc=$?
check "UserPromptSubmit: exit 0, first class line recorded" '[ $rc -eq 0 ] && [ "$(cat "$CLOUD_GUARD_STATE/s4.class")" = test-only ]'
pre s4 >/dev/null
check "test-only class reaches the gate" '[ "$(cat "$GATE_LOG")" = "--class test-only" ]'
printf '{"session_id":"s4","prompt":"Launch class: implementation"}' | CLAUDE_CODE_REMOTE=true bash "$G" --user-prompt-submit
check "a later prompt does not change the class" '[ "$(cat "$CLOUD_GUARD_STATE/s4.class")" = test-only ]'
fresh
printf '{"session_id":"s5","prompt":"Launch class: everything"}' | CLAUDE_CODE_REMOTE=true bash "$G" --user-prompt-submit; rc=$?
pre s5 >/dev/null
check "unknown class word: nothing recorded, judged implementation" '[ $rc -eq 0 ] && [ ! -e "$CLOUD_GUARD_STATE/s5.class" ] && [ "$(cat "$GATE_LOG")" = "--class implementation" ]'
fresh
printf 'not json' | CLAUDE_CODE_REMOTE=true bash "$G" --user-prompt-submit >/dev/null 2>&1; rc=$?
check "UserPromptSubmit on bad input: exit 2 (the settings command maps it to || true)" '[ $rc -eq 2 ]'

# --- fail closed: every broken input blocks (exit 2)
fresh
printf 'not json' | CLAUDE_CODE_REMOTE=true bash "$G" --pre-tool-use >/dev/null 2>&1; rc=$?
check "bad JSON: exit 2" '[ $rc -eq 2 ]'
printf '{"hook_event_name":"PreToolUse"}' | CLAUDE_CODE_REMOTE=true bash "$G" --pre-tool-use >/dev/null 2>&1; rc=$?
check "no session_id: exit 2" '[ $rc -eq 2 ]'
hin "../x" PreToolUse | CLAUDE_CODE_REMOTE=true bash "$G" --pre-tool-use >/dev/null 2>&1; rc=$?
check "path-shaped session_id: exit 2" '[ $rc -eq 2 ] && [ ! -e "$T/x.decision" ]'
hin s6 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR= bash "$G" --pre-tool-use >/dev/null 2>&1; rc=$?
check "CLAUDE_PROJECT_DIR unset: exit 2, no record" '[ $rc -eq 2 ] && [ ! -e "$CLOUD_GUARD_STATE/s6.decision" ]'
mkdir -p "$T/ro" && chmod 500 "$T/ro"
hin s7 PreToolUse | CLAUDE_CODE_REMOTE=true CLOUD_GUARD_STATE="$T/ro/state" bash "$G" --pre-tool-use >/dev/null 2>&1; rc=$?
[ "$(id -u)" = 0 ] && ok "unwritable state dir: skipped as root" || check "unwritable state dir: exit 2" '[ $rc -eq 2 ]'
fresh
pre s8 >/dev/null; printf 'maybe\t1\tx\n' >"$CLOUD_GUARD_STATE/s8.decision"
pre s8 >/dev/null 2>&1; rc=$?
check "corrupt decision record: exit 2" '[ $rc -eq 2 ]'
fresh
hin s9 PreToolUse | CLAUDE_CODE_REMOTE=true env -u CLOUD_GUARD_GATE_CMD bash -c 'cp "$1" "$2/cloud-guard" && bash "$2/cloud-guard" --pre-tool-use' _ "$G" "$T/proj" >/dev/null 2>&1; rc=$?
check "no cloud-gate beside the guard: exit 2" '[ $rc -eq 2 ] && [ ! -e "$CLOUD_GUARD_STATE/s9.decision" ]'
rm -f "$T/proj/cloud-guard"

# --- parallel calls: one judgment
fresh
( GATE_MODE=slow pre p1 >/dev/null ) & ( GATE_MODE=slow pre p1 >/dev/null ) & ( GATE_MODE=slow pre p1 >/dev/null ) & wait
check "three parallel first calls: gate ran once, all allowed" '[ "$(calls)" = 1 ] && grep -q "^allow	" "$CLOUD_GUARD_STATE/p1.decision"'

# --- SessionStart: a continuing session is not re-judged (cloud-gate's fleet rule); a record that exists stands
fresh
printf '{"session_id":"c1","source":"compact"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start; rc=$?
check "SessionStart compact with no record: allow recorded" '[ $rc -eq 0 ] && grep -q "^allow	.*continuing session (compact)" "$CLOUD_GUARD_STATE/c1.decision"'
out=$(GATE_MODE=stop pre c1); rc=$?
check "continuing session: a stop reading does not deny it (gate not run)" '[ $rc -eq 0 ] && [ -z "$out" ] && [ "$(calls)" = 0 ]'
pre c4 >/dev/null; : >"$GATE_LOG"
printf '{"session_id":"c4","source":"compact"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start
out=$(GATE_MODE=stop pre c4); rc=$?
check "compaction after an allow: the allow stands, not re-judged" '[ $rc -eq 0 ] && [ -z "$out" ] && [ "$(calls)" = 0 ]'
printf '{"session_id":"c2","source":"startup"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start
check "SessionStart startup: no record (the first tool call judges)" '[ ! -e "$CLOUD_GUARD_STATE/c2.decision" ]'
GATE_MODE=stop pre c3 >/dev/null
printf '{"session_id":"c3","source":"resume"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start
check "SessionStart resume after a deny: the deny stands" 'grep -q "^deny	" "$CLOUD_GUARD_STATE/c3.decision"'
# A judging call holds the session lock: SessionStart waits, can't take it, and writes nothing (so it can
# never overwrite the deny that call is about to publish).
mkdir -p "$CLOUD_GUARD_STATE"; flock "$CLOUD_GUARD_STATE/c5.lock" sleep 12 & holder=$!
sleep 1
printf '{"session_id":"c5","source":"compact"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start 2>/dev/null; rc=$?
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
check "SessionStart with the session lock held: exit 2, nothing recorded" '[ $rc -eq 2 ] && [ ! -e "$CLOUD_GUARD_STATE/c5.decision" ]'
# A pending /clear mark counts as a record that stands: a compact onto a mark with NO record must
# not grant the exempt continuing-session allow into the mark's gap.
fresh
mkdir -p "$CLOUD_GUARD_STATE"; :>"$CLOUD_GUARD_STATE/cp1.pending"
printf '{"session_id":"cp1","source":"compact"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start >/dev/null; rc=$?
check "SessionStart compact past a pending mark with no record: no allow recorded, the mark stands" \
  '[ $rc -eq 0 ] && [ ! -e "$CLOUD_GUARD_STATE/cp1.decision" ] && [ -e "$CLOUD_GUARD_STATE/cp1.pending" ] && [ "$(calls)" = 0 ]'

# --- SessionStart clear: a /clear starts a new unit on the cloud too — the sentinel is recorded, the
# --- launch class resets with it, and the session's next tool call judges afresh
fresh
printf '{"session_id":"clr1","prompt":"Launch class: test-only"}' | CLAUDE_CODE_REMOTE=true bash "$G" --user-prompt-submit >/dev/null
printf '{"session_id":"clr1","source":"clear"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start >/dev/null; rc=$?
check "SessionStart clear: sentinel recorded, stale launch class reset" \
  '[ $rc -eq 0 ] && grep -q "^needs-judgment	" "$CLOUD_GUARD_STATE/clr1.decision" && [ ! -e "$CLOUD_GUARD_STATE/clr1.class" ] && [ ! -e "$CLOUD_GUARD_STATE/clr1.pending" ]'
pre clr1 >/dev/null
check "the next tool call after the clear judges implementation" '[ "$(tail -n1 "$GATE_LOG")" = "--class implementation" ] && grep -q "^allow	" "$CLOUD_GUARD_STATE/clr1.decision"'

# --- SessionStart clear with the session lock held: the re-judgment mark is written BEFORE the
# --- lock, so even a clear that can't take it exits 2 with the mark standing — the lock must not
# --- swallow the pending state, and the next tool call still judges afresh.
fresh
printf '{"session_id":"clr2","prompt":"Launch class: test-only"}' | CLAUDE_CODE_REMOTE=true bash "$G" --user-prompt-submit >/dev/null
mkdir -p "$CLOUD_GUARD_STATE"; flock "$CLOUD_GUARD_STATE/clr2.lock" sleep 12 & holder=$!
sleep 1
printf '{"session_id":"clr2","source":"clear"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start >/dev/null 2>&1; rc=$?
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
check "SessionStart clear with the lock held: exit 2, the re-judgment mark stands" \
  '[ $rc -eq 2 ] && [ -e "$CLOUD_GUARD_STATE/clr2.pending" ]'
pre clr2 >/dev/null
check "after a lock-blocked clear, the next tool call still judges afresh (implementation)" \
  '[ "$(tail -n1 "$GATE_LOG")" = "--class implementation" ] && grep -q "^allow	" "$CLOUD_GUARD_STATE/clr2.decision"'

# --- --status (run by the launcher prompt as an ordinary command)
fresh
out=$(bash "$G" --status); rc=$?
check "status, no state dir: exit 1, says not registered" '[ $rc -eq 1 ] && printf "%s" "$out" | grep -q "registered"'
pre st1 >/dev/null
out=$(bash "$G" --status); rc=$?
check "status after an allow: exit 0, allow line" '[ $rc -eq 0 ] && printf "%s" "$out" | grep -q "^cloud-guard: allow: cloud-gate: go"'
GATE_MODE=stop pre st2 >/dev/null
out=$(bash "$G" --status); rc=$?
check "status, newest record a deny: exit 1" '[ $rc -eq 1 ] && printf "%s" "$out" | grep -q "^cloud-guard: deny:"'
fresh
pre st3 >/dev/null; touch -d '-20 minutes' "$CLOUD_GUARD_STATE/st3.decision"
out=$(bash "$G" --status); rc=$?
check "status, only a stale record (snapshot leftover): exit 1" '[ $rc -eq 1 ]'
touch -d '-5 minutes' "$CLOUD_GUARD_STATE/st3.decision"
out=$(bash "$G" --status); rc=$?
check "status, a 5-minute-old allow (past the 60 s default): exit 1" '[ $rc -eq 1 ]'
pre st3 >/dev/null
out=$(bash "$G" --status); rc=$?
check "an allowed tool call re-touches its record: status exit 0" '[ $rc -eq 0 ]'
fresh
GATE_MODE=stop pre st4 >/dev/null; pre st5 >/dev/null; touch -d '-5 minutes' "$CLOUD_GUARD_STATE/st5.decision"; touch "$CLOUD_GUARD_STATE/st4.decision"
out=$(bash "$G" --status); rc=$?
check "status picks the freshest record, not any allow (old allow + fresh deny): exit 1" '[ $rc -eq 1 ]'
out=$(CLOUD_GUARD_FRESH_S=x bash "$G" --status 2>&1); rc=$?
check "status, bad CLOUD_GUARD_FRESH_S: exit 2" '[ $rc -eq 2 ]'
fresh
printf '{"session_id":"c11","source":"clear"}' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start
out=$(bash "$G" --status); rc=$?
check "status, newest record the needs-judgment sentinel: exit 1, record unchanged" \
  '[ $rc -eq 1 ] && printf "%s" "$out" | grep -q "^cloud-guard: needs-judgment:" && grep -q "^needs-judgment	" "$CLOUD_GUARD_STATE/c11.decision"'
fresh
pre c12 >/dev/null
# Back-date the record before creating the mark: on a filesystem with second-level mtime resolution
# (the VM suite red on exactly this once; local ext4 ns passed it twice) two same-second stamps are a
# tie and -newer sees nothing, so the ordering must be pinned, not raced (the suite-probe red, 12-03).
touch -d '-5 seconds' "$CLOUD_GUARD_STATE/c12.decision"
: >"$CLOUD_GUARD_STATE/c12.pending"
out=$(bash "$G" --status); rc=$?
check "status, a pending /clear mark newer than the allow: exit 1" '[ $rc -eq 1 ] && printf "%s" "$out" | grep -q "pending re-judgment"'
fresh
pre st6 >/dev/null
# A mark left standing by a DIFFERENT session's failed /clear (the lock-race paths leave one) must
# not stop-protocol this session: the pending check is scoped to the newest record's own session
# (records are $sid.decision). Back-date the record so the other mark is strictly newer even on a
# coarse-mtime filesystem (the c12 note above).
touch -d '-5 seconds' "$CLOUD_GUARD_STATE/st6.decision"
: >"$CLOUD_GUARD_STATE/other-unit.pending"
out=$(bash "$G" --status); rc=$?
check "status, a different session's pending mark newer than the allow: not this session's clear, exit 0" \
  '[ $rc -eq 0 ] && printf "%s" "$out" | grep -q "^cloud-guard: allow:"'
rm -f "$CLOUD_GUARD_STATE/other-unit.pending"

# --- the registered settings commands, run as the harness runs them (bash -c, hook input on stdin)
PRE=$(cmd PreToolUse | sed -n 1p); PREFAIL=$(cmd PreToolUse | sed -n 2p); PREMATCH=$(cmd PreToolUse | sed -n 3p)
check "PreToolUse registration: matcher *, onFailure block" '[ -n "$PRE" ] && [ "$PREMATCH" = "*" ] && [ "$PREFAIL" = block ]'
check "UserPromptSubmit and SessionStart registrations present" '[ -n "$(cmd UserPromptSubmit)" ] && [ -n "$(cmd SessionStart)" ]'
mkdir -p "$T/p2/.claude/hooks"
fresh
out=$(hin k1 PreToolUse | env -u CLAUDE_CODE_REMOTE CLAUDE_PROJECT_DIR="$T/p2" bash -c "$PRE" 2>&1); rc=$?
check "settings PreToolUse, local session, guard missing: exit 0 (no-op off the VM)" '[ $rc -eq 0 ] && [ -z "$out" ]'
out=$(hin k1 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p2" bash -c "$PRE" 2>&1); rc=$?
check "settings PreToolUse, VM, no guard and no state copy: exit 2 (blocks)" '[ $rc -eq 2 ] && printf "%s" "$out" | grep -qF "no .claude/hooks/cloud-guard.sh in the project and no state copy"'
cp "$G" "$T/p2/.claude/hooks/cloud-guard.sh"
so=$(hin k2 PreToolUse | GATE_MODE=stop CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p2" bash -c "$PRE" 2>"$T/se"); rc=$?; se=$(cat "$T/se")
check "settings PreToolUse, VM, stop: the deny's exit 2 passes through, reason on stderr" denied
out=$(hin k3 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p2" bash -c "$PRE" 2>/dev/null); rc=$?
check "settings PreToolUse, VM, go: exit 0 silent" '[ $rc -eq 0 ] && [ -z "$out" ]'
rm -f "$T/p2/.claude/hooks/cloud-guard.sh"
out=$(hin k3 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p2" bash -c "$PRE" 2>/dev/null); rc=$?
check "settings PreToolUse, checkout dropped .claude/hooks/cloud-guard.sh: the state copy keeps the admitted session going" '[ $rc -eq 0 ] && [ -z "$out" ]'
out=$(hin k4 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p2" env -u CLOUD_GUARD_GATE_CMD bash -c "$PRE" 2>/dev/null); rc=$?
check "settings PreToolUse, state copy only, new session: blocks (no cloud-gate beside the copy)" '[ $rc -eq 2 ]'
mkdir -p "$T/p3/.claude/hooks" && cp "$G" "$T/p3/.claude/hooks/cloud-guard.sh" && cp "$T/stub/gate" "$T/p3/.claude/hooks/cloud-gate.sh"
fresh
out=$(hin k6 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p3" env -u CLOUD_GUARD_GATE_CMD bash -c "$PRE" 2>/dev/null); rc=$?
check "settings PreToolUse, seam unset: judges through .claude/hooks/cloud-gate.sh (go)" '[ $rc -eq 0 ] && [ -z "$out" ] && [ "$(calls)" = 1 ]'
rm -f "$T/p3/.claude/hooks/cloud-guard.sh" "$T/p3/.claude/hooks/cloud-gate.sh"
so=$(hin k7 PreToolUse | GATE_MODE=stop CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p3" env -u CLOUD_GUARD_GATE_CMD bash -c "$PRE" 2>"$T/se"); rc=$?; se=$(cat "$T/se")
check "hooks dropped, new session: the state bundle judges through its own cloud-gate (stop denies)" 'denied && [ "$(calls)" = 2 ] && grep -q "^deny	" "$CLOUD_GUARD_STATE/k7.decision"'

# --- a refused test-only run is reported on its run branch by the hook itself (TASK-1073 AC 3)
mr=$T/mrepo; git init -q --bare "$T/morigin.git"; git init -q "$mr"
(cd "$mr" && echo a >a && mkdir -p .git/hooks && printf '#!/bin/sh\nexit 1\n' >.git/hooks/pre-push && chmod +x .git/hooks/pre-push \
  && git add a && git -c user.name=p -c user.email=p@x commit -q -m a && git remote add origin "$T/morigin.git") >/dev/null 2>&1
msha=$(git -C "$mr" rev-parse HEAD); mrun=lbl-0123456789-20261223T000000Z
mprompt() { printf '{"session_id":"%s","prompt":"# Cloud unit: x\\nLaunch class: %s\\nRefusal marker: %s %s\\n"}' "$1" "$2" "$3" "$msha" | CLAUDE_CODE_REMOTE=true bash "$G" --user-prompt-submit; }
mpre() { so=$(hin "$1" PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$mr" bash "$G" --pre-tool-use 2>"$T/se"); rc=$?; se=$(cat "$T/se"); }
mrefs() { git -C "$T/morigin.git" for-each-ref --format='%(refname)' | wc -l; }
fresh; mprompt m1 test-only "cloud-test/$mrun"; GATE_MODE=stop mpre m1
mt=$(git -C "$T/morigin.git" show "cloud-test/$mrun:cloud-results/$mrun/refused.txt" 2>&1)
check "refused test-only: denied, and the marker is on the run branch with the gate line" \
  'denied && grep -q "refusal marker pushed to cloud-test/$mrun" <<<"$se" && grep -q "^cloud-gate: stop: week=77%" <<<"$mt"'
check "the marker commit adds that one file to the base, and leaves the checkout alone" \
  '[ "$(git -C "$T/morigin.git" rev-parse "cloud-test/$mrun^")" = "$msha" ] && [ "$(git -C "$T/morigin.git" diff --name-only "$msha" "cloud-test/$mrun")" = "cloud-results/$mrun/refused.txt" ] && [ -z "$(git -C "$mr" status --porcelain)" ] && [ "$(git -C "$mr" rev-parse HEAD)" = "$msha" ]'
tip=$(git -C "$T/morigin.git" rev-parse "cloud-test/$mrun"); GATE_MODE=stop mpre m1
check "the next denied call pushes nothing more" 'denied && [ "$(git -C "$T/morigin.git" rev-parse "cloud-test/$mrun")" = "$tip" ] && ! grep -q "refusal marker" <<<"$se"'
n0=$(mrefs)
fresh; mprompt m2 implementation "cloud-test/$mrun-b"; GATE_MODE=stop mpre m2
check "a refused implementation unit pushes no marker" 'denied && [ "$(mrefs)" = "$n0" ]'
fresh; mprompt m3 test-only main; GATE_MODE=stop mpre m3
check "a marker line naming any branch outside cloud-test/ is ignored" 'denied && [ "$(mrefs)" = "$n0" ] && [ ! -e "$CLOUD_GUARD_STATE/m3.marker" ]'
fresh; mprompt m4 test-only "cloud-test/$mrun-d"; GATE_MODE=go mpre m4
check "an admitted run pushes no marker" '[ $rc -eq 0 ] && [ "$(mrefs)" = "$n0" ]'
fresh; mprompt m5 test-only "cloud-test/$mrun-e"; git -C "$mr" remote set-url origin "$T/gone.git"; GATE_MODE=stop mpre m5
check "a marker that can't be pushed still denies, and says so" 'denied && grep -q "refusal marker NOT pushed (exit" <<<"$se"'
fresh; mprompt m6 test-only "cloud-test/$mrun-f"; hin m6 SessionStart ',"source":"clear"' | CLAUDE_CODE_REMOTE=true bash "$G" --session-start
check "a /clear drops the marker with the class" '[ ! -e "$CLOUD_GUARD_STATE/m6.marker" ] && [ ! -e "$CLOUD_GUARD_STATE/m6.class" ]'

# --- the vendor layout: .claude/hooks/cloud-guard.sh beside cloud-gate.sh (seyag, tzurot)
mkdir -p "$T/p4/.claude/hooks" && cp "$G" "$T/p4/.claude/hooks/cloud-guard.sh" && cp "$T/stub/gate" "$T/p4/.claude/hooks/cloud-gate.sh"
V="$T/p4/.claude/hooks/cloud-guard.sh"
fresh
out=$(hin v1 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p4" env -u CLOUD_GUARD_GATE_CMD bash "$V" --pre-tool-use 2>&1); rc=$?
check "vendor layout (.sh names): judges through cloud-gate.sh (go)" '[ $rc -eq 0 ] && [ -z "$out" ] && [ "$(calls)" = 1 ] && grep -q "^allow	" "$CLOUD_GUARD_STATE/v1.decision"'
check "vendor layout: the state bundle takes the unsuffixed names" 'cmp -s "$G" "$CLOUD_GUARD_STATE/cloud-guard" && cmp -s "$T/stub/gate" "$CLOUD_GUARD_STATE/cloud-gate"'
so=$(hin v2 PreToolUse | GATE_MODE=stop CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p4" env -u CLOUD_GUARD_GATE_CMD bash "$V" --pre-tool-use 2>"$T/se"); rc=$?; se=$(cat "$T/se")
check "vendor layout, stop: denies" 'denied && [ "$(calls)" = 2 ]'
so=$(hin v3 PreToolUse | GATE_MODE=stop CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p4" env -u CLOUD_GUARD_GATE_CMD bash "$CLOUD_GUARD_STATE/cloud-guard" --pre-tool-use 2>"$T/se"); rc=$?; se=$(cat "$T/se")
check "vendor layout, hooks dropped: the state fallback judges through its cloud-gate (stop denies)" 'denied && [ "$(calls)" = 3 ]'
# Both names beside a .sh guard: the .sh gate judges (the guard prefers its own suffix); a directory under the first name is skipped.
printf '#!/usr/bin/env bash\necho "cloud-gate: stop: wrong gate"; exit 1\n' >"$T/p4/.claude/hooks/cloud-gate"
fresh
out=$(hin v5 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p4" env -u CLOUD_GUARD_GATE_CMD bash "$V" --pre-tool-use 2>&1); rc=$?
check "both gate names beside cloud-guard.sh: cloud-gate.sh judges (go)" '[ $rc -eq 0 ] && [ -z "$out" ] && [ "$(calls)" = 1 ]'
rm -f "$T/p4/.claude/hooks/cloud-gate"; mv "$T/p4/.claude/hooks/cloud-gate.sh" "$T/p4/.claude/hooks/cloud-gate"
mkdir "$T/p4/.claude/hooks/cloud-gate.sh"
fresh
out=$(hin v6 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p4" env -u CLOUD_GUARD_GATE_CMD bash "$V" --pre-tool-use 2>&1); rc=$?
check "a directory named cloud-gate.sh is skipped for the file cloud-gate (go)" '[ $rc -eq 0 ] && [ -z "$out" ] && [ "$(calls)" = 1 ]'
rmdir "$T/p4/.claude/hooks/cloud-gate.sh"; rm -f "$T/p4/.claude/hooks/cloud-gate"
fresh
hin v4 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p4" env -u CLOUD_GUARD_GATE_CMD bash "$V" --pre-tool-use >/dev/null 2>"$T/se"; rc=$?
check "vendor layout, no cloud-gate.sh: exit 2, names both names" '[ $rc -eq 2 ] && grep -q "no cloud-gate (or cloud-gate.sh) beside" "$T/se" && [ ! -e "$CLOUD_GUARD_STATE/v4.decision" ]'
printf '#!/bin/sh\nexit 3\n' >"$T/p2/.claude/hooks/cloud-guard.sh"
hin k5 PreToolUse | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p2" bash -c "$PRE" >/dev/null 2>&1; rc=$?
check "settings PreToolUse, guard exits 3: mapped to exit 2" '[ $rc -eq 2 ]'
UPS=$(cmd UserPromptSubmit | sed -n 1p)
printf 'not json' | CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$T/p2" bash -c "$UPS" >/dev/null 2>&1; rc=$?
check "settings UserPromptSubmit never blocks a prompt" '[ $rc -eq 0 ]'

echo "cloud-guard probe: $pass ok, $fail failed"
[ "$fail" -eq 0 ]
