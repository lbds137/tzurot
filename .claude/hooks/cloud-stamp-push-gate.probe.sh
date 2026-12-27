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
check "scratch plus delete of a non-scratch ref is none" none "" "$(ref "$ZERO" refs/heads/gone)"$'\n'"$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'
check "scratch plus delete of a scratch ref is scratch" scratch "" "$(ref "$ZERO" refs/heads/cloud-test/gone)"$'\n'"$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'
check "deleting a cloud-test ref alone is scratch" scratch "" "$(ref "$ZERO" refs/heads/cloud-test/x)"$'\n'
check "deleting develop alone is none" none "" "$(ref "$ZERO" refs/heads/develop)"$'\n'
check "deleting develop beside a scratch push is none" none "" "$(ref "$ZERO" refs/heads/develop)"$'\n'"$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'
check "deleting a non-scratch ref beside a stamped push is none" none "$GOOD1" "$(ref "$ZERO" refs/heads/gone)"$'\n'"$(ref "$SHA1" refs/heads/feat/a)"$'\n'
check "mix of scratch and non-scratch is none" none "" "$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'"$(ref "$SHA2" refs/heads/feat/x)"$'\n'
check "mix of scratch and stamped is none" none "$GOOD1" "$(ref "$SHA1" refs/heads/cloud-test/a)"$'\n'"$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "cloud-results ref only is scratch" scratch "" "$(ref "$SHA1" refs/heads/cloud-results/task-1/r1)"$'\n'
check "bare cloud-results/ with no name is not scratch" none "" "$(ref "$SHA1" refs/heads/cloud-results/)"$'\n'
check "cloud-results-lookalike branch is not scratch" none "" "$(ref "$SHA1" refs/heads/cloud-results-x)"$'\n'
check "deleting a cloud-results ref alone is scratch" scratch "" "$(ref "$ZERO" refs/heads/cloud-results/task-1/r1)"$'\n'
check "mix of cloud-results and cloud-test is scratch" scratch "" "$(ref "$SHA1" refs/heads/cloud-results/task-1/r1)"$'\n'"$(ref "$SHA2" refs/heads/cloud-test/a)"$'\n'
check "mix of cloud-results and feat is none" none "" "$(ref "$SHA1" refs/heads/cloud-results/task-1/r1)"$'\n'"$(ref "$SHA2" refs/heads/feat/x)"$'\n'

check "stamped tree is stamped" stamped "$GOOD1" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "stamped tree among other rows" stamped "$GOOD2$GOOD1" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "stamp row without trailing newline" stamped "${GOOD1%$'\n'}" "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "two refs both stamped" stamped "$GOOD1$GOOD2" "$(ref "$SHA1" refs/heads/feat/a)"$'\n'"$(ref "$SHA2" refs/heads/feat/b)"$'\n'
check "two refs, one stamped one not" none "$GOOD1" "$(ref "$SHA1" refs/heads/feat/a)"$'\n'"$(ref "$SHA2" refs/heads/feat/b)"$'\n'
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
check "a row with a trailing tab is none" none "$TREE1${T}probe-repo${T}run-1${T}$TS${T}"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "a 41-hex tree column is none" none "${TREE1}0${T}probe-repo${T}run-1${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'
check "a commit sha in the tree column is none" none "$SHA1${T}probe-repo${T}run-1${T}$TS"$'\n' "$(ref "$SHA1" refs/heads/feat/x)"$'\n'

# Annotated tag: the pushed sha is the tag object; its tree still resolves.
git -C "$REPO" tag -a -m probe v-probe "$SHA1"
TAGSHA=$(git -C "$REPO" rev-parse v-probe)
check "annotated tag push of a stamped tree is stamped" stamped "$GOOD1" "$(ref "$TAGSHA" refs/tags/v-probe)"$'\n'

# Linked worktree: the repo column must still be the main repo's name, not the
# worktree folder's. The folder name differs from probe-repo on purpose, so a
# gate that reads the toplevel basename fails here. Removed with the temp dir.
WT="$TMPDIR_PROBE/linked-checkout"
git -C "$REPO" worktree add -q --detach "$WT" "$SHA1"
n=$((n + 1))
WT_STAMP="$TMPDIR_PROBE/stamp-wt.tsv"
printf '%s' "$GOOD1" >"$WT_STAMP"
got=$(cd "$WT" && printf '%s\n' "$(ref "$SHA1" refs/heads/feat/x)" | CLOUD_TEST_STAMP_FILE="$WT_STAMP" "$HOOK" 2>/dev/null)
if [ "$got" = stamped ]; then echo "ok: linked worktree with a stamped tree is stamped"; else echo "FAIL [want=stamped got=${got:-<empty>}]: linked worktree with a stamped tree is stamped"; fail=1; fi

# check_env LABEL WANT ENV...: no CLOUD_TEST_STAMP_FILE; HOME, XDG_STATE_HOME
# are cleared, then set from the ENV args (fake paths under the probe tmp dir).
check_env() {
    local label=$1 want=$2 got; shift 2
    n=$((n + 1))
    got=$(cd "$REPO" && printf '%s\n' "$(ref "$SHA1" refs/heads/feat/x)" \
        | env -u CLOUD_TEST_STAMP_FILE -u XDG_STATE_HOME -u HOME "$@" "$HOOK" 2>/dev/null)
    if [ "$got" = "$want" ]; then echo "ok: $label"; else echo "FAIL [want=$want got=${got:-<empty>}]: $label"; fail=1; fi
}
XDG_DIR="$TMPDIR_PROBE/xdg"; mkdir -p "$XDG_DIR/cloud-test"
printf '%s' "$GOOD1" >"$XDG_DIR/cloud-test/green-trees.tsv"
HOME_DIR="$TMPDIR_PROBE/home"; mkdir -p "$HOME_DIR/.local/state/cloud-test"
printf '%s' "$GOOD1" >"$HOME_DIR/.local/state/cloud-test/green-trees.tsv"
check_env "default path: XDG_STATE_HOME stamp is stamped" stamped "XDG_STATE_HOME=$XDG_DIR"
check_env "default path: HOME/.local/state stamp is stamped" stamped "HOME=$HOME_DIR"
check_env "all stamp env unset is none (no /tmp fallback)" none
check_env "empty HOME and XDG_STATE_HOME is none" none HOME= XDG_STATE_HOME=

exit $fail
