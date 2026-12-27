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
                        prompt (a unit's first prompt only; no line = implementation, the strict class). A
                        /clear resets the launch class with the unit: the new unit's own line registers, else
                        implementation. A line `Refusal marker: cloud-test/RUN SHA` is recorded the same way:
                        when the gate then refuses a test-only run, this hook itself pushes SHA plus
                        cloud-results/RUN/refused.txt to that branch, so `cloud-test status` reports the run
                        refused (the refused session has no tool left to do it). Never blocks.
  --session-start       a continuing session (source compact or resume) with no decision on this VM is
                        recorded allow: a unit already running carries on past the wind-down line, and its
                        existing record (a deny included) stands. /clear ends the unit: the decision record
                        becomes a needs-judgment sentinel and the session's first tool call judges afresh —
                        a compact or resume after the clear cannot grant the allow. The re-judgment mark is
                        written before the session lock, so even a clear that fails leaves the next tool
                        call judging.
  --status              print the decision record touched in the last CLOUD_GUARD_FRESH_S (default 60) seconds
                        (every allowed tool call touches its record, so this is the calling session's); exit 0 if
                        it is allow, 1 otherwise (deny, needs-judgment, none, stale, or a pending /clear). The launcher prompt runs this so a session
                        booted on a tree without the guard registered takes the stop protocol.
  CLOUD_GUARD_STATE (default /tmp/cloud-guard) holds the records. CLOUD_GUARD_GATE_S (default 60, at most 95) bounds
  the gate run (a timeout is a deny). CLOUD_GUARD_GATE_CMD replaces the gate command (tests).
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
# The judging call runs the gate, then may push a refusal marker (up to 25 s, push_marker): gate_s + push
# must fit inside the hook's 120 s budget, hence the 95 cap. The flock -w 80 wait at the --pre-tool-use
# judging call (below) is a wait for ANOTHER call's judgment, not part of that budget — but it can carry
# a judging call past 120 s, and the harness then blocks the call (fail closed). Past the budget the call
# is still blocked, but the marker is lost.
gate_s=${CLOUD_GUARD_GATE_S-60}
case $gate_s in [1-9] | [1-8][0-9] | 9[0-5]) ;; *) die2 "CLOUD_GUARD_GATE_S must be 1 to 95 (seconds)" ;; esac
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) || die2 "can't resolve the script directory"
# deck-platform keeps the pair as bin/cloud-gate + bin/cloud-guard; vendors keep .claude/hooks/cloud-gate.sh +
# cloud-guard.sh. Either layout resolves here, and the state bundle always holds the unsuffixed names.
# A tree carrying both (mid-migration) uses the gate whose suffix matches this script's.
self=$here/${BASH_SOURCE[0]##*/}
gate=
names=(cloud-gate cloud-gate.sh); [ "${self##*.}" = sh ] && names=(cloud-gate.sh cloud-gate)
for g in "${names[@]}"; do [ -f "$here/$g" ] && [ -r "$here/$g" ] && { gate=$here/$g; break; }; done

# Credentials never reach the pushed refused.txt or a push failure's quoted stderr: strip_creds is the
# shared refusal-store list (lib/cloud-refusal-store.sh — the same list cloud-test applies to the marker
# it reads back, and bin/cloud-launch to its refusal details). Sourced only for the real bin/ layout:
# the vendor layout (.claude/hooks/) and the state-bundle copy recorded below carry no lib/, and the
# copy's $here/../lib is its state dir's PARENT — world-writable ground any process can write, so a
# lib/ planted there must never be sourced. An inherited exported function (BASH_FUNC_strip_creds%%)
# is dropped too: only this tree's lib or the in-step fallback below defines strip_creds. The lib is
# the source of truth.
unset -f strip_creds 2>/dev/null || true
if [ "${here##*/}" = bin ] && [ "$here" != "$state" ] && [ -r "$here/../lib/cloud-refusal-store.sh" ]; then
	# shellcheck source=../lib/cloud-refusal-store.sh
	. "$here/../lib/cloud-refusal-store.sh"
fi
if ! declare -F strip_creds >/dev/null; then   # a function, not a program of that name on PATH
	strip_creds() { # the same list as lib/cloud-refusal-store.sh's strip_creds — keep the two in step
		sed -E \
			-e 's#(https?|ssh|git)://[^/@[:space:]]+:[^/@[:space:]]+@#\1://#g' \
			-e 's#([Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn][^[:alnum:]:=]{0,6}[:=][[:space:]]*).*#\1[stripped]#g' \
			-e 's#[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+[^[:space:]]+#Bearer [stripped]#g' \
			-e 's#gh[a-z]_[A-Za-z0-9_]{10,}#[stripped]#g' \
			-e 's#github_pat_[A-Za-z0-9_]{10,}#[stripped]#g' \
			-e 's#sk-ant-[A-Za-z0-9_-]{10,}#[stripped]#g' \
			-e 's#glpat-[A-Za-z0-9_-]{10,}#[stripped]#g' \
			-e 's#xox[baprs]-[A-Za-z0-9-]{10,}#[stripped]#g'
	}
fi

if [ "$mode" = --status ]; then
	[ -d "$state" ] || { echo "cloud-guard: no decision record (the guard did not run in this session: is it registered on the tree the session booted?)"; exit 1; }
	newest=$(find "$state" -maxdepth 1 -type f -name '*.decision' -mmin "-$(( (fresh + 59) / 60 ))" -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
	if [ -z "$newest" ]; then
		echo "cloud-guard: no decision record in the last $fresh s (the guard did not run in this session: is it registered on the tree the session booted?)"
		exit 1
	fi
	# A /clear mark newer than the newest record outranks it: the unit was cleared after that judgment.
	# Scoped to that record's own session (records are $sid.decision): a mark left standing by a
	# different session's failed /clear (the lock-race paths leave one) must not stop-protocol this one.
	pendnew=
	pend_sid=${newest%.decision}.pending
	[ -f "$pend_sid" ] && [ "$pend_sid" -nt "$newest" ] && pendnew=$pend_sid
	# An emptied record is a /clear that couldn't write its mark (clear_unmarked).
	if [ -n "$pendnew" ] || [ ! -s "$newest" ]; then
		echo "cloud-guard: a /clear is pending re-judgment (it came after the newest decision)"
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
cls = mk = ""
for ln in s("prompt").splitlines():
    ln = ln.strip()
    if ln.startswith("Launch class:"):
        cls = ln[len("Launch class:"):].strip().strip("`")
        break
for ln in s("prompt").splitlines():
    m = re.fullmatch(r"Refusal marker: (cloud-test/[A-Za-z0-9][A-Za-z0-9._-]{0,199} [0-9a-f]{40})", ln.strip())
    if m:
        mk = m.group(1)
        break
cls = cls if cls in ("test-only", "implementation") else ""
print(sid); print(src); print(cls); print(mk)' 2>/dev/null); prc=$?
case $prc in
0) ;;
3) die2 "hook input has no usable session_id" ;;
*) die2 "can't parse the hook input as a JSON object (status $prc)" ;;
esac
{ IFS= read -r sid; IFS= read -r src; IFS= read -r pcls; IFS= read -r pmk; } <<<"$fields"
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
mkf=$state/$sid.marker   # the run branch and base sha a refused test-only run is reported on
pend=$state/$sid.pending   # a /clear's re-judgment mark: existence is the signal, content never read; identity (inode+mtime, captured at judgment start) gates its consumption

record() { # decision, line: written whole, then renamed, so a reader never sees half a record
	local tmp; tmp=$(mktemp "$state/.rec.XXXXXX") || return 1
	printf '%s\t%s\t%s\n' "$1" "$(date +%s)" "$2" >"$tmp" && mv -f "$tmp" "$rec" || { rm -f "$tmp"; return 1; }
}

needs_judging() { # no record, a pending /clear mark, or the clear sentinel: the gate must run
	[ -e "$pend" ] && return 0
	[ -f "$rec" ] || return 0
	IFS=$'\t' read -r d _ <"$rec" 2>/dev/null || return 0
	[ "$d" = needs-judgment ]
}

case $mode in
--user-prompt-submit)
	# Never block a prompt (the settings command maps any exit to 0). Only a unit's first class wins — no
	# decision, no pending /clear mark — and it is written whole then renamed, so the judging call never
	# reads half a class. A clear resets the class with the unit (needs_judging covers the mark), so the
	# new unit's own line registers and a stale test-only class cannot loosen a later unit.
	if needs_judging && [ ! -e "$clsf" ] && [ -n "$pcls" ]; then
		# The marker first, written the same way: a judgment that sees the class then sees its marker too. One
		# that is already here has no class, so a hook that was killed left it: it is not this prompt's.
		rm -f "$mkf"
		# The branch part is validated with git check-ref-format first: the recording regex accepts names git
		# itself refuses (a..b, a.lock, a trailing dot), the push would then fail, and the launcher would see
		# no marker — so an invalid branch is not recorded, with why on stderr, and the prompt still never blocks.
		if [ -n "$pmk" ]; then
			if ! command -v git >/dev/null; then
				echo "cloud-guard: no git on PATH: refusal marker not recorded" >&2
			elif git check-ref-format "refs/heads/${pmk% *}" 2>/dev/null; then
				tmpk=$(mktemp "$state/.mk.XXXXXX") && printf '%s\n' "$pmk" >"$tmpk" && mv -f "$tmpk" "$mkf" \
					|| rm -f "${tmpk:-}"
			else
				echo "cloud-guard: refusal marker branch '${pmk% *}' is not a valid git branch name; not recorded" >&2
			fi
		fi
		# The marker belongs to the prompt that set the class: no class, no marker.
		tmpk=$(mktemp "$state/.cls.XXXXXX") && printf '%s\n' "$pcls" >"$tmpk" && mv -f "$tmpk" "$clsf" \
			|| rm -f "${tmpk:-}" "$mkf"
	fi
	exit 0 ;;
--session-start)
	# The fleet rule cloud-gate's own SessionStart hook carries: a unit already running carries on past the
	# wind-down line, so a continuing session is not re-judged (a stop after a mid-unit compaction would throw
	# away paid-for work). An existing record stands, so a deny on this VM stays a deny. Granting an allow to a
	# continuing session with no record (a resume onto fresh state) is deliberate: only a person starts a resume,
	# and a denied session has no tool that could start one, so the model can't reach this path. /clear ends the
	# unit AND its decision (TASK-514, seyag #462 finding 3, council review): the launch class goes with it, and
	# the record is replaced with a needs-judgment sentinel under the session lock, whichever way it went, so the
	# first tool call judges the new unit afresh — the same-session-id allow a clear must not inherit. The
	# re-judgment mark is written BEFORE the lock: it alone is the reset the tool path observes, so even a clear
	# that can't take the lock (or can't write the sentinel) leaves the next tool call judging — exit 2 reports
	# the failure, the mark does the revoking. The sentinel is a record, not an absence, so a compact or resume
	# right after the clear cannot grant the continuing-session allow into the gap; nor can it grant past a mark.
	# Local deck-gate judges every new unit; this is that rule.
	# Under the session lock, like the first tool call's judgment, so it can never overwrite a deny that call
	# published.
	case $src in
	compact | resume)
		exec 9>"$state/$sid.lock" || die2 "can't open the lock $state/$sid.lock"
		flock -w 5 9 || die2 "can't take the session lock: nothing recorded, the next tool call judges"
		# A pending mark counts as a record that stands: no exempt allow into its gap.
		if [ ! -e "$rec" ] && [ ! -e "$pend" ]; then
			record allow "continuing session ($src): not re-judged" || die2 "can't write $rec"
		fi ;;
	clear)
		# The mark first — always rewritten, never left in place: each /clear's mark is a fresh file, so
		# a judgment can tell (by inode+mtime identity, captured below) which clear it started with and
		# consume only that one; a mark merely kept would let a judgment that started under an OLDER
		# clear's mark consume a later clear's re-judgment right. Built mktemp + mv -f, the same atomic
		# shape record() uses: a failed build (disk full) leaves any standing mark standing, and
		# clear_unmarked empties the record in place, which needs no new file: an empty record judges
		# afresh, and still counts as a record, so a compact can't grant into the gap.
		# The launch class resets with the unit: the new unit's own prompt line registers, else it judges
		# implementation, the strict class — a stale test-only class must not loosen the new unit's
		# judgment (the TASK-514 motivating failure ran on the wrong class's gate).
		clear_unmarked() {
			rm -f "${tmpk:-}" "$clsf" "$mkf" 2>/dev/null
			# No lock: a judgment whose gate is still running sees that the record changed (rec_id) and
			# writes nothing. One already past that check, about to write, still wins: a few ms.
			: >"$rec"
			die2 "can't write the re-judgment mark $pend"
		}
		tmpk=$(mktemp "$state/.pend.XXXXXX") || clear_unmarked
		mv -f "$tmpk" "$pend" 2>/dev/null || clear_unmarked
		rm -f "$clsf" "$mkf" 2>/dev/null
		exec 9>"$state/$sid.lock" || die2 "can't open the lock $state/$sid.lock"
		flock -w 5 9 || die2 "can't take the session lock: the re-judgment mark stands, the session's next tool call judges"
		record needs-judgment "unit cleared (/clear): the session's next tool call judges afresh" \
			|| die2 "can't write the sentinel: the re-judgment mark stands, the session's next tool call judges"
		rm -f "$pend" ;;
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

# The refusal, made visible to the launcher (TASK-1073 AC 3): one commit on the launch's base holding only the
# marker, built in a temp index so the checkout is untouched, pushed without force to the run's own scratch branch.
# Prints what happened; a failure changes nothing about the deny.
push_marker() { # $1 the refusing line, $2 "BRANCH SHA" as recorded at the judgment
	local b sha run idx blob tree c e
	IFS=' ' read -r b sha <<<"$2"
	run=${b#cloud-test/}
	cd "$dir" 2>/dev/null || return 1
	idx=$(mktemp -u "$state/.idx.XXXXXX")
	# Both paths strip credentials (the blob's refused.txt content and the push's quoted stderr): the
	# guard's own userinfo rule (any user[:pass]@ — broader than the shared list's user:pass-only rule,
	# kept from the pre-TASK-1073 guard) then strip_creds, the shared refusal-store list sourced above
	# (its in-step fallback in the vendor and state-bundle layouts).
	e=$( {
		blob=$(printf 'cloud-guard: the usage gate\n%s\n' "$1" \
			| sed -E -e 's#://[^/@[:space:]]+@#://#g' \
			| strip_creds \
			| git hash-object -w --stdin) \
		&& GIT_INDEX_FILE=$idx git read-tree "$sha" \
		&& GIT_INDEX_FILE=$idx git update-index --add --cacheinfo "100644,$blob,cloud-results/$run/refused.txt" \
		&& tree=$(GIT_INDEX_FILE=$idx git write-tree --missing-ok) \
		&& c=$(GIT_AUTHOR_NAME=cloud-guard GIT_AUTHOR_EMAIL=cloud-guard@invalid GIT_COMMITTER_NAME=cloud-guard \
			GIT_COMMITTER_EMAIL=cloud-guard@invalid git commit-tree "$tree" -p "$sha" -m "test: suite refused") \
		&& GIT_TERMINAL_PROMPT=0 timeout -k 5 20 git -c core.hooksPath=/dev/null push -q origin "${c:?}:refs/heads/$b"
	} 2>&1 >/dev/null </dev/null ); local rc=$?
	rm -f "$idx" "$idx.lock"
	if [ $rc -eq 0 ]; then printf 'refusal marker pushed to %s' "$b"
	else printf 'refusal marker NOT pushed (exit %s): %s' "$rc" "$(printf '%s' "$e" | tr '\n\t' '  ' | sed -E 's#://[^/@[:space:]]+@#://#g' | strip_creds | cut -c1-200)"; fi
}

refused_now=
if needs_judging; then
	exec 9>"$state/$sid.lock" || die2 "can't open the lock $state/$sid.lock"
	# Parallel tool calls each run this hook: one judges, the rest wait and reuse its record.
	flock -w 80 9 || die2 "timed out waiting for the session's usage decision"
	if needs_judging; then
		# A mark this judgment STARTED with is its own: its identity (inode + mtime) is captured before
		# the gate runs, and only that exact mark is consumed at the end. A /clear that writes its mark
		# while the gate is in flight — its 5 s lock wait lost to a slow fetch — keeps it; because each
		# clear REWRITES the mark, a second clear mid-judgment changes the identity, and this judgment
		# consumes neither. An empty capture (no mark yet) matches nothing.
		mark_id=
		[ -e "$pend" ] && mark_id=$(stat -c '%i %.9Y' "$pend" 2>/dev/null)
		rec_id=$(stat -c '%i %.9Y' "$rec" 2>/dev/null)   # empty: no record yet
		cls=implementation
		if [ -e "$clsf" ]; then
			IFS= read -r c <"$clsf" || c=
			case $c in test-only | implementation) cls=$c ;; *) die2 "unreadable class record $clsf" ;; esac
		fi
		# The refusal marker is captured here too, at judgment start under the lock, and the deny path uses
		# this variable: a /clear that lands while the gate is in flight rm -f's this session's marker (the
		# clear branch does it before its lock attempt) and the NEW unit's prompt hook may then record a
		# fresh one for its own run branch — reading the file after the gate instead would push THIS unit's
		# refusal line onto the NEW unit's branch. An empty capture (no marker yet) pushes nothing.
		refused_now=
		[ "$cls" = test-only ] && [ -s "$mkf" ] && IFS= read -r refused_now <"$mkf"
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
		# A /clear that couldn't write its mark emptied the record meanwhile (clear_unmarked): this verdict is the
		# old unit's, so it is dropped, and any older mark stays.
		[ "$(stat -c '%i %.9Y' "$rec" 2>/dev/null)" = "$rec_id" ] \
			|| die2 "a /clear landed during this call: it is blocked, and the session's next tool call judges afresh"
		if [ $rc -eq 0 ] && [ ${#raw} -le 400 ] && { [ "$raw" = "cloud-gate: go" ] || [ "${raw#cloud-gate: go }" != "$raw" ]; } \
			&& [ "${raw//[$'\t\r']/}" = "$raw" ]; then
			record allow "$line" || die2 "can't write $rec"
		else
			record deny "${line:-cloud-gate printed nothing}${err:+ [stderr: $err]} (exit $rc)" || die2 "can't write $rec"
			# The marker ($refused_now) was captured at judgment start, under the lock: a /clear after the
			# gate started can't swap another unit's marker into what this judgment reports on.
		fi
		# Only the exact mark the judgment started with is consumed (the capture above): one rewritten
		# mid-flight — a second /clear — survives for the next call. A vanished mark reads as empty and
		# matches nothing, so the rm stays off.
		[ -n "$mark_id" ] && [ "$(stat -c '%i %.9Y' "$pend" 2>/dev/null)" = "$mark_id" ] && rm -f "$pend"
	fi
	exec 9>&-
fi

# A /clear that lands between the unlocked needs_judging above and this read swaps the record to the
# sentinel here: the backstop below denies the call (fail closed), and the session's next call judges.
IFS=$'\t' read -r dec _ line <"$rec" || die2 "unreadable decision record $rec"
case $dec in
allow)
	# The touch dates the record to this call: --status (itself a tool call, so this ran a moment before it)
	# accepts only a record touched seconds ago, which a record restored from an older snapshot is not.
	touch "$rec" 2>/dev/null
	exit 0 ;;   # no output: the call goes on through the normal permission flow
deny)
	# Only the call that judged pushes, and after the lock is gone: the deny is on record, so parallel calls don't wait.
	[ -z "$refused_now" ] || line="$line [$(push_marker "$line" "$refused_now")]"
	deny "$line" ;;
needs-judgment)
	# Reachable through the TOCTOU the comment above names — the unlocked check saw a decision and a
	# /clear swapped in the sentinel before this read — and also when a /clear took the lock the
	# moment this call's own judgment released it, recording after this read. Deny the call (fail
	# closed) in words that say what happened, not the corruption-shaped backstop.
	die2 "a /clear landed during this call: it is blocked, and the session's next tool call judges afresh" ;;
*) die2 "bad decision record $rec ('$dec')" ;;
esac
