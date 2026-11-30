#!/bin/bash
# Fixture check for cloud-stamp-push-gate.sh — run after ANY edit to the hook.
#
# Pins every verdict arm (scratch | stamped | none) and each stamp-row
# validation branch (empty field, truncated row, bad ISO time, short tree,
# wrong repo column, extra column). Every case builds a THROWAWAY git repo under
# a mktemp dir with two commits (two distinct trees) and points
# CLOUD_TEST_STAMP_FILE at a fixture file; the real repo and the real stamp
# file are never read.
#
# Usage: .claude/hooks/cloud-stamp-push-gate.probe.sh   (from anywhere)

set -uo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOOK="$SCRIPT_DIR/cloud-stamp-push-gate.sh"

TMPDIR_PROBE=$(mktemp -d)
trap 'rm -rf "$TMPDIR_PROBE"' EXIT

REPO="$TMPDIR_PROBE/probe-repo"
mkdir -p "$REPO"
git -C "$REPO" init -q
git -C "$REPO" config user.email probe@example.invalid
git -C "$REPO" config user.name probe
git -C "$REPO" config commit.gpgsign false
echo one >"$REPO/a"
git -C "$REPO" add -A
git -C "$REPO" commit -qm one
SHA1=$(git -C "$REPO" rev-parse HEAD)
TREE1=$(git -C "$REPO" rev-parse 'HEAD^{tree}')
echo two >"$REPO/a"
git -C "$REPO" add -A
git -C "$REPO" commit -qm two
SHA2=$(git -C "$REPO" rev-parse HEAD)
TREE2=$(git -C "$REPO" rev-parse 'HEAD^{tree}')
ZERO=0000000000000000000000000000000000000000
TS=2026-11-29T01:02:03Z
T=$'\t'

fail=0
n=0

# check LABEL WANT STAMP_CONTENT|@missing STDIN
check() {
    local label=$1 want=$2 stamp=$3 stdin=$4 got
    n=$((n + 1))
    local sf="$TMPDIR_PROBE/stamp-$n.tsv"
    if [ "$stamp" != "@missing" ]; then printf '%s' "$stamp" >"$sf"; fi
    got=$(cd "$REPO" && printf '%s' "$stdin" | CLOUD_TEST_STAMP_FILE="$sf" "$HOOK" 2>/dev/null)
    if [ "$got" = "$want" ]; then
        echo "ok: $label"
    else
        echo "FAIL [want=$want got=${got:-<empty>}]: $label"
        fail=1
    fi
}

ref() { printf 'refs/heads/x %s %s %s\n' "$1" "$2" "$ZERO"; }
GOOD1="$TREE1${T}probe-repo${T}run-1${T}$TS"$'\n'
GOOD2="$TREE2${T}probe-repo${T}run-2${T}$TS"$'\n'

check "scratch ref only" scratch "" "$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'
check "scratch ref with an unstamped tree is still scratch" scratch "" "$(ref "$SHA2" refs/heads/cloud-test/deep/b)"$'\n'
check "bare cloud-test/ with no name is not scratch" none "" "$(ref "$SHA1" refs/heads/cloud-test/)"$'\n'
check "cloud-test-lookalike branch is not scratch" none "" "$(ref "$SHA1" refs/heads/cloud-test-x)"$'\n'
check "scratch plus delete line is scratch" scratch "" "$(ref "$ZERO" refs/heads/gone)"$'\n'"$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'
check "mix of scratch and non-scratch is none" none "" "$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'"$(ref "$SHA2" refs/heads/feat/x)"$'\n'
check "mix of scratch and stamped is none" none "$GOOD1" "$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'"$(ref "$SHA1" refs/heads/feat/x)"$'\n'

check "stamped tree is stamped" stamped "$GOOD1" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "stamped tree among other rows" stamped "$GOOD2$GOOD1" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "stamp row without trailing newline" stamped "${GOOD1%$'\n'}" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "two refs both stamped" stamped "$GOOD1$GOOD2" "$(ref "$SHA1" refs/heads/feat/a)"$'\n'"$(ref "$SHA2" refs/heads/feat/b)"$'\n'
check "two refs, one stamped one not" none "$GOOD1" "$(ref "$SHA1" refs/heads/feat/a)"$'\n'"$(ref "$SHA2" refs/heads/feat/b)"$'\n'
check "stamped plus delete line is stamped" stamped "$GOOD1" "$(ref "$ZERO" refs/heads/gone)"$'\n'"$(ref "$SHA1" refs/heads/feat/a)"$'\n'
check "unstamped tree is none" none "$GOOD1" "$(ref "$SHA2" refs/heads/feat/x)"$'\n'

check "empty stdin is none" none "$GOOD1" ""
check "delete-only stdin is none" none "$GOOD1" "$(ref "$ZERO" refs/heads/gone)"$'\n'
check "missing stamp file is none" none "@missing" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "empty stamp file is none" none "" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "unresolvable local sha is none" none "$GOOD1" "$(ref 1111111111111111111111111111111111111111 refs/heads/feat/x)"$'\n'

check "wrong repo column is none" none "$TREE1${T}other-repo${T}run-1${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "bad ISO time (no Z) is none" none "$TREE1${T}probe-repo${T}run-1${T}2026-11-29T01:02:03"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "bad ISO time (date only) is none" none "$TREE1${T}probe-repo${T}run-1${T}2026-11-29"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "short tree column is none" none "${TREE1:0:39}${T}probe-repo${T}run-1${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "uppercase tree column is none" none "$(printf '%s' "$TREE1" | tr a-f A-F)${T}probe-repo${T}run-1${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "empty run column is none" none "$TREE1${T}probe-repo${T}${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "empty repo column is none" none "$TREE1${T}${T}run-1${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "truncated row (three columns) is none" none "$TREE1${T}probe-repo${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "truncated row (tree only) is none" none "$TREE1"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "extra fifth column is none" none "$TREE1${T}probe-repo${T}run-1${T}$TS${T}extra"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "a bad row does not hide a later good row" stamped "$TREE1${T}other-repo${T}run-0${T}$TS"$'\n'"$GOOD1" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'

exit $fail
