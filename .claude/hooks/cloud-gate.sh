#!/usr/bin/env bash
# cloud-gate: the cloud session's `claude-usage --ok`. A Claude Code cloud VM has no usage meter and can fetch only
# this repo, so the owner's machine publishes its plan usage reading to this repo's `usage-meter` branch (an orphan
# branch holding one usage.json; publisher: bin/usage-publish in lbds137/deck-platform, every 10 min) and this
# script judges that reading by age:
#   under 30 min old   judged, by class (below);
#   30 min to 2 h      test-only: warn "meter stale since HH:MM", fail only if the week is at or over the
#                      test-only stop (the verdict never judges this class);
#                      implementation: refuse — the reserve moves under the meter (TASK-514);
#   over 2 h, missing  refuse (fail closed); so does a reading dated more than 5 min in the future.
# Age is measured from the reading's as_of (when the meter was read), not the commit time.
# A usage fetch that times out is judged on the last reading fetched, under the same age limits; any other fetch
# failure refuses (both cases: cloud-gate.probe.sh).
# --class implementation (the default) judges the published verdict on a fresh reading, re-deriving the
# week gate from the reading's own wind_down_pct; --class test-only judges week_pct against
# the week hard stop (CLOUD_GATE_WEEK_STOP, else 98 or the reading's stop_pct when that is higher, never above 99).
# cloud-guard.sh beside this script runs the gate per session.
# A malformed CLOUD_GATE_WEEK_STOP or reading stop_pct refuses either class (fail closed). This repo registers no
# SessionStart line for this script: it runs only through cloud-guard.sh.
# Role on this repo: the judge, not the first gate. Deck-side cloud-launch gates every launch and pins this body's
# digest; on the VM, cloud-guard.sh enforces this gate's verdict by denying every tool call of a refused session,
# and passes --class from the launch prompt's `Launch class:` line.
# VENDORED: the body below the header matches deck-platform's bin/cloud-gate; change it there first.
# Task ids in the body are deck-platform's, not this repo's.
# body-sha256: 11841805391ef023 (first 16 hex of sha256 over every line after this one; deck-platform's tests/usage-meter.probe.sh and this repo's cloud-gate.probe.sh check it)
set -u

usage() {
	cat <<'EOF'
usage: cloud-gate [--file PATH] [--class implementation|test-only] [--quiet] [--session-start]
  Exit 0 go, 1 stop (over the gate, stale past its class's age tier, no reading or a malformed one), 2 usage
  error: the same exits as claude-usage --ok.
  --file PATH  judge this usage.json instead of fetching origin's usage-meter branch (tests, local checks).
  --class      the launch class being judged (default implementation). implementation: judges the same reserve
               as claude-usage --ok — the verdict and week_pct against the reading's wind_down_pct — on a
               reading up to 30 min old; an older one refuses, because the reserve moves under the meter
               (TASK-514). test-only: judges week_pct against the week hard stop (see CLOUD_GATE_WEEK_STOP
               below) — fresh, the verdict is ignored (it is the implementation class's own judgment);
               week at or over the stop refuses at either age. The age tiers and the malformed-reading
               checks still apply to both.
  --quiet      no stdout on pass.
  --session-start  the repo SessionStart hook: does nothing unless CLAUDE_CODE_REMOTE=true, or when the hook input
               on stdin names a continuing session (source compact or resume); otherwise it resolves the class
               when none was passed (--class wins): a cloud-test/* branch, or a HEAD sha with a
               refs/heads/cloud-test/base-<sha10> ref on origin, judges test-only; anything else, including a
               failed or timed-out lookup, judges implementation. Then it runs the gate and prints its line,
               plus on stop an instruction to start no work; always exits 0. /clear starts a new unit and is
               judged.
  CLOUD_GATE_WARN_S (default 1800) and CLOUD_GATE_MAX_S (default 7200) move the two age tiers; WARN may not
  exceed MAX. CLOUD_GATE_FETCH_S (default 20, 1 to 40) bounds the git fetch: after a time-out the last reading
  fetched is judged by its own age, and with none the gate stops.
  CLOUD_GATE_WEEK_STOP (integer 1-99) overrides the week hard stop judged by --class test-only; without
  it 98 judges, or the reading's stop_pct when that is higher (at most 99). A stop_pct under 98 (the
  posture soft stop) never judges test-only.
EOF
}

file=
quiet=0
hook=0
class=implementation
class_set=0
while [ $# -gt 0 ]; do
	case $1 in
	-h | --help) usage; exit 0 ;;
	--file) [ $# -ge 2 ] && [ -n "$2" ] || { usage >&2; exit 2; }; file=$2; shift ;;
	--class)
		[ $# -ge 2 ] && [ -n "$2" ] || { usage >&2; exit 2; }
		case $2 in
		implementation | test-only) class=$2; class_set=1 ;;
		*) echo "cloud-gate: --class must be implementation or test-only, got '$2'" >&2; exit 2 ;;
		esac
		shift ;;
	--quiet) quiet=1 ;;
	--session-start) hook=1 ;;
	*) echo "cloud-gate: unknown argument $1" >&2; usage >&2; exit 2 ;;
	esac
	shift
done

# Before any validation, so the hook exits 0 whatever goes wrong below.
if [ $hook -eq 1 ]; then
	[ "${CLAUDE_CODE_REMOTE:-}" = true ] || exit 0
	# The gate refuses new units; a unit already running carries on past the wind-down line. So a session that
	# continues (compact, resume, read from the hook input's `source`) is not judged: a STOP after a mid-unit
	# compaction would throw away paid-for work. /clear drops the unit, so it is judged like any other new
	# unit (TASK-514, seyag #462 finding 3). Any other source, or none, is judged as a startup (fail closed).
	src=
	if [ ! -t 0 ]; then
		input=$(timeout 2 head -c 65536 2>/dev/null)
		src=$(python3 -I -c 'import json, sys
try:
    s = json.loads(sys.argv[1]).get("source")
except Exception:
    s = None
print(s if isinstance(s, str) else "")' "$input" 2>/dev/null)
	fi
	case $src in compact | resume) exit 0 ;; esac
	# A launched test run's VM session is detached at the launcher's ref (bin/cloud-launch seeds
	# `claude --ref SHA`), so the branch it was launched from is not visible. When the caller gave no
	# --class, resolve it: first a cloud-test/* branch name, then the base ref bin/cloud-test pushes for
	# the HEAD sha (a detached head has none of its own). Anything else — an empty sha, a failed or
	# timed-out lookup — stays implementation, judged as before. The note prints whether the gate then
	# passes or stops; the hook still exits 0 either way.
	if [ $class_set -eq 0 ]; then
		br=$(git branch --show-current 2>/dev/null)
		case $br in
		cloud-test/*)
			class=test-only
			printf 'cloud-gate: session-start: cloud-test/* branch %s: judged --class test-only\n' "$br" ;;
		*)
			sha10=$(git rev-parse --short=10 HEAD 2>/dev/null)
			if [ -n "$sha10" ]; then
				hit=$(GIT_TERMINAL_PROMPT=0 timeout 5 git ls-remote -q origin "refs/heads/cloud-test/base-$sha10" 2>/dev/null)
				if [ -n "$hit" ]; then
					class=test-only
					printf 'cloud-gate: session-start: cloud-test run (refs/heads/cloud-test/base-%s on origin): judged --class test-only\n' "$sha10"
				fi
			fi ;;
		esac
	fi
	args=(--class "$class")
	[ -n "$file" ] && args+=(--file "$file")
	line=$(bash "$0" ${args[@]+"${args[@]}"} 2>&1 </dev/null)
	rc=$?
	printf '%s\n' "$line"
	if [ $rc -ne 0 ]; then
		printf '%s\n' "USAGE GATE STOP: the Claude plan usage gate refuses new work. Do not start the task or any other work." \
			"Tell the user the cloud usage gate refused, quoting the cloud-gate line above; in a dispatched unit, also write" \
			"that to /tmp/report.md and print it. Push nothing, and end."
	fi
	exit 0
fi

# `-`, not `:-`: a variable set to empty is a usage error, not the default.
warn=${CLOUD_GATE_WARN_S-1800}
max=${CLOUD_GATE_MAX_S-7200}
case "$warn" in '' | *[!0-9]*) echo "cloud-gate: CLOUD_GATE_WARN_S must be an integer" >&2; exit 2 ;; esac
case "$max" in '' | *[!0-9]*) echo "cloud-gate: CLOUD_GATE_MAX_S must be an integer" >&2; exit 2 ;; esac
[ "$warn" -le "$max" ] || { echo "cloud-gate: CLOUD_GATE_WARN_S ($warn) must not exceed CLOUD_GATE_MAX_S ($max)" >&2; exit 2; }
# 1 to 40 s: with the 5 s kill grace below, the worst case is 45 s — inside cloud-guard's own gate budget
# (CLOUD_GUARD_GATE_S, default 60 s) and every hook timeout around it, so a stalled fetch ends here (on the last
# reading fetched, else a stop) instead of stalling session start or the launch for minutes. `00` and other zero
# spellings are refused, since `timeout 0` means no timeout at all.
fetch_s=${CLOUD_GATE_FETCH_S-20}
case "$fetch_s" in [1-9] | [1-3][0-9] | 40) ;; *) echo "cloud-gate: CLOUD_GATE_FETCH_S must be 1 to 40 (seconds)" >&2; exit 2 ;; esac
# The week hard stop for --class test-only (see the header): the seam, when set, overrides; unset stays
# empty (no validation), and the judge below takes 98 or the reading's higher stop.
week_stop=${CLOUD_GATE_WEEK_STOP-}
if [ -n "${CLOUD_GATE_WEEK_STOP+x}" ]; then
	case "$week_stop" in '' | *[!0-9]*) echo "cloud-gate: CLOUD_GATE_WEEK_STOP must be an integer" >&2; exit 2 ;; esac
	[ "$week_stop" -ge 1 ] && [ "$week_stop" -le 99 ] || { echo "cloud-gate: CLOUD_GATE_WEEK_STOP ($week_stop) must be 1 to 99" >&2; exit 2; }
fi

if [ -n "$file" ]; then
	reading=$(cat -- "$file" 2>&1) || { echo "cloud-gate: stop: cannot read $file"; exit 1; }
else
	# Bounded, so a stalled fetch ends here instead of outliving the hook's timeout (that would start the session
	# with no verdict). Into a ref of its own, so the checkout's FETCH_HEAD is never touched.
	ref=refs/cloud-gate/usage-meter
	err=$(GIT_TERMINAL_PROMPT=0 timeout -k 5 "$fetch_s" git fetch -q --no-write-fetch-head origin "+refs/heads/usage-meter:$ref" 2>&1)
	frc=$?
	kept=
	if [ $frc -ne 0 ]; then
		# 124: TERM on time; 137: KILL after the grace, for a fetch that ignored TERM.
		case $frc in 124 | 137)
			err="timed out after $fetch_s s"
			# A killed fetch can leave its lock on the ref, and every later fetch then fails on it.
			lock=$(git rev-parse --git-path "$ref.lock" 2>/dev/null)
			[ -n "$lock" ] && [ -e "$lock" ] && err="$err and left a lock that blocks the next one, delete it: $lock" ;;
		esac
		# A slow machine is not a missing reading: after a time-out the last one fetched is judged instead. Its
		# as_of still says how old it is, so the age limits below decide whether it may be used.
		case $frc in
		124 | 137) git rev-parse -q --verify "$ref^{commit}" >/dev/null 2>&1 && kept=1 ;;
		esac
		if [ -z "$kept" ]; then
			echo "cloud-gate: stop: no usage reading (git fetch origin usage-meter failed: $(printf '%s' "$err" | sed -E 's#//[^@/]*@#//***@#g' | head -c 200))"
			exit 1
		fi
		echo "cloud-gate: note: the usage fetch $err; judging the last reading fetched" >&2
	fi
	reading=$(git show "$ref:usage.json" 2>/dev/null) || { echo "cloud-gate: stop: usage-meter has no usage.json"; exit 1; }
fi

python3 -I - "$reading" "$(date +%s)" "$warn" "$max" "$quiet" "$class" "$week_stop" <<'PY'
import json, sys, time
raw, now, warn, mx, quiet, cls, week_stop = (
    sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5] == "1",
    sys.argv[6], int(sys.argv[7]) if sys.argv[7] else None)
SKEW = 300
def out(rc, msg):
    if rc or not quiet:
        print("cloud-gate: " + msg)
    sys.exit(rc)
def num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)
try:
    r = json.loads(raw)
except ValueError:
    out(1, "stop: the usage reading is unreadable")
if not isinstance(r, dict):
    out(1, "stop: the usage reading is malformed")
as_of, verdict, week, wind = r.get("as_of"), r.get("verdict"), r.get("week_pct"), r.get("wind_down_pct")
if (verdict not in ("go", "stop") or not num(as_of) or not 1 <= as_of < 1e11
        or not num(week) or not 0 <= week <= 100
        or (wind is not None and (not num(wind) or not 0 <= wind <= 100))):
    out(1, "stop: the usage reading is malformed")
as_of = int(as_of)
age = now - as_of
since = time.strftime("%H:%M %Z", time.localtime(as_of))
# stop_pct: the machine's week stop published with the reading; null in a reading whose posture line did
# not parse. test-only judges week_pct against CLOUD_GATE_WEEK_STOP (the seam, when set), else 98 or this
# field when it is higher, at most 99 — never a lower one (the posture soft stop, 80 on a standing week)
# and never the verdict, which is the implementation class's own judgment (the wind-down tiers); importing
# either of those would hollow the exemption (every fresh reading at week >= wind-down is stop).
rsp = r.get("stop_pct")
if rsp is not None and (not num(rsp) or not 0 <= rsp <= 100):
    out(1, "stop: the usage reading is malformed")
if cls == "test-only":
    eff = week_stop if week_stop is not None else min(99, max(98, int(rsp or 0)))
    fig = f"week={week}% stop {eff}%, test-only"
else:
    fig = f"week={week}%" + (f" gate {wind}%" if wind is not None else "")
if age < -SKEW:
    out(1, f"stop: the usage reading is dated {-age // 60} min in the future ({since}); clock skew or a bad reading")
age = max(age, 0)
if age > mx:
    out(1, f"stop: meter stale since {since} ({age // 60} min, past the {mx // 60} min limit); {fig} not trusted")
if cls == "test-only":
    over = week >= eff
    if age > warn:
        if over:
            out(1, f"stop: meter stale since {since} ({age // 60} min) and week={week}% is at or over the test-only stop {eff}% ({fig})")
        print(f"cloud-gate: warning: meter stale since {since} ({age // 60} min); week under the test-only stop ({fig})", file=sys.stderr)
        out(0, f"go (stale) {fig}")
    if over:
        out(1, f"stop: {fig} (reading {age // 60} min old)")
    out(0, f"go {fig} (reading {age // 60} min old)")
# implementation (TASK-514): the reserve is judged live locally and moves under the meter (the pace line
# steps, a raise collapses on a stale meter reading), so only a fresh reading
# judges it: past the warn tier the gate stops instead of passing on a stale go, and the week judgment is
# re-derived from the reading's own wind_down_pct — the same gate the publisher's verdict was judged by —
# so a verdict contradicting its own published gate cannot pass. The published judgment is the plain
# reserve; a week-exempt role's raise rides only that role's own gate, never this path.
if age > warn:
    out(1, f"stop: meter stale since {since} ({age // 60} min, past the {warn // 60} min implementation bound); {fig} not trusted")
if verdict == "stop":
    out(1, f"stop: the published verdict was stop ({fig}; reading {age // 60} min old)")
if wind is not None and week >= wind:
    out(1, f"stop: week={week}% at or over the published gate {wind}% (reading {age // 60} min old)")
out(0, f"go {fig} (reading {age // 60} min old)")
PY
