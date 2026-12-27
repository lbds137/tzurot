#!/bin/bash
# Cloud-suite push verdict — called from .husky/pre-push.
#
# Reads git's pre-push stdin (one "<local ref> <local sha> <remote ref> <remote sha>"
# line per ref) and prints exactly ONE verdict word on stdout, always exiting 0:
#
#   scratch  every ref targets refs/heads/cloud-test/?* or
#            refs/heads/cloud-results/?* (at least one), a delete of such a ref
#            included: an untested push is allowed there because a cloud VM
#            runs the suite or stores a sibling report ref.
#   stamped  every ref is a non-delete whose local sha has a tree that a green
#            cloud suite run covered EXACTLY in this repo (a valid row in the
#            stamp file).
#   none     anything else: empty stdin, a mix of scratch and other refs, ANY
#            delete of a non-scratch ref (it never rides a scratch or stamped
#            verdict), a missing or unreadable stamp file, any git error. A
#            broken gate falls toward the full local gate, never toward
#            skipping it.
#
# The stamp parse mirrors deck-platform's push-gate (cloud_stamp_pass): tree
# equality only, four tab columns (tree, repo, run, UTC time) parsed field by
# field so an empty or truncated row cannot shift a value into place; the repo
# column must equal this checkout's repo name, the basename of the git common
# dir's parent, so worktrees and the main checkout agree.
#
# Stamp file: ${CLOUD_TEST_STAMP_FILE:-${XDG_STATE_HOME:-$HOME/.local/state}/cloud-test/green-trees.tsv}
# When CLOUD_TEST_STAMP_FILE, XDG_STATE_HOME and HOME are all unset or empty
# there is no stamp file (stamped is impossible); there is no /tmp fallback.
# Not verified here: that the cloud suite's scope equals the local gate's (the
# Python arm stays local).
# A stamp is tree-only and never expires: it vouches for the tree, not the host
# environment (the VM's PG/Redis versions, .env built from .env.example, CI=true);
# tests that branch on those can pass on the VM and fail locally.

set -uo pipefail
export GIT_OPTIONAL_LOCKS=0

stamp_file=${CLOUD_TEST_STAMP_FILE:-}
if [ -z "$stamp_file" ]; then
    if [ -n "${XDG_STATE_HOME:-}" ]; then
        stamp_file=$XDG_STATE_HOME/cloud-test/green-trees.tsv
    elif [ -n "${HOME:-}" ]; then
        stamp_file=$HOME/.local/state/cloud-test/green-trees.tsv
    fi
fi
zeros_re='^0+$'
# Computed once; an empty repo_name (rev-parse failed) makes stamp_pass fail closed for every ref.
repo_name=
if common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
    repo_name=$(basename "$(dirname -- "$common")")
fi

# stamp_pass SHA -> 0 iff a valid stamp row names SHA's tree in this repo.
stamp_pass() {
    local sha=$1 line tabs t r runid ts rem want
    [ -r "$stamp_file" ] || return 1
    want=$(git rev-parse -q --verify "$sha^{tree}" 2>/dev/null) || return 1
    [ -n "$repo_name" ] || return 1
    while IFS= read -r line || [ -n "$line" ]; do
        # Exactly three tabs (four columns): fewer is a truncated row, more is
        # an extra or trailing column.
        tabs=${line//[^$'\t']/}
        [ "${#tabs}" -eq 3 ] || continue
        t=${line%%$'\t'*}; rem=${line#*$'\t'}
        r=${rem%%$'\t'*}; rem=${rem#*$'\t'}
        runid=${rem%%$'\t'*}; ts=${rem#*$'\t'}
        [ -n "$t" ] && [ -n "$r" ] && [ -n "$runid" ] && [ -n "$ts" ] || continue
        [[ $ts =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || continue
        [[ $t =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || continue
        [ "$r" = "$repo_name" ] || continue
        [ "$t" = "$want" ] && return 0
    done <"$stamp_file"
    return 1
}

verdict() {
    local lref lsha rref rsha n=0 scratch=0 stamped=0 other_delete=0
    while read -r lref lsha rref rsha; do
        [ -n "$lsha" ] || continue
        if [[ $lsha =~ $zeros_re ]]; then
            # A delete counts as scratch only against a cloud-test/* or
            # cloud-results/* ref; any other delete poisons the whole push.
            case "$rref" in
                refs/heads/cloud-test/?* | refs/heads/cloud-results/?*) n=$((n + 1)); scratch=$((scratch + 1)) ;;
                *) other_delete=1 ;;
            esac
            continue
        fi
        n=$((n + 1))
        case "$rref" in
            refs/heads/cloud-test/?* | refs/heads/cloud-results/?*) scratch=$((scratch + 1)) ;;
        esac
        if stamp_pass "$lsha"; then stamped=$((stamped + 1)); fi
    done
    [ "$n" -gt 0 ] || { echo none; return; }
    [ "$other_delete" -eq 0 ] || { echo none; return; }
    if [ "$scratch" -eq "$n" ]; then echo scratch; return; fi
    if [ "$scratch" -eq 0 ] && [ "$stamped" -eq "$n" ]; then echo stamped; return; fi
    echo none
}

verdict
exit 0
