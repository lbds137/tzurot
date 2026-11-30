#!/usr/bin/env bash
# cloud-guard: the in-session hard block for cloud units (TASK-383 L3; design: gate-fix-design.md §3).
# A cloud session starts DENIED: every tool call is refused until this guard itself has run the usage gate
# (cloud-gate or cloud-gate.sh, beside this script) for the session and recorded an allow. The decision is made by the hook,
# never by the model, so there is no marker the model could write or delete to unlock it, and no tool runs
# before the decision (the tools that could write one are the ones being denied).
#
# Registered in .claude/settings.json (PreToolUse matcher "*", onFailure "block"; UserPromptSubmit;
# SessionStart). Every error path and every deny here exits 2, so a broken guard blocks rather
# than lets the call through; the settings command adds the same for a missing script.
set -u

usage() {
	cat <<'EOF'
usage: cloud-guard --pre-tool-use | --user-prompt-submit | --session-start | --status
  Hook modes read the hook input JSON on stdin and do nothing unless CLAUDE_CODE_REMOTE=true.
  --pre-tool-use        deny the call until the session's usage decision is allow; the first call makes the
                        decision (cloud-gate --class CLASS), recorded per session_id, so later calls reuse it.
  --user-prompt-submit  record the launch class from a line `Launch class: test-only|implementation` in the
                        prompt (first prompt only; no line = implementation, the strict class). Never blocks.
  --session-start       a continuing session (source compact, resume or clear) with no decision on this VM is
                        recorded allow: a unit already running carries on past the wind-down line. A record that
                        exists (a deny included) stands.
  --status              print the decision record touched in the last CLOUD_GUARD_FRESH_S (default 60) seconds
                        (every allowed tool call touches its record, so this is the calling session's); exit 0 if
                        it is allow, 1 otherwise (deny, none, or stale). The launcher prompt runs this so a session
                        booted on a tree without the guard registered takes the stop protocol.
  CLOUD_GUARD_STATE (default /tmp/cloud-guard) holds the records. CLOUD_GUARD_GATE_S (default 60) bounds the
  gate run (a timeout is a deny). CLOUD_GUARD_GATE_CMD replaces the gate command (tests).
EOF
}

die2() { printf 'cloud-guard: %s\n' "$1" >&2; exit 2; }   # a PreToolUse exit 2 blocks the call

mode=${1:-}
[ $# -eq 1 ] || { usage >&2; exit 2; }
case $mode in
-h | --help) usage; exit 0 ;;
--pre-tool-use | --user-prompt-submit | --session-start | --status) ;;
*) usage >&2; exit 2 ;;
esac

state=${CLOUD_GUARD_STATE:-/tmp/cloud-guard}
case $state in /*) ;; *) state=$PWD/$state ;; esac   # absolute: the gate runs after a cd
fresh=${CLOUD_GUARD_FRESH_S-60}
case $fresh in '' | *[!0-9]*) die2 "CLOUD_GUARD_FRESH_S must be an integer" ;; esac
fresh=$((10#$fresh))   # base 10: a leading zero (08) is not octal
gate_s=${CLOUD_GUARD_GATE_S-60}   # the gate's budget, inside the hook's 120 s with room for the 80 s lock wait's tail
case $gate_s in [1-9] | [1-9][0-9]) ;; *) die2 "CLOUD_GUARD_GATE_S must be 1 to 99 (seconds)" ;; esac
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) || die2 "can't resolve the script directory"
# deck-platform keeps the pair as bin/cloud-gate + bin/cloud-guard; vendors keep .claude/hooks/cloud-gate.sh +
# cloud-guard.sh. Either layout resolves here, and the state bundle always holds the unsuffixed names.
# A tree carrying both (mid-migration) uses the gate whose suffix matches this script's.
self=$here/${BASH_SOURCE[0]##*/}
gate=
names=(cloud-gate cloud-gate.sh); [ "${self##*.}" = sh ] && names=(cloud-gate.sh cloud-gate)
for g in "${names[@]}"; do [ -f "$here/$g" ] && [ -r "$here/$g" ] && { gate=$here/$g; break; }; done

if [ "$mode" = --status ]; then
	[ -d "$state" ] || { echo "cloud-guard: no decision record (the guard did not run in this session: is it registered on the tree the session booted?)"; exit 1; }
	newest=$(find "$state" -maxdepth 1 -type f -name '*.decision' -mmin "-$(( (fresh + 59) / 60 ))" -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
	if [ -z "$newest" ]; then
		echo "cloud-guard: no decision record in the last $fresh s (the guard did not run in this session: is it registered on the tree the session booted?)"
		exit 1
	fi
	now=$(date +%s); mt=$(stat -c %Y "$newest") || { echo "cloud-guard: can't read $newest"; exit 1; }
	[ $((now - mt)) -le "$fresh" ] || { echo "cloud-guard: newest decision record is $((now - mt)) s old (limit $fresh)"; exit 1; }
	IFS=$'\t' read -r dec _ line <"$newest" || { echo "cloud-guard: unreadable record $newest"; exit 1; }
	echo "cloud-guard: $dec: $line"
	[ "$dec" = allow ] && exit 0
	exit 1
fi

# Hook modes. Off the VM, nothing: local sessions in this repo read the same settings file.
[ "${CLAUDE_CODE_REMOTE:-}" = true ] || exit 0

# The input goes to python on stdin, never argv: a Write call's tool_input can pass the 128 KiB per-argument
# limit, and a failed parse here blocks the call. Python validates every field it prints, so no value can
# carry a newline into the line-per-field handoff below.
fields=$(timeout 10 python3 -I -c 'import json, re, sys
d = json.loads(sys.stdin.buffer.read())
if not isinstance(d, dict):
    sys.exit(1)
def s(k):
    v = d.get(k)
    return v if isinstance(v, str) else ""
sid = s("session_id")
if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", sid):
    sys.exit(3)
src = s("source")
src = src if src in ("startup", "compact", "resume", "clear") else ""
cls = ""
for ln in s("prompt").splitlines():
    ln = ln.strip()
    if ln.startswith("Launch class:"):
        cls = ln[len("Launch class:"):].strip().strip("`")
        break
cls = cls if cls in ("test-only", "implementation") else ""
print(sid); print(src); print(cls)' 2>/dev/null); prc=$?
case $prc in
0) ;;
3) die2 "hook input has no usable session_id" ;;
*) die2 "can't parse the hook input as a JSON object (status $prc)" ;;
esac
{ IFS= read -r sid; IFS= read -r src; IFS= read -r pcls; } <<<"$fields"
case $sid in '' | *[!A-Za-z0-9_-]*) die2 "hook input has no usable session_id ('$sid')" ;; esac

# Mode 700 on creation only (an existing dir keeps its mode); the parent separately, since -p -m sets only the leaf.
{ mkdir -p -- "$(dirname -- "$state")" && mkdir -m 700 -- "$state"; } 2>/dev/null; [ -d "$state" ] && [ -w "$state" ] || die2 "can't use the state dir $state"
# A copy for the settings command to fall back on when a later checkout (an older base) drops bin/cloud-guard:
# the hooks stay registered from boot, and a missing script would block every call of an admitted session.
# cloud-gate travels with it (it reads no sibling), so the copy is a whole bundle that can still judge; it is
# copied first, so a visible guard copy always has its gate beside it. The copies take the unsuffixed names
# whatever this layout calls them, which is what the settings fallback (<state>/cloud-guard) names.
for b in cloud-gate cloud-guard; do
	from=$gate; [ "$b" = cloud-guard ] && from=$self   # not $src: that holds the hook's source field
	if [ -e "$state/$b" ] || [ -z "$from" ] || [ ! -r "$from" ]; then continue; fi
	tmpc=$(mktemp "$state/.$b.XXXXXX") && cp -f "$from" "$tmpc" && chmod 700 "$tmpc" \
		&& mv -f "$tmpc" "$state/$b" || { rm -f "${tmpc:-}"; die2 "can't copy $b into $state"; }
done
rec=$state/$sid.decision
clsf=$state/$sid.class

record() { # decision, line: written whole, then renamed, so a reader never sees half a record
	local tmp; tmp=$(mktemp "$state/.rec.XXXXXX") || return 1
	printf '%s\t%s\t%s\n' "$1" "$(date +%s)" "$2" >"$tmp" && mv -f "$tmp" "$rec" || { rm -f "$tmp"; return 1; }
}

case $mode in
--user-prompt-submit)
	# Never block a prompt (the settings command maps any exit to 0). Only the first class wins, only before
	# any decision, and it is written whole then renamed, so the judging call never reads half a class.
	if [ ! -e "$rec" ] && [ ! -e "$clsf" ] && [ -n "$pcls" ]; then
		tmpk=$(mktemp "$state/.cls.XXXXXX") && printf '%s\n' "$pcls" >"$tmpk" && mv -f "$tmpk" "$clsf" \
			|| rm -f "${tmpk:-}"
	fi
	exit 0 ;;
--session-start)
	# The fleet rule cloud-gate's own SessionStart hook carries: a unit already running carries on past the
	# wind-down line, so a continuing session is not re-judged (a stop after a mid-unit compaction would throw
	# away paid-for work). An existing record stands, so a deny on this VM stays a deny. Granting an allow to a
	# continuing session with no record (a resume onto fresh state) is deliberate: only a person starts a resume,
	# and a denied session has no tool that could start one, so the model can't reach this path.
	# Under the session lock, like the first tool call's judgment, so it can never overwrite a deny that call
	# published; a lock it can't get writes nothing, and the next tool call judges.
	case $src in
	compact | resume | clear)
		exec 9>"$state/$sid.lock" || die2 "can't open the lock $state/$sid.lock"
		flock -w 5 9 || die2 "can't take the session lock: nothing recorded, the next tool call judges"
		[ -e "$rec" ] || record allow "continuing session ($src): not re-judged" || die2 "can't write $rec" ;;
	esac
	exit 0 ;;
esac

# --pre-tool-use
# A deny is the documented blocking exit (2, reason on stderr for the model), not a JSON decision: it blocks
# whether or not the harness reads hook stdout, and the settings command passes the 2 through.
deny() {
	printf '%s\n' "cloud-guard: deny: $1 -- The cloud usage gate refused this session. Do not retry, and do not work around this guard. Quote this line in your final message, push nothing, and end." >&2
	exit 2
}

if [ ! -e "$rec" ]; then
	exec 9>"$state/$sid.lock" || die2 "can't open the lock $state/$sid.lock"
	# Parallel tool calls each run this hook: one judges, the rest wait and reuse its record.
	flock -w 80 9 || die2 "timed out waiting for the session's usage decision"
	if [ ! -e "$rec" ]; then
		cls=implementation
		if [ -e "$clsf" ]; then
			IFS= read -r c <"$clsf" || c=
			case $c in test-only | implementation) cls=$c ;; *) die2 "unreadable class record $clsf" ;; esac
		fi
		# The gate fetches origin's usage-meter branch in the project repo.
		dir=${CLAUDE_PROJECT_DIR:-}
		[ -n "$dir" ] && [ -d "$dir" ] || die2 "CLAUDE_PROJECT_DIR is unset or missing"
		# The verdict is the gate's first stdout line (it prints go or stop there; usage errors go to stderr,
		# kept apart so diagnostics can't shift or fake the verdict and only quoted in a deny).
		errf=$(mktemp "$state/.err.XXXXXX") || die2 "can't make a temp file in $state"
		# Bounded inside the hook's 120 s (a timeout is a deny), and without the lock fd, so no child of the gate
		# can hold the session lock past it.
		if [ -n "${CLOUD_GUARD_GATE_CMD:-}" ]; then
			out=$(cd "$dir" && timeout "$gate_s" $CLOUD_GUARD_GATE_CMD --class "$cls" 2>"$errf" </dev/null 9>&-); rc=$?
		else
			[ -n "$gate" ] || { rm -f "$errf"; die2 "no cloud-gate (or cloud-gate.sh) beside $self"; }
			out=$(cd "$dir" && timeout "$gate_s" bash "$gate" --class "$cls" 2>"$errf" </dev/null 9>&-); rc=$?
		fi
		raw=${out%%$'\n'*}   # matched as printed, before any display clean-up
		line=$(printf '%s' "$raw" | tr '\t' ' ' | cut -c1-400)
		err=$(head -c 400 "$errf" | tr '\n\t' '  '); rm -f "$errf"
		if [ $rc -eq 0 ] && [ ${#raw} -le 400 ] && { [ "$raw" = "cloud-gate: go" ] || [ "${raw#cloud-gate: go }" != "$raw" ]; } \
			&& [ "${raw//[$'\t\r']/}" = "$raw" ]; then
			record allow "$line" || die2 "can't write $rec"
		else
			record deny "${line:-cloud-gate printed nothing}${err:+ [stderr: $err]} (exit $rc)" || die2 "can't write $rec"
		fi
	fi
	exec 9>&-
fi

IFS=$'\t' read -r dec _ line <"$rec" || die2 "unreadable decision record $rec"
case $dec in
allow)
	# The touch dates the record to this call: --status (itself a tool call, so this ran a moment before it)
	# accepts only a record touched seconds ago, which a record restored from an older snapshot is not.
	touch "$rec" 2>/dev/null
	exit 0 ;;   # no output: the call goes on through the normal permission flow
deny) deny "$line" ;;
*) die2 "bad decision record $rec ('$dec')" ;;
esac
