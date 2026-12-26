#!/bin/bash
# Fixture check for cloud-gate.sh (the cloud session's usage gate) and that
# settings.json registers no cloud-gate SessionStart line — run
# after ANY edit to either. A local bare repo stands in for GitHub: each case writes a usage.json onto its
# usage-meter branch, or hands the gate a file with --file. Never touches the network or the real branch.
#
# Usage: .claude/hooks/cloud-gate.probe.sh   (from anywhere)

set -uo pipefail
# --session-start reads hook input from a non-tty stdin; give every case without its own pipe the same empty one.
exec </dev/null

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
GATE="$SCRIPT_DIR/cloud-gate.sh"
SETTINGS="$SCRIPT_DIR/../settings.json"

t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=p GIT_AUTHOR_EMAIL=p@invalid \
  GIT_COMMITTER_NAME=p GIT_COMMITTER_EMAIL=p@invalid
fail=0
ok() { echo "ok:   $1"; }
bad() { echo "FAIL: $1"; fail=1; }

# meter JSON: publish JSON as usage.json on the bare repo's usage-meter branch (no JSON: a branch without it).
R=$t/gh.git
git init -q --bare "$R"
meter() {
  local tree
  if [ -n "$1" ]; then
    tree=$(printf '100644 blob %s\tusage.json\n' "$(printf '%s\n' "$1" | git -C "$R" hash-object -w --stdin)" | git -C "$R" mktree)
  else
    tree=$(git -C "$R" mktree </dev/null)
  fi
  git -C "$R" update-ref refs/heads/usage-meter "$(git -C "$R" commit-tree "$tree" -m meter)"
}
reading() { printf '{"as_of":%s,"verdict":"%s","week_pct":%s,"wind_down_pct":75}' $(($(date +%s) - $2)) "$1" "${3:-44}"; }

# Through git, as on the VM: a clone's origin carries the branch.
git init -q "$t/vm" && git -C "$t/vm" remote add origin "$R"
meter "$(reading go 60 46)"
out=$(cd "$t/vm" && "$GATE" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "go week=46%" <<<"$out" && ok "passes on a fresh go read through git" || bad "git go (rc $rc: $out)"
meter ""
out=$(cd "$t/vm" && "$GATE" 2>&1); rc=$?
[ $rc = 1 ] && grep -q "has no usage.json" <<<"$out" && ok "refuses a usage-meter branch with no usage.json" || bad "no usage.json (rc $rc: $out)"
# A real remote that lacks the branch, so the fetch fails on the refspec, not on a missing repo.
git init -q --bare "$t/none.git"
git init -q "$t/empty" && git -C "$t/empty" remote add origin "$t/none.git"
out=$(cd "$t/empty" && "$GATE" 2>&1); rc=$?
[ $rc = 1 ] && grep -q "no usage reading" <<<"$out" && ok "refuses when the branch is missing" || bad "missing branch (rc $rc: $out)"
# The fetch lands in the gate's own ref and leaves the checkout's FETCH_HEAD alone.
meter "$(reading go 60 46)"
rm -f "$t/vm/.git/FETCH_HEAD"
git -C "$t/vm" update-ref -d refs/cloud-gate/usage-meter 2>/dev/null
out=$(cd "$t/vm" && "$GATE" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "go week=46%" <<<"$out" && [ ! -e "$t/vm/.git/FETCH_HEAD" ] \
  && git -C "$t/vm" rev-parse -q --verify refs/cloud-gate/usage-meter >/dev/null \
  && ok "the fetch writes refs/cloud-gate/usage-meter, not FETCH_HEAD" || bad "fetch target (rc $rc: $out)"
# --session-start with no --file (the real VM call, an empty args array under set -u) passes a go.
out=$(cd "$t/vm" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start 2>&1); rc=$?
[ $rc = 0 ] && grep -q "cloud-gate: go week=46%" <<<"$out" && ! grep -q "USAGE GATE STOP" <<<"$out" \
  && ok "--session-start through git passes a go" || bad "session-start through git (rc $rc: $out)"
# A fetch that stalls stops within CLOUD_GATE_FETCH_S instead of hanging past the hook's timeout.
mkdir -p "$t/slowbin" && realgit=$(command -v git)
printf '#!/bin/bash\nfor a; do [ "$a" = fetch ] && exec sleep 30; done\nexec %q "$@"\n' "$realgit" >"$t/slowbin/git" && chmod +x "$t/slowbin/git"
git -C "$t/vm" update-ref -d refs/cloud-gate/usage-meter
s0=$(date +%s)
out=$(cd "$t/vm" && PATH="$t/slowbin:$PATH" CLOUD_GATE_FETCH_S=1 "$GATE" 2>&1); rc=$?
el=$(($(date +%s) - s0))
[ $rc = 1 ] && grep -q "timed out after 1 s" <<<"$out" && [ $el -lt 10 ] \
  && ok "a stalled fetch with nothing fetched before stops in time (${el} s)" || bad "stalled fetch (rc $rc, ${el} s: $out)"
# A stalled fetch after an earlier one judges the last reading fetched.
(cd "$t/vm" && "$GATE" >/dev/null 2>&1)
out=$(cd "$t/vm" && PATH="$t/slowbin:$PATH" CLOUD_GATE_FETCH_S=1 "$GATE" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "judging the last reading fetched" <<<"$out" && grep -q "go week=46%" <<<"$out" \
  && ok "a timed-out fetch judges the last reading fetched" || bad "timeout fallback (rc $rc: $out)"
# A timed-out fetch that left its ref lock names that lock, so the next fetch's failure has a visible cause.
lockf=$t/vm/.git/refs/cloud-gate/usage-meter.lock; : >"$lockf"
out=$(cd "$t/vm" && PATH="$t/slowbin:$PATH" CLOUD_GATE_FETCH_S=1 "$GATE" 2>&1); rc=$?; rm -f "$lockf"
[ $rc = 0 ] && grep -q "left a lock that blocks the next one, delete it: .*usage-meter.lock" <<<"$out" \
  && ok "a timed-out fetch names the lock it left" || bad "leftover lock (rc $rc: $out)"
# An outright fetch failure still refuses, with that earlier reading still in the ref.
mkdir -p "$t/failbin"
printf '#!/bin/bash\nfor a; do [ "$a" = fetch ] && exit 128; done\nexec %q "$@"\n' "$realgit" >"$t/failbin/git" && chmod +x "$t/failbin/git"
out=$(cd "$t/vm" && PATH="$t/failbin:$PATH" "$GATE" 2>&1); rc=$?
[ $rc = 1 ] && grep -q "git fetch origin usage-meter failed" <<<"$out" \
  && git -C "$t/vm" rev-parse -q --verify refs/cloud-gate/usage-meter >/dev/null \
  && ok "a fetch that fails outright refuses despite an earlier reading" || bad "outright failure (rc $rc: $out)"
# The age limits still judge the kept reading.
meter "$(reading go 8000 46)"
(cd "$t/vm" && "$GATE" >/dev/null 2>&1)
out=$(cd "$t/vm" && PATH="$t/slowbin:$PATH" CLOUD_GATE_FETCH_S=1 "$GATE" 2>&1); rc=$?
[ $rc = 1 ] && grep -q "judging the last reading fetched" <<<"$out" && grep -q "past the 120 min limit" <<<"$out" \
  && ok "a timed-out fetch refuses a kept reading over 2 h old" || bad "timeout fallback age (rc $rc: $out)"

# Staleness tiers (default 30 min / 2 h).
j=$t/u.json
tier() { reading "$1" "$2" >"$j"; "$GATE" --file "$j" 2>&1; }
out=$(tier go 60); rc=$?; [ $rc = 0 ] && ok "fresh go passes" || bad "fresh go (rc $rc: $out)"
out=$(tier stop 60); rc=$?; [ $rc = 1 ] && grep -q "the published verdict was stop (week=44% gate 75%" <<<"$out" && ok "fresh stop fails" || bad "fresh stop (rc $rc: $out)"
# The implementation class judges fresh-only: past the 30 min bound refuses whatever the verdict says.
out=$(tier go 3000); rc=$?; [ $rc = 1 ] && grep -q "past the 30 min implementation bound" <<<"$out" && ok "past 30 min refuses even on go (fresh-only)" || bad "stale go (rc $rc: $out)"
out=$(tier stop 3000); rc=$?; [ $rc = 1 ] && grep -q "past the 30 min implementation bound" <<<"$out" && ok "past 30 min refuses a stop the same way (staleness judged first)" || bad "stale stop (rc $rc: $out)"
out=$(tier go 8000); rc=$?; [ $rc = 1 ] && grep -q "past the 120 min limit" <<<"$out" && ok "over 2 h refuses even on go" || bad "over 2 h (rc $rc: $out)"
out=$(tier go -120); rc=$?; [ $rc = 0 ] && ok "a reading 2 min in the future (skew) passes" || bad "small skew (rc $rc: $out)"
out=$(tier go -86400); rc=$?; [ $rc = 1 ] && grep -q "in the future" <<<"$out" && ok "a reading a day in the future fails closed" || bad "future (rc $rc: $out)"
# Implementation re-derives the gate from the reading's own wind_down_pct: a go verdict can't wave a
# week through at or over that gate; a reading with no gate judges by the verdict alone.
printf '{"as_of":%s,"verdict":"go","week_pct":63,"wind_down_pct":61}' "$(($(date +%s) - 60))" >"$j"
out=$("$GATE" --file "$j" 2>&1); rc=$?
[ $rc = 1 ] && grep -q "week=63% at or over the published gate 61%" <<<"$out" && ok "a fresh go over the reading's own gate still refuses" || bad "impl gate seam (rc $rc: $out)"
# The published gate is inclusive (the code compares week >= wind): equality refuses, on the same
# "at or over" wording the comparison produces.
printf '{"as_of":%s,"verdict":"go","week_pct":61,"wind_down_pct":61}' "$(($(date +%s) - 60))" >"$j"
out=$("$GATE" --file "$j" 2>&1); rc=$?
[ $rc = 1 ] && grep -q "week=61% at or over the published gate 61%" <<<"$out" && ok "the published gate is inclusive: week == gate refuses" || bad "impl gate == (rc $rc: $out)"
printf '{"as_of":%s,"verdict":"go","week_pct":44,"wind_down_pct":75}' "$(($(date +%s) - 60))" >"$j"
out=$("$GATE" --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "go week=44%" <<<"$out" && ok "a fresh go under the reading's own gate passes" || bad "impl under gate (rc $rc: $out)"
printf '{"as_of":%s,"verdict":"go","week_pct":63,"wind_down_pct":null}' "$(($(date +%s) - 60))" >"$j"
out=$("$GATE" --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "go week=63%" <<<"$out" && ok "a reading with no gate judges by the verdict alone" || bad "impl null wind (rc $rc: $out)"
reading go 60 >"$j"; out=$("$GATE" --quiet --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && [ -z "$out" ] && ok "--quiet prints nothing on go" || bad "--quiet (rc $rc: $out)"
now=$(date +%s)
for r in junk null '[]' '{"as_of":Infinity,"verdict":"go","week_pct":4}' '{"as_of":true,"verdict":"go","week_pct":4}' \
  "{\"as_of\":$now,\"verdict\":\"go\"}" "{\"as_of\":$now,\"verdict\":\"go\",\"week_pct\":null}" \
  "{\"as_of\":$now,\"verdict\":\"maybe\",\"week_pct\":4}" '{"as_of":0,"verdict":"go","week_pct":4}' \
  '{"as_of":0.5,"verdict":"go","week_pct":4}' "{\"as_of\":$now,\"verdict\":\"go\",\"week_pct\":4,\"wind_down_pct\":NaN}" \
  "{\"as_of\":$now,\"verdict\":\"go\",\"week_pct\":4,\"wind_down_pct\":Infinity}" \
  "{\"as_of\":$now,\"verdict\":\"go\",\"week_pct\":4,\"wind_down_pct\":-10}" \
  "{\"as_of\":$now,\"verdict\":\"go\",\"week_pct\":4,\"wind_down_pct\":101}"; do
  printf '%s\n' "$r" >"$j"; out=$("$GATE" --file "$j" 2>&1); rc=$?
  # Fails for being bad, not by falling through to the staleness check.
  [ $rc = 1 ] && grep -qE "stop: the usage reading is (unreadable|malformed)" <<<"$out" && ! grep -q Traceback <<<"$out" \
    && ok "reading '$r' fails closed as bad" || bad "reading '$r' (rc $rc: $out)"
done
"$GATE" --bogus >/dev/null 2>&1; [ $? = 2 ] && ok "'--bogus' exits 2" || bad "usage error"
"$GATE" --file "" >/dev/null 2>&1; [ $? = 2 ] && ok "--file '' exits 2" || bad "empty --file"
CLOUD_GATE_WARN_S=x "$GATE" --file "$j" >/dev/null 2>&1; [ $? = 2 ] && ok "a non-integer CLOUD_GATE_WARN_S exits 2" || bad "warn validation"
CLOUD_GATE_MAX_S=x "$GATE" --file "$j" >/dev/null 2>&1; [ $? = 2 ] && ok "a non-integer CLOUD_GATE_MAX_S exits 2" || bad "max validation"
CLOUD_GATE_WARN_S=9000 "$GATE" --file "$j" >/dev/null 2>&1; [ $? = 2 ] && ok "CLOUD_GATE_WARN_S above CLOUD_GATE_MAX_S exits 2" || bad "warn > max"
CLOUD_GATE_WARN_S= "$GATE" --file "$j" >/dev/null 2>&1; [ $? = 2 ] && ok "an empty CLOUD_GATE_WARN_S exits 2" || bad "empty warn"
for v in 0 00 41 '' x; do
  CLOUD_GATE_FETCH_S=$v "$GATE" --file "$j" >/dev/null 2>&1; rc=$?
  [ $rc = 2 ] && ok "CLOUD_GATE_FETCH_S='$v' exits 2" || bad "CLOUD_GATE_FETCH_S='$v' (rc $rc)"
done
# The vendored body still matches the checksum its header records (an edit here without the source is drift).
# The hash covers every line after the checksum line, and every line up to it must be a comment.
want=$(sed -n 's/^# body-sha256: \([0-9a-f]\{16\}\).*/\1/p' "$GATE")
got=$(sed '1,/^# body-sha256:/d' "$GATE" | sha256sum | cut -c1-16)
code_in_header=$(sed -n '1,/^# body-sha256:/p' "$GATE" | grep -cv '^#')
[ -n "$want" ] && [ "$want" = "$got" ] && [ "$code_in_header" = 0 ] && ok "the body matches its header checksum" \
  || bad "body checksum (header '$want', body '$got', non-comment header lines $code_in_header)"

# --session-start: silent off the VM, an instruction on stop on the VM, exit 0 either way.
# Rows run from the repo checkout pass --class implementation explicitly: on a cloud VM the checkout is
# the cloud-test/* run branch, so --session-start would resolve test-only (deck-platform TASK-1157).
reading stop 60 >"$j"
out=$(env -u CLAUDE_CODE_REMOTE "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && [ -z "$out" ] && ok "--session-start is silent without CLAUDE_CODE_REMOTE" || bad "session-start local (rc $rc: $out)"
out=$(CLAUDE_CODE_REMOTE=true "$GATE" --session-start --class implementation --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ok "--session-start on the VM tells a stopped session not to start" || bad "session-start remote stop (rc $rc: $out)"
# The hook input's source: a continuing session (compact, resume) is not judged; a startup, a clear (a
# clear starts a new unit), an unknown source or unreadable input is (fail closed).
for src in compact resume; do
  out=$(printf '{"hook_event_name":"SessionStart","source":"%s"}' "$src" | CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
  [ $rc = 0 ] && [ -z "$out" ] && ok "--session-start skips a '$src' session" || bad "session-start source $src (rc $rc: $out)"
done
for src in clear; do
  out=$(printf '{"hook_event_name":"SessionStart","source":"%s"}' "$src" | CLAUDE_CODE_REMOTE=true "$GATE" --session-start --class implementation --file "$j" 2>&1); rc=$?
  [ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ok "--session-start judges a '$src' session (a clear starts a new unit)" || bad "session-start source $src (rc $rc: $out)"
done
for in_ in '{"source":"startup"}' '{"source":"something-new"}' '{"source":7}' 'not json' ''; do
  out=$(printf '%s' "$in_" | CLAUDE_CODE_REMOTE=true "$GATE" --session-start --class implementation --file "$j" 2>&1); rc=$?
  [ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ok "--session-start judges hook input '$in_'" || bad "session-start input '$in_' (rc $rc: $out)"
done
reading go 60 >"$j"
out=$(CLAUDE_CODE_REMOTE=true "$GATE" --session-start --class implementation --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "cloud-gate: go" <<<"$out" && ! grep -q "USAGE GATE STOP" <<<"$out" && ok "--session-start on the VM passes a go quietly" || bad "session-start remote go (rc $rc: $out)"
out=$(CLAUDE_CODE_REMOTE=true CLOUD_GATE_WARN_S=x "$GATE" --session-start --class implementation --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ok "--session-start exits 0 and stops the session on a bad setting" || bad "session-start bad env (rc $rc: $out)"
cp "$GATE" "$t/cg-noexec" && chmod 644 "$t/cg-noexec"
out=$(CLAUDE_CODE_REMOTE=true bash "$t/cg-noexec" --session-start --class implementation --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "cloud-gate: go" <<<"$out" && ! grep -q "USAGE GATE STOP" <<<"$out" \
  && ok "--session-start works from a copy without the exec bit (the hook runs bash FILE)" || bad "session-start noexec (rc $rc: $out)"

# The gate has no SessionStart registration of its own: cloud-guard.sh runs it per session and passes --class from
# the launch prompt. A registration here would judge every launch as implementation, before the class is known.
python3 -I -c '
import json, sys
for group in json.load(open(sys.argv[1]))["hooks"]["SessionStart"]:
    for h in group["hooks"]:
        if "cloud-gate" in h["command"]:
            sys.exit(1)
' "$SETTINGS" && ok "settings.json SessionStart has no cloud-gate command (cloud-guard runs the gate)" || bad "settings.json SessionStart carries a cloud-gate command"

# --class: usage errors, then test-only (the cloud-test exemption). test-only judges week_pct against the week hard
# stop (CLOUD_GATE_WEEK_STOP, else 98 or the reading's stop_pct when that is higher, at most 99): never the reading's
# verdict, and never a stop_pct under 98 (the posture soft stop).
# The age tiers and the malformed-reading checks still apply.
"$GATE" --class bogus >/dev/null 2>&1; [ $? = 2 ] && ok "an unknown --class exits 2" || bad "unknown class"
"$GATE" --class >/dev/null 2>&1; [ $? = 2 ] && ok "--class with no value exits 2" || bad "class no value"
tce() { # ENV AGE VERDICT WEEK EXTRA_JSON -> cloud-gate --file j --class test-only
  local envv=$1 age=$2 verdict=$3 week=$4 extra=$5
  printf '{"as_of":%s,"verdict":"%s","week_pct":%s,"wind_down_pct":75%s}\n' \
    "$(($(date +%s) - age))" "$verdict" "$week" "$extra" >"$j"
  env "$envv" "$GATE" --file "$j" --class test-only 2>&1
}
out=$(tce X=1 60 stop 90 ''); rc=$?; [ $rc = 0 ] && grep -q "go week=90% stop 98%, test-only" <<<"$out" \
  && ok "test-only passes at week 90 on the default stop (98) despite a stop verdict" || bad "test-only 90 (rc $rc: $out)"
out=$(tce X=1 60 stop 99 ''); rc=$?; [ $rc = 1 ] && grep -q "stop: week=99% stop 98%, test-only" <<<"$out" \
  && ok "test-only refuses at week 99" || bad "test-only 99 (rc $rc: $out)"
out=$(tce X=1 60 go 99 ''); rc=$?; [ $rc = 1 ] && grep -q "stop: week=99% stop 98%, test-only" <<<"$out" \
  && ok "test-only refuses over the stop even on a go verdict" || bad "test-only go 99 (rc $rc: $out)"
out=$(tce X=1 60 stop 95 ',"stop_pct":90'); rc=$?; [ $rc = 0 ] && grep -q "go week=95% stop 98%, test-only" <<<"$out" \
  && ok "a real reading's soft stop_pct (90) does not judge test-only (the hard stop 98 does)" || bad "reading soft stop ignored (rc $rc: $out)"
out=$(tce X=1 60 stop 90 ',"stop_pct":95'); rc=$?; [ $rc = 0 ] && grep -q "go week=90% stop 98%, test-only" <<<"$out" \
  && ok "a reading carrying stop_pct still judges 98" || bad "reading stop_pct fig (rc $rc: $out)"
# TASK-1073 reverses F3's upper half: a raised stop (a banked reset, 99) carries test-only with it, never past 99.
out=$(tce X=1 60 stop 98 ',"stop_pct":99'); rc=$?; [ $rc = 0 ] && grep -q "go week=98% stop 99%, test-only" <<<"$out" \
  && ok "a raised stop_pct (99) raises test-only: week 98 passes" || bad "stop_pct 99 pass side (rc $rc: $out)"
out=$(tce X=1 60 go 99 ',"stop_pct":99'); rc=$?; [ $rc = 1 ] && grep -q "stop: week=99% stop 99%, test-only" <<<"$out" \
  && ok "with stop_pct 99, week 99 refuses" || bad "stop_pct 99 refuse side (rc $rc: $out)"
out=$(tce X=1 60 go 99 ',"stop_pct":100'); rc=$?; [ $rc = 1 ] && grep -q "stop: week=99% stop 99%, test-only" <<<"$out" \
  && ok "a stop_pct of 100 is held at 99" || bad "stop_pct 100 (rc $rc: $out)"
out=$(tce X=1 60 stop 98 ',"stop_pct":80'); rc=$?; [ $rc = 1 ] && grep -q "stop: week=98% stop 98%, test-only" <<<"$out" \
  && ok "a stop_pct of 80 leaves the stop at 98: week 98 refuses" || bad "stop_pct 80 refuse side (rc $rc: $out)"
out=$(tce X=1 60 stop 97 ',"stop_pct":80'); rc=$?; [ $rc = 0 ] && grep -q "go week=97% stop 98%, test-only" <<<"$out" \
  && ok "a stop_pct of 80 leaves the stop at 98: week 97 passes" || bad "stop_pct 80 pass side (rc $rc: $out)"
out=$(tce CLOUD_GATE_WEEK_STOP=85 60 stop 90 ''); rc=$?; [ $rc = 1 ] && grep -q "stop: week=90% stop 85%, test-only" <<<"$out" \
  && ok "CLOUD_GATE_WEEK_STOP overrides the default (refuse side)" || bad "seam 85 (rc $rc: $out)"
out=$(tce CLOUD_GATE_WEEK_STOP=95 60 stop 90 ''); rc=$?; [ $rc = 0 ] && grep -q "go week=90% stop 95%" <<<"$out" \
  && ok "CLOUD_GATE_WEEK_STOP overrides the default (pass side)" || bad "seam 95 (rc $rc: $out)"
out=$(tce CLOUD_GATE_WEEK_STOP=85 60 stop 90 ',"stop_pct":95'); rc=$?; [ $rc = 1 ] && grep -q "stop: week=90% stop 85%, test-only" <<<"$out" \
  && ok "the seam overrides a reading that carries stop_pct (tighten)" || bad "seam-over-reading tighten (rc $rc: $out)"
out=$(tce CLOUD_GATE_WEEK_STOP=99 60 stop 90 ',"stop_pct":80'); rc=$?; [ $rc = 0 ] && grep -q "go week=90% stop 99%, test-only" <<<"$out" \
  && ok "the seam overrides a reading that carries stop_pct (loosen)" || bad "seam-over-reading loosen (rc $rc: $out)"
out=$(tce X=1 60 stop 98 ''); rc=$?; [ $rc = 1 ] && grep -q "stop: week=98% stop 98%, test-only" <<<"$out" \
  && ok "the boundary is inclusive: week == stop refuses" || bad "boundary == (rc $rc: $out)"
out=$(tce X=1 3000 stop 90 ''); rc=$?; [ $rc = 0 ] && grep -q "meter stale" <<<"$out" \
  && ok "test-only's warn band passes under the stop despite a stop verdict" || bad "test-only stale 90 (rc $rc: $out)"
# The stale pass under the stop is a WARNING, not a judged stop: pin the warning prefix and the
# go (stale) line, so a regression to a stop exit or a stop-shaped message reddens this case.
out=$(tce X=1 3000 stop 90 ''); rc=$?; [ $rc = 0 ] && grep -q "warning: meter stale since" <<<"$out" && grep -q "go (stale)" <<<"$out" \
  && ok "test-only: stale + STOP verdict + week under the stop warns and passes (no failure)" || bad "test-only stale warn not failure (rc $rc: $out)"
out=$(tce X=1 3000 stop 99 ''); rc=$?; [ $rc = 1 ] && grep -q "is at or over the test-only stop 98%" <<<"$out" \
  && ok "test-only's warn band refuses over the stop" || bad "test-only stale 99 (rc $rc: $out)"
out=$(tce X=1 8000 stop 90 ''); rc=$?; [ $rc = 1 ] && grep -q "past the 120 min limit" <<<"$out" \
  && ok "test-only keeps the 2 h staleness tier" || bad "test-only 2h (rc $rc: $out)"
for v in x 0 100; do
  out=$(CLOUD_GATE_WEEK_STOP=$v "$GATE" --file "$j" --class test-only 2>&1); rc=$?
  [ $rc = 2 ] && ok "CLOUD_GATE_WEEK_STOP='$v' exits 2 under test-only" || bad "week stop seam '$v' (rc $rc: $out)"
done

# A malformed stop_pct refuses either class (the validation runs before the class branch).
for cls in test-only implementation; do
  for sp in '"x"' 150; do
    printf '{"as_of":%s,"verdict":"go","week_pct":40,"wind_down_pct":75,"stop_pct":%s}\n' "$(($(date +%s) - 60))" "$sp" >"$j"
    out=$("$GATE" --file "$j" --class "$cls" 2>&1); rc=$?
    [ $rc = 1 ] && grep -q "malformed" <<<"$out" && ok "stop_pct $sp fails closed as malformed under $cls" || bad "stop_pct $sp $cls (rc $rc: $out)"
  done
done
# --session-start --class test-only judges test-only: week 90 on a stop verdict passes with no STOP instruction.
reading stop 60 90 >"$j"
out=$(CLAUDE_CODE_REMOTE=true "$GATE" --session-start --class test-only --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "cloud-gate: go week=90% stop 98%, test-only" <<<"$out" && ! grep -q "USAGE GATE STOP" <<<"$out" \
  && ok "--session-start --class test-only passes week 90 on a stop verdict, no STOP" || bad "session-start test-only (rc $rc: $out)"
out=$(cd "$t/vm" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ok "--session-start on the default class still stops week 90 on a stop verdict" || bad "session-start default (rc $rc: $out)"

# --session-start launch-class resolution when --class is omitted (deck-platform TASK-1157):
# a cloud-test/* branch or a refs/heads/cloud-test/base-<sha10> ref on origin resolves test-only;
# ordinary branches, plain detached heads, failed lookups and explicit --class implementation stay implementation.
res_orig=$t/res-origin.git
git init -q --bare "$res_orig"
git init -q "$t/res-clone" && git -C "$t/res-clone" remote add origin "$res_orig"
(cd "$t/res-clone" && echo x >pad.txt && git add pad.txt && git commit -qm pad)
res_sha10=$(git -C "$t/res-clone" rev-parse --short=10 HEAD)
reading stop 60 80 >"$j"
# Plain branch, no base ref -> implementation stop.
out=$(cd "$t/res-clone" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ! grep -q "session-start:" <<<"$out" \
  && ok "--session-start on ordinary branch without base ref judges implementation" || bad "res plain branch (rc $rc: $out)"
# cloud-test/* branch -> resolves test-only and passes week 80.
git -C "$t/res-clone" checkout -q -b cloud-test/probe-run
out=$(cd "$t/res-clone" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "cloud-gate: session-start: cloud-test/\* branch cloud-test/probe-run: judged --class test-only" <<<"$out" \
  && grep -q "cloud-gate: go week=80% stop 98%, test-only" <<<"$out" && ! grep -q "USAGE GATE STOP" <<<"$out" \
  && ok "--session-start on cloud-test/* branch resolves test-only" || bad "res cloud-test branch (rc $rc: $out)"
# Detached HEAD with no base ref -> implementation stop.
git -C "$t/res-clone" checkout -q --detach HEAD
out=$(cd "$t/res-clone" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ! grep -q "session-start:" <<<"$out" \
  && ok "--session-start on detached HEAD without base ref judges implementation" || bad "res detached no-ref (rc $rc: $out)"
# Detached HEAD with refs/heads/cloud-test/base-<sha10> on origin -> resolves test-only and passes week 80.
git -C "$t/res-clone" push -q origin "HEAD:refs/heads/cloud-test/base-$res_sha10"
out=$(cd "$t/res-clone" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "cloud-gate: session-start: cloud-test run (refs/heads/cloud-test/base-$res_sha10 on origin): judged --class test-only" <<<"$out" \
  && grep -q "cloud-gate: go week=80% stop 98%, test-only" <<<"$out" && ! grep -q "USAGE GATE STOP" <<<"$out" \
  && ok "--session-start on detached HEAD with base ref resolves test-only" || bad "res detached base-ref (rc $rc: $out)"
# Resolved test-only still stops at the week hard stop (98).
reading stop 60 98 >"$j"
out=$(cd "$t/res-clone" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "cloud-gate: session-start: cloud-test run (refs/heads/cloud-test/base-$res_sha10 on origin): judged --class test-only" <<<"$out" \
  && grep -q "cloud-gate: stop: week=98% stop 98%, test-only" <<<"$out" && grep -q "USAGE GATE STOP" <<<"$out" \
  && ok "--session-start resolved test-only still stops at week 98" || bad "res detached stop 98 (rc $rc: $out)"
# Explicit --class implementation wins over base ref.
reading stop 60 80 >"$j"
out=$(cd "$t/res-clone" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --class implementation --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ! grep -q "session-start:" <<<"$out" && ! grep -q "test-only" <<<"$out" \
  && ok "--session-start explicit --class implementation wins over base ref" || bad "res explicit impl (rc $rc: $out)"
# Failed ls-remote lookup (missing origin) fails closed to implementation.
git -C "$t/res-clone" remote set-url origin "$t/gone.git"
out=$(cd "$t/res-clone" && CLAUDE_CODE_REMOTE=true "$GATE" --session-start --file "$j" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "USAGE GATE STOP" <<<"$out" && ! grep -q "session-start:" <<<"$out" && ! grep -q "test-only" <<<"$out" \
  && ok "--session-start failed lookup fails closed to implementation" || bad "res failed lookup (rc $rc: $out)"

# The week-stop seam is validated before the class branch: empty exits 2 under test-only, and a bad value
# exits 2 under the default class too.
out=$(CLOUD_GATE_WEEK_STOP= "$GATE" --file "$j" --class test-only 2>&1); rc=$?
[ $rc = 2 ] && ok "an empty CLOUD_GATE_WEEK_STOP exits 2 under test-only" || bad "empty week stop (rc $rc: $out)"
out=$(CLOUD_GATE_WEEK_STOP=x "$GATE" --file "$j" 2>&1); rc=$?
[ $rc = 2 ] && grep -q "must be an integer" <<<"$out" && ok "CLOUD_GATE_WEEK_STOP=x exits 2 under the default class too" || bad "week stop x default (rc $rc: $out)"

[ $fail = 0 ] && echo "cloud-gate.probe: all passed" || echo "cloud-gate.probe: FAILURES"
exit $fail
