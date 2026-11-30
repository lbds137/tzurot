#!/bin/bash
# Cloud-suite push verdict — called from .husky/pre-push.
#
# Reads git's pre-push stdin (one "<local ref> <local sha> <remote ref> <remote sha>"
# line per ref) and prints exactly ONE verdict word on stdout, always exiting 0:
#
#   scratch  every non-delete ref targets refs/heads/cloud-test/?* (at least one):
#            an untested push is allowed there because a cloud VM runs the suite.
#   stamped  every non-delete ref's local sha has a tree that a green cloud suite
#            run covered EXACTLY in this repo (a valid row in the stamp file).
#   none     anything else: empty stdin, a mix of scratch and other refs, a
#            missing or unreadable stamp file, any git error. A broken gate
#            falls toward the full local gate, never toward skipping it.
#
# The stamp parse mirrors deck-platform's push-gate (cloud_stamp_pass): tree
# equality only, four tab columns (tree, repo, run, UTC time) parsed field by
# field so an empty or truncated row cannot shift a value into place; the repo
# column must equal this checkout's repo name, the basename of the git common
# dir's parent, so worktrees and the main checkout agree.
#
# Stamp file: ${CLOUD_TEST_STAMP_FILE:-${XDG_STATE_HOME:-${HOME:-/tmp}/.local/state}/cloud-test/green-trees.tsv}
# Delete lines (local sha all zeros) are ignored. Not verified here: that the
# cloud suite's scope equals the local gate's (the Python arm stays local).

set -uo pipefail
export GIT_OPTIONAL_LOCKS=0

stamp_file=${CLOUD_TEST_STAMP_FILE:-${XDG_STATE_HOME:-${HOME:-/tmp}/.local/state}/cloud-test/green-trees.tsv}
zeros_re='^0+$'

# stamp_pass SHA -> 0 iff a valid stamp row names SHA's tree in this repo.
stamp_pass() {
    local sha=$1 line t r runid ts rem want common repo_name
    [ -r "$stamp_file" ] || return 1
    want=$(git rev-parse -q --verify "$sha^{tree}" 2>/dev/null) || return 1
    common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
    repo_name=$(basename "$(dirname -- "$common")")
    while IFS= read -r line || [ -n "$line" ]; do
        t=${line%%$'\t'*}; rem=${line#*$'\t'}
        r=${rem%%$'\t'*}; rem=${rem#*$'\t'}
        runid=${rem%%$'\t'*}; ts=${rem#*$'\t'}
        [ -n "$t" ] && [ -n "$r" ] && [ -n "$runid" ] && [ -n "$ts" ] || continue
        [[ $ts != *$'\t'* ]] || continue
        # A three-column row has no tab left after the repo field, so the run
        # and time parameter expansions both return the same last field.
        [ "$runid" != "$ts" ] || continue
        [[ $ts =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || continue
        [[ $t =~ ^[0-9a-f]{40,64}$ ]] || continue
        [ "$r" = "$repo_name" ] || continue
        [ "$t" = "$want" ] && return 0
    done <"$stamp_file"
    return 1
}

verdict() {
    local lref lsha rref rsha n=0 scratch=0 stamped=0
    while read -r lref lsha rref rsha; do
        [ -n "$lsha" ] || continue
        [[ $lsha =~ $zeros_re ]] && continue
        n=$((n + 1))
        case "$rref" in
            refs/heads/cloud-test/?*) scratch=$((scratch + 1)) ;;
        esac
        if stamp_pass "$lsha"; then stamped=$((stamped + 1)); fi
    done
    [ "$n" -gt 0 ] || { echo none; return; }
    if [ "$scratch" -eq "$n" ]; then echo scratch; return; fi
    if [ "$scratch" -eq 0 ] && [ "$stamped" -eq "$n" ]; then echo stamped; return; fi
    echo none
}

verdict
exit 0
