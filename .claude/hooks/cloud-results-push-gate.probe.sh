#!/bin/bash
# Fixture check for cloud-results-push-gate.sh — run after ANY edit to the hook.
#
# Usage: .claude/hooks/cloud-results-push-gate.probe.sh   (from anywhere)

set -uo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOOK="$SCRIPT_DIR/cloud-results-push-gate.sh"

TMPDIR_PROBE=$(mktemp -d)
trap 'rm -rf "$TMPDIR_PROBE"' EXIT

REPO="$TMPDIR_PROBE/probe-repo"
mkdir -p "$REPO"
git -C "$REPO" init -q
git -C "$REPO" config user.email probe@example.invalid
git -C "$REPO" config user.name probe
git -C "$REPO" config commit.gpgsign false
echo base >"$REPO/README.md"
git -C "$REPO" add -A
git -C "$REPO" commit -qm base
BASE=$(git -C "$REPO" rev-parse HEAD)
git -C "$REPO" update-ref refs/remotes/origin/develop "$BASE"

# Clean feature commit
git -C "$REPO" checkout -qb feat/clean "$BASE"
echo ok >"$REPO/a.txt"
git -C "$REPO" add -A
git -C "$REPO" commit -qm clean
CLEAN=$(git -C "$REPO" rev-parse HEAD)

# Leaked cloud-results/ commit
git -C "$REPO" checkout -qb feat/leak "$BASE"
mkdir -p "$REPO/cloud-results/foo"
echo report >"$REPO/cloud-results/foo/report.md"
git -C "$REPO" add -A
git -C "$REPO" commit -qm leak
LEAK=$(git -C "$REPO" rev-parse HEAD)

# Annotated tag pointing at leaked commit
git -C "$REPO" tag -a -m leaktag v-leak "$LEAK"
LEAK_TAG=$(git -C "$REPO" rev-parse v-leak)

# Cleanup commit deleting a leaked file (simulated as already on origin/develop)
CLEANUP_REPO="$TMPDIR_PROBE/cleanup-repo"
mkdir -p "$CLEANUP_REPO"
git -C "$CLEANUP_REPO" init -q
git -C "$CLEANUP_REPO" config user.email probe@example.invalid
git -C "$CLEANUP_REPO" config user.name probe
git -C "$CLEANUP_REPO" config commit.gpgsign false
mkdir -p "$CLEANUP_REPO/cloud-results/old"
echo old >"$CLEANUP_REPO/cloud-results/old/report.md"
git -C "$CLEANUP_REPO" add -A
git -C "$CLEANUP_REPO" commit -qm base-with-leak
git -C "$CLEANUP_REPO" update-ref refs/remotes/origin/develop HEAD
git -C "$CLEANUP_REPO" rm -q cloud-results/old/report.md
git -C "$CLEANUP_REPO" commit -qm remove-leak
CLEANUP=$(git -C "$CLEANUP_REPO" rev-parse HEAD)

# Commit modifying a pre-existing leaked file (must still be blocked)
git -C "$CLEANUP_REPO" checkout -qb feat/modify-leak refs/remotes/origin/develop
echo edited >>"$CLEANUP_REPO/cloud-results/old/report.md"
git -C "$CLEANUP_REPO" add -A
git -C "$CLEANUP_REPO" commit -qm modify-leak
MOD_LEAK=$(git -C "$CLEANUP_REPO" rev-parse HEAD)

ZERO=0000000000000000000000000000000000000000
fail=0

check() {
    local repo=$1 label=$2 want_rc=$3 stdin=$4 got_rc=0 out
    out=$(cd "$repo" && printf '%s' "$stdin" | "$HOOK" 2>&1) || got_rc=$?
    if [ "$got_rc" -eq "$want_rc" ]; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$got_rc want=$want_rc]: $label"
        printf '%s\n' "$out" | sed 's/^/     /'
        fail=1
    fi
}

ref() { printf 'refs/heads/x %s %s %s\n' "$1" "$2" "$ZERO"; }

check "$REPO" "empty stdin passes" 0 ""
check "$REPO" "clean feature push passes" 0 "$(ref "$CLEAN" refs/heads/feat/clean)"$'\n'
check "$REPO" "feature push adding cloud-results/ fails" 1 "$(ref "$LEAK" refs/heads/feat/leak)"$'\n'
check "$REPO" "cloud-test/* push adding cloud-results/ passes" 0 "$(ref "$LEAK" refs/heads/cloud-test/r1)"$'\n'
check "$REPO" "cloud-results/* push adding cloud-results/ passes" 0 "$(ref "$LEAK" refs/heads/cloud-results/task-1/r1)"$'\n'
check "$REPO" "bare cloud-results/ push adding cloud-results/ fails" 1 "$(ref "$LEAK" refs/heads/cloud-results/)"$'\n'
check "$REPO" "cloud-results-lookalike push adding cloud-results/ fails" 1 "$(ref "$LEAK" refs/heads/cloud-results-x)"$'\n'
check "$REPO" "develop push adding cloud-results/ fails" 1 "$(ref "$LEAK" refs/heads/develop)"$'\n'
check "$REPO" "ref delete passes" 0 "$(ref "$ZERO" refs/heads/feat/leak)"$'\n'
check "$REPO" "mixed cloud-results/* and feat/* fails" 1 "$(ref "$LEAK" refs/heads/cloud-results/task-1/r1)"$'\n'"$(ref "$LEAK" refs/heads/feat/leak)"$'\n'
check "$REPO" "annotated tag pointing to leaked commit fails" 1 "$(ref "$LEAK_TAG" refs/tags/v-leak)"$'\n'
check "$CLEANUP_REPO" "deleting leaked cloud-results/ file passes" 0 "$(ref "$CLEANUP" refs/heads/feat/cleanup)"$'\n'
check "$CLEANUP_REPO" "modifying leaked cloud-results/ file fails" 1 "$(ref "$MOD_LEAK" refs/heads/feat/modify-leak)"$'\n'

exit $fail
