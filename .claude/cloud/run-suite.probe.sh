#!/usr/bin/env bash
# Fixture check for .claude/cloud/run-suite.sh — run after ANY edit to the script.
#
# Runs a COPY of run-suite.sh inside a throwaway git repo, with pnpm stubbed on PATH
# and every output path redirected by CLOUD_SUITE_DIR / CLOUD_ENV_FILE. The real repo,
# origin and the real /tmp/suite.rc are never read or written.
#
# Pins: all tiers green -> suite.rc rc=0 (with --continue=dependencies-successful passed to
# build, unit, and turbo-backed quality checks); two unit failures hidden behind 70 trailing
# lines -> both reported in suite.out; two quality failures -> all checks run and both reported
# in suite.out; missing tier rc -> suite.rc rc=1; dirty tree -> clean-tree.rc rc=1; missing
# env file -> exit nonzero before build; missing/non-pnpm/quoted scripts.quality -> fail closed
# rc=1; quality timeout -> rc=124 with skipped count and later checks not run; check exiting
# 124 before deadline -> ordinary failure (quality rc=1, later checks still run); mktemp
# failure -> suite.rc rc=1 before build.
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
cat >"$REPO/package.json" <<'PKG'
{
  "name": "probe-repo",
  "scripts": {
    "lint": "tsx packages/tooling/src/resource/exec.ts turbo run lint",
    "quality": "pnpm lint && pnpm ops check-a && pnpm ops check-b && pnpm ops check-c"
  }
}
PKG
git -C "$REPO" init -q
git -C "$REPO" config user.email probe@example.invalid
git -C "$REPO" config user.name probe
git -C "$REPO" config commit.gpgsign false
echo tracked >"$REPO/a"
git -C "$REPO" add -A
git -C "$REPO" commit -qm base
: >"$TMPDIR_PROBE/cloud-env.sh"

# pnpm stub: logs every invocation, maps argv to a tier or quality check name, fails for any
# entry in comma/space-separated STUB_FAIL, optionally emits two turbo unit failures behind
# 70 padding lines, optionally sleeps for STUB_SLEEP_CHECK, and supports STUB_RM_RC / STUB_DIRTY.
cat >"$TMPDIR_PROBE/bin/pnpm" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STUB_OUT/invocations.log"
case "$*" in
  "exec turbo run build"*) key=build ;;
  test\ --continue=dependencies-successful|test) key=unit ;;
  lint\ --continue=dependencies-successful|lint) key=lint ;;
  "ops check-a") key=check-a ;;
  "ops check-b") key=check-b ;;
  "ops check-c") key=check-c ;;
  "test:component") key=component ;;
  "test:integration") key=integration ;;
  *) key=other ;;
esac
if [ -n "${STUB_SLEEP_CHECK:-}" ] && [ "$key" = "$STUB_SLEEP_CHECK" ]; then
  sleep 4
fi
if [ -n "${STUB_EXIT_124:-}" ] && [ "$key" = "$STUB_EXIT_124" ]; then
  echo "stub: $key exiting 124"
  exit 124
fi
if [ "$key" = component ] && [ -n "${STUB_RM_RC:-}" ]; then rm -f "$STUB_OUT/tiers/$STUB_RM_RC.rc"; fi
if [ -n "${STUB_DIRTY:-}" ] && [ "$key" = "$STUB_DIRTY" ]; then echo dirty >>a; fi
should_fail() {
  case ",${STUB_FAIL:-}," in
    *,"$1",*) return 0 ;;
    *) return 1 ;;
  esac
}
if should_fail "$key"; then
  if [ "$key" = unit ] && [ "${STUB_UNIT_TWO_FAILS:-}" = 1 ]; then
    echo "@tzurot/a:test: FAIL a.test.ts: expected 1 to be 2"
    echo "@tzurot/b:test: FAIL b.test.ts: expected x to be y"
    for n in $(seq 1 70); do
      echo "@tzurot/c:test: padding line $n"
    done
    echo ""
    echo "Failed:    @tzurot/a#test, @tzurot/b#test"
  else
    echo "stub: $key failing"
  fi
  exit 1
fi
echo "stub: $key ok"
exit 0
STUB
chmod +x "$TMPDIR_PROBE/bin/pnpm"

fail=0
n=0

# run_case LABEL STUB_FAIL STUB_RM_RC [STUB_DIRTY] [ENV_FILE]
# Optional env overrides: STUB_UNIT_TWO_FAILS, STUB_SLEEP_CHECK, STUB_EXIT_124,
# CLOUD_QUALITY_TIMEOUT_S, EXTRA_BIN_DIR.
run_case() {
    n=$((n + 1))
    DIR="$TMPDIR_PROBE/out-$n"
    mkdir -p "$DIR"
    local run_path="$TMPDIR_PROBE/bin:$PATH"
    if [ -n "${EXTRA_BIN_DIR:-}" ]; then run_path="$EXTRA_BIN_DIR:$run_path"; fi
    (cd "$REPO" && PATH="$run_path" CLOUD_SUITE_DIR="$DIR" \
        CLOUD_ENV_FILE="${5:-$TMPDIR_PROBE/cloud-env.sh}" \
        CLOUD_QUALITY_TIMEOUT_S="${CLOUD_QUALITY_TIMEOUT_S:-2700}" \
        STUB_FAIL="$2" STUB_RM_RC="$3" STUB_DIRTY="${4:-}" \
        STUB_UNIT_TWO_FAILS="${STUB_UNIT_TWO_FAILS:-}" \
        STUB_SLEEP_CHECK="${STUB_SLEEP_CHECK:-}" \
        STUB_EXIT_124="${STUB_EXIT_124:-}" \
        STUB_OUT="$DIR" bash "$REPO/.claude/cloud/run-suite.sh" >"$DIR/run.log" 2>&1)
    RUN_EXIT=$?
}

# expect LABEL WANT_CMD... : ok when the command succeeds
expect() {
    local label=$1; shift
    if "$@"; then echo "ok: $label"; else echo "FAIL: $label"; fail=1; fi
}

# expect_not LABEL CMD... : ok when the command fails
expect_not() {
    local label=$1; shift
    if "$@"; then echo "FAIL: $label"; fail=1; else echo "ok: $label"; fi
}

# Case a: every tier passes and turbo-backed commands receive --continue=dependencies-successful.
run_case all-green "" ""
expect "all green: suite.rc is rc=0" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=0 ]
expect "all green: unit tier rc=0" [ "$(cat "$DIR/tiers/unit.rc" 2>/dev/null)" = rc=0 ]
expect "all green: quality tier rc=0" [ "$(cat "$DIR/tiers/quality.rc" 2>/dev/null)" = rc=0 ]
expect "all green: build got --continue" grep -qx "exec turbo run build --continue=dependencies-successful" "$DIR/invocations.log"
expect "all green: unit got --continue" grep -qx "test --continue=dependencies-successful" "$DIR/invocations.log"
expect "all green: turbo quality check got --continue" grep -qx "lint --continue=dependencies-successful" "$DIR/invocations.log"
expect "all green: quality summary 4/4 passed" grep -q "Quality summary: 4/4 passed, 0 failed" "$DIR/tiers/quality.out"

# Case b: unit tier has two failing tasks hidden behind 70 lines of sibling output.
STUB_UNIT_TWO_FAILS=1 run_case unit-two-fails unit ""
expect "unit two fails: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "unit two fails: unit tier rc nonzero" [ "$(cat "$DIR/tiers/unit.rc" 2>/dev/null)" = rc=1 ]
expect "unit two fails: later tiers still ran" [ -f "$DIR/tiers/integration.rc" ]
expect "unit two fails: suite.out names @tzurot/a#test" grep -q "@tzurot/a#test" "$DIR/suite.out"
expect "unit two fails: suite.out keeps a.test.ts failure" grep -q "FAIL a.test.ts" "$DIR/suite.out"
expect "unit two fails: suite.out names @tzurot/b#test" grep -q "@tzurot/b#test" "$DIR/suite.out"
expect "unit two fails: suite.out keeps b.test.ts failure" grep -q "FAIL b.test.ts" "$DIR/suite.out"

# Case c: quality tier fails two checks; remaining checks still execute and both appear in suite.out.
run_case quality-two-fails "check-a,check-c" ""
expect "quality two fails: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "quality two fails: quality tier rc=1" [ "$(cat "$DIR/tiers/quality.rc" 2>/dev/null)" = rc=1 ]
expect "quality two fails: check-b ran after check-a failed" grep -qx "ops check-b" "$DIR/invocations.log"
expect "quality two fails: check-c ran after check-a failed" grep -qx "ops check-c" "$DIR/invocations.log"
expect "quality two fails: suite.out keeps check-a failure" grep -q "stub: check-a failing" "$DIR/suite.out"
expect "quality two fails: suite.out keeps check-c failure" grep -q "stub: check-c failing" "$DIR/suite.out"
expect "quality two fails: suite.out has 2/4 summary" grep -q "Quality summary: 2/4 passed, 2 failed" "$DIR/suite.out"

# Case d: the quality tier's rc file is removed before aggregation.
run_case rc-missing "" quality
expect "rc missing: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "rc missing: quality.rc really absent" [ ! -e "$DIR/tiers/quality.rc" ]

# Case e: the unit tier modifies a tracked file; clean-tree must go red.
run_case dirty-tree "" "" unit
expect "dirty tree: clean-tree tier rc nonzero" [ "$(cat "$DIR/tiers/clean-tree.rc" 2>/dev/null)" = rc=1 ]
expect "dirty tree: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
printf 'tracked\n' >"$REPO/a"  # restore the committed content so later cases start clean

# Case f: CLOUD_ENV_FILE does not exist; run-suite must stop before any tier runs.
run_case env-missing "" "" "" "$TMPDIR_PROBE/no-such-env.sh"
expect "env missing: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "env missing: run-suite exits nonzero" [ "$RUN_EXIT" -ne 0 ]
expect "env missing: no build tier ran" [ ! -e "$DIR/tiers/build.rc" ]

# Case g: scripts.quality missing -> fail closed with rc=1.
cp "$REPO/package.json" "$TMPDIR_PROBE/package.json.bak"
printf '{"name":"probe-repo","scripts":{"lint":"echo ok"}}\n' >"$REPO/package.json"
git -C "$REPO" commit -qam "drop quality"
run_case quality-missing-script "" ""
expect "quality missing: clean-tree rc=0" [ "$(cat "$DIR/tiers/clean-tree.rc" 2>/dev/null)" = rc=0 ]
expect "quality missing: quality tier rc=1" [ "$(cat "$DIR/tiers/quality.rc" 2>/dev/null)" = rc=1 ]
expect "quality missing: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
cp "$TMPDIR_PROBE/package.json.bak" "$REPO/package.json"
git -C "$REPO" commit -qam "restore quality"

# Case h: quality timeout -> rc=124, suite.rc rc=1, later checks skipped.
CLOUD_QUALITY_TIMEOUT_S=2 STUB_SLEEP_CHECK=check-a run_case quality-timeout "" ""
expect "quality timeout: quality tier rc=124" [ "$(cat "$DIR/tiers/quality.rc" 2>/dev/null)" = rc=124 ]
expect "quality timeout: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect_not "quality timeout: check-b did not run" grep -qx "ops check-b" "$DIR/invocations.log"
expect "quality timeout: quality.out notes skipped checks" grep -q "skipped" "$DIR/tiers/quality.out"

# Case i: non-pnpm scripts.quality segment -> fail closed with rc=1.
cp "$REPO/package.json" "$TMPDIR_PROBE/package.json.bak"
printf '{"name":"probe-repo","scripts":{"lint":"echo ok","quality":"pnpm lint && prettier --check ."}}\n' >"$REPO/package.json"
git -C "$REPO" commit -qam "non-pnpm quality segment"
run_case quality-non-pnpm "" ""
expect "quality non-pnpm: clean-tree rc=0" [ "$(cat "$DIR/tiers/clean-tree.rc" 2>/dev/null)" = rc=0 ]
expect "quality non-pnpm: quality tier rc=1" [ "$(cat "$DIR/tiers/quality.rc" 2>/dev/null)" = rc=1 ]
expect "quality non-pnpm: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "quality non-pnpm: error names unsupported segment" grep -q "unsupported scripts.quality segment" "$DIR/tiers/quality.out"
cp "$TMPDIR_PROBE/package.json.bak" "$REPO/package.json"
git -C "$REPO" commit -qam "restore quality after non-pnpm"

# Case j: quoted scripts.quality segment -> fail closed with rc=1.
cp "$REPO/package.json" "$TMPDIR_PROBE/package.json.bak"
printf '{"name":"probe-repo","scripts":{"lint":"echo ok","quality":"pnpm lint && pnpm ops '\''check-a'\''"}}\n' >"$REPO/package.json"
git -C "$REPO" commit -qam "quoted quality segment"
run_case quality-quoted-segment "" ""
expect "quality quoted: clean-tree rc=0" [ "$(cat "$DIR/tiers/clean-tree.rc" 2>/dev/null)" = rc=0 ]
expect "quality quoted: quality tier rc=1" [ "$(cat "$DIR/tiers/quality.rc" 2>/dev/null)" = rc=1 ]
expect "quality quoted: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "quality quoted: error names unsupported segment" grep -q "unsupported scripts.quality segment" "$DIR/tiers/quality.out"
cp "$TMPDIR_PROBE/package.json.bak" "$REPO/package.json"
git -C "$REPO" commit -qam "restore quality after quoted"

# Case k: check exiting 124 before deadline -> ordinary failure (quality rc=1, later checks run).
STUB_EXIT_124=check-a run_case quality-self-rc124 "" ""
expect "quality self rc=124: quality tier rc=1" [ "$(cat "$DIR/tiers/quality.rc" 2>/dev/null)" = rc=1 ]
expect "quality self rc=124: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "quality self rc=124: check-b still ran" grep -qx "ops check-b" "$DIR/invocations.log"
expect "quality self rc=124: check-c still ran" grep -qx "ops check-c" "$DIR/invocations.log"
expect "quality self rc=124: suite.out shows rc=124 for check-a" grep -q "rc=124.*ops check-a" "$DIR/suite.out"

# Case l: mktemp failure -> suite.rc rc=1, exit nonzero, before build runs.
BAD_MKTEMP="$TMPDIR_PROBE/bad-mktemp"
mkdir -p "$BAD_MKTEMP"
printf '#!/usr/bin/env bash\nexit 1\n' >"$BAD_MKTEMP/mktemp"
chmod +x "$BAD_MKTEMP/mktemp"
EXTRA_BIN_DIR="$BAD_MKTEMP" run_case mktemp-fails "" ""
expect "mktemp fails: suite.rc is rc=1" [ "$(cat "$DIR/suite.rc" 2>/dev/null)" = rc=1 ]
expect "mktemp fails: run-suite exits nonzero" [ "$RUN_EXIT" -ne 0 ]
expect "mktemp fails: no build tier ran" [ ! -e "$DIR/tiers/build.rc" ]

if [ "$fail" = 0 ]; then echo "run-suite probe: all ok"; else echo "run-suite probe: FAILURES"; fi
exit "$fail"
