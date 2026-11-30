#!/usr/bin/env bash
# Fixture check for .claude/cloud/run-suite.sh — run after ANY edit to the script.
#
# Runs a COPY of run-suite.sh inside a throwaway git repo, with pnpm stubbed on PATH
# and every output path redirected by CLOUD_SUITE_DIR / CLOUD_ENV_FILE. The real repo,
# origin and the real /tmp/suite.rc are never read or written.
#
# Pins: all tiers green -> suite.rc rc=0; one tier failing -> suite.rc rc=1 with that
# tier's rc nonzero; a tier rc file removed before aggregation -> suite.rc rc=1.
#
# Usage: .claude/cloud/run-suite.probe.sh   (from anywhere)

set -uo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC="$SCRIPT_DIR/run-suite.sh"

TMPDIR_PROBE=$(mktemp -d)
trap 'rm -rf "$TMPDIR_PROBE"' EXIT

REPO="$TMPDIR_PROBE/repo"
mkdir -p "$REPO/.claude/cloud" "$TMPDIR_PROBE/bin"
cp "$SRC" "$REPO/.claude/cloud/run-suite.sh"
git -C "$REPO" init -q
git -C "$REPO" config user.email probe@example.invalid
git -C "$REPO" config user.name probe
git -C "$REPO" config commit.gpgsign false
echo tracked >"$REPO/a"
git -C "$REPO" add -A
git -C "$REPO" commit -qm base
: >"$TMPDIR_PROBE/cloud-env.sh"

# pnpm stub: maps argv to a tier name; fails for STUB_FAIL; from the component tier it
# deletes the tier rc named by STUB_RM_RC (run_tier writes each rc right after its tier).
cat >"$TMPDIR_PROBE/bin/pnpm" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  "exec turbo run build") tier=build ;;
  test) tier=unit ;;
  quality) tier=quality ;;
  "test:component") tier=component ;;
  "test:integration") tier=integration ;;
  *) tier=other ;;
esac
if [ "$tier" = component ] && [ -n "${STUB_RM_RC:-}" ]; then rm -f "$STUB_OUT/tiers/$STUB_RM_RC.rc"; fi
if [ -n "${STUB_DIRTY:-}" ] && [ "$tier" = "$STUB_DIRTY" ]; then echo dirty >>a; fi
if [ "$tier" = "${STUB_FAIL:-}" ]; then echo "stub: $tier failing"; exit 1; fi
echo "stub: $tier ok"
exit 0
STUB
chmod +x "$TMPDIR_PROBE/bin/pnpm"

fail=0
n=0

# run_case LABEL STUB_FAIL STUB_RM_RC [STUB_DIRTY] [ENV_FILE] -> sets DIR to the case's output dir and RUN_EXIT to run-suite's exit status
run_case() {
    n=$((n + 1))
    DIR="$TMPDIR_PROBE/out-$n"
    mkdir -p "$DIR"
    (cd "$REPO" && PATH="$TMPDIR_PROBE/bin:$PATH" CLOUD_SUITE_DIR="$DIR" \
        CLOUD_ENV_FILE="${5:-$TMPDIR_PROBE/cloud-env.sh}" STUB_FAIL="$2" STUB_RM_RC="$3" \
        STUB_DIRTY="${4:-}" STUB_OUT="$DIR" bash "$REPO/.claude/cloud/run-suite.sh" >"$DIR/run.log" 2>&1)
    RUN_EXIT=$?
}

# expect LABEL WANT_CMD... : ok when the command succeeds
expect() {
    local label=$1; shift
    if "$@"; then echo "ok: $label"; else echo "FAIL: $label"; fail=1; fi
}

# Case a: every tier passes.
run_case all-green "" ""
expect "all green: suite.rc is rc=0" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=0 ]
expect "all green: unit tier rc=0" [ "$(cat "$DIR/tiers/unit.rc" 2>/dev/null)" = rc=0 ]

# Case b: the unit tier fails; the run continues and the aggregate goes red.
run_case unit-fails unit ""
expect "unit fails: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "unit fails: unit tier rc nonzero" [ "$(cat "$DIR/tiers/unit.rc" 2>/dev/null)" = rc=1 ]
expect "unit fails: later tiers still ran" [ -f "$DIR/tiers/integration.rc" ]

# Case c: the quality tier's rc file is removed before aggregation.
run_case rc-missing "" quality
expect "rc missing: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "rc missing: quality.rc really absent" [ ! -e "$DIR/tiers/quality.rc" ]

# Case d: the unit tier modifies a tracked file; clean-tree must go red.
run_case dirty-tree "" "" unit
expect "dirty tree: clean-tree tier rc nonzero" [ "$(cat "$DIR/tiers/clean-tree.rc" 2>/dev/null)" = rc=1 ]
expect "dirty tree: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
printf 'tracked\n' >"$REPO/a"  # restore the committed content so later cases start clean

# Case e: CLOUD_ENV_FILE does not exist; run-suite must stop before any tier runs.
run_case env-missing "" "" "" "$TMPDIR_PROBE/no-such-env.sh"
expect "env missing: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "env missing: run-suite exits nonzero" [ "$RUN_EXIT" -ne 0 ]
expect "env missing: no build tier ran" [ ! -e "$DIR/tiers/build.rc" ]

if [ "$fail" = 0 ]; then echo "run-suite probe: all ok"; else echo "run-suite probe: FAILURES"; fi
exit "$fail"
