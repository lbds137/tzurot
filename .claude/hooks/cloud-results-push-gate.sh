#!/bin/bash
# Reject pushes touching cloud-results/ on refs outside cloud-test/* and cloud-results/*.
# Called from .husky/pre-push before the scratch/ branch-name skip.
#
# Reads git's pre-push stdin ("<local ref> <local sha> <remote ref> <remote sha>").
# Allowed:
#   - empty lines and ref deletes (local sha all zeros)
#   - refs/heads/cloud-test/?* and refs/heads/cloud-results/?*
#   - deleting a previously leaked cloud-results/ file (--diff-filter=AMCRT)
#
# Fails closed (exit 1) when any other pushed ref adds, modifies, copies,
# renames, or type-changes a path under cloud-results/.

set -uo pipefail
export GIT_OPTIONAL_LOCKS=0

zeros_re='^0+$'
RED='\033[0;31m'
NC='\033[0m'

find_base() {
    local commit=$1 rsha=$2
    if git rev-parse -q --verify origin/develop >/dev/null 2>&1; then
        git merge-base "$commit" origin/develop 2>/dev/null && return 0
    fi
    if git rev-parse -q --verify origin/main >/dev/null 2>&1; then
        git merge-base "$commit" origin/main 2>/dev/null && return 0
    fi
    if [[ ! $rsha =~ $zeros_re ]] && git cat-file -e "$rsha^{commit}" 2>/dev/null; then
        echo "$rsha"
        return 0
    fi
    return 1
}

fail=0
while read -r lref lsha rref rsha; do
    [ -n "${lsha:-}" ] || continue
    [[ $lsha =~ $zeros_re ]] && continue
    case "${rref:-}" in
        refs/heads/cloud-test/?* | refs/heads/cloud-results/?*) continue ;;
    esac

    commit=$(git rev-parse -q --verify "$lsha^{commit}" 2>/dev/null) || continue

    if base=$(find_base "$commit" "${rsha:-}"); then
        bad=$(git -c core.quotepath=false diff --name-only --diff-filter=AMCRT "$base" "$commit" 2>/dev/null | grep '^cloud-results/' || true)
    else
        bad=$(git -c core.quotepath=false ls-tree -r --name-only "$commit" 2>/dev/null | grep '^cloud-results/' || true)
    fi

    if [ -n "$bad" ]; then
        printf "${RED}✖ Ref '%s' touches cloud-results/ (allowed only on cloud-test/* and cloud-results/*):${NC}\n" "$rref" >&2
        printf '%s\n' "$bad" | sed 's/^/  /' >&2
        fail=1
    fi
done

exit "$fail"
