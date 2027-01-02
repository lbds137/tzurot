#!/bin/bash
# Fixture check for .husky/pre-push — run after ANY edit to the hook.
#
# PARTIAL BY DESIGN. The probe pins three decisions the hook makes for a push:
# which path it takes (docs-only early exit or the code path), what it asks
# turbo to run (whether --filter scopes it to changed packages), and how the
# resource profile reaches the turbo run: the hook evals `pnpm ops
# resource:env --format sh` BEFORE its own `export CI=true`, applies the
# eval'd exports (throttle knobs reach the turbo line; the resolver's profile
# line is echoed), and adds `--concurrency=$TURBO_CONCURRENCY` when the
# resolver exported one. The pnpm stub answers `resource:env` from its own
# invocation env (CI-reactive, plus an explicit RESOURCE_PROFILE=full from the
# env or the cwd .env), so the ordering is pinned: a hook that evals after its
# own `export CI=true` receives full-profile exports and fails the
# low-exports assertions. The stub also logs the RESOURCE_PROFILE /
# NODE_OPTIONS each later pnpm call sees, so the eval'd exports are asserted,
# not assumed; a failing resource:env must fail the push. The .env VALUE
# parsing itself (quotes, comments, CR, last-line-wins) and the
# main-checkout fallback live in packages/tooling's envFile reader now —
# pinned by its TS tests, not here. What the cloud-suite verdict
# (cloud-stamp-push-gate.sh, fed git's stdin ref lines) skips: everything for a
# cloud-test/* scratch push, steps 4-11 for a stamped tree (the Python arm
# still runs), nothing for an unstamped tree. `pnpm` and `uv`
# are stubbed to log their arguments, so the probe does not run the real gates
# and cannot tell whether build, lint, test, ruff, mypy or pytest pass.
#
# Every case builds a THROWAWAY git repo under a mktemp dir, copies the real
# hook in, makes one commit that changes one file, and runs the hook copy with
# `pnpm` and `uv` stubs first on PATH. Git is real and is not stubbed. The real
# repo is only read, never written.
#
# Every case is a first push (the fixture branch has no upstream), so step 2's
# merge-base branch runs. The `@{u}` branch and the fallbacks used when
# `origin/develop` is missing are not covered.
#
# Usage: .claude/hooks/husky-pre-push.probe.sh   (from anywhere)

set -uo pipefail
# An inherited GIT_DIR would point the fixture's git calls at another repo.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
# An inherited CI would flip the resource:env stub to full-profile exports and
# an inherited NODE_OPTIONS or profile key would leak into the eval'd state;
# the ordering under test is the hook's OWN `export CI=true`, which only fires
# after the eval when the eval sits in the wrong place.
unset CI NODE_OPTIONS RESOURCE_PROFILE LOW_RESOURCE_MODE TURBO_CONCURRENCY VITEST_MAX_WORKERS

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
HOOK_SRC="$REPO_ROOT/.husky/pre-push"
TRACKER_SRC="$REPO_ROOT/.claude/hooks/tracker-dirty-push-gate.sh"
CLOUD_SRC="$REPO_ROOT/.claude/hooks/cloud-stamp-push-gate.sh"
CLOUD_RESULTS_SRC="$REPO_ROOT/.claude/hooks/cloud-results-push-gate.sh"

TMPDIR_PROBE=$(mktemp -d)
cleanup() { rm -rf "$TMPDIR_PROBE"; }
trap cleanup EXIT

STUB_DIR="$TMPDIR_PROBE/stub"
mkdir -p "$STUB_DIR"
cat >"$STUB_DIR/pnpm" <<'STUB'
#!/bin/sh
echo "$*" >>"$PNPM_STUB_LOG"
case "$*" in *"${PNPM_STUB_FAIL:-@none@}"*) exit 1 ;; esac
# PNPM_STUB_EMPTY: exit 0 with NO output on the matching call — drives the
# hook's `[ -z "$PROFILE_ENV" ]` arm, which the exit-1 mode above cannot
# reach (that one drives the `!` arm of the same check).
case "$*" in *"${PNPM_STUB_EMPTY:-@none@}"*) exit 0 ;; esac
# The hook evals `pnpm ops resource:env --format sh`; answer with canned
# exports derived from THIS stub's own invocation env, so the hook's eval
# ordering stays testable: a truthy CI resolves full (a hook that evals after
# its own `export CI=true` receives these and fails the low-exports
# assertions), an explicit RESOURCE_PROFILE=full (env or the cwd .env) also
# resolves full with no throttle knobs, and everything else resolves low with
# the low profile's knobs.
case "$*" in
    *"resource:env"*)
        profile="${RESOURCE_PROFILE:-}"
        if [ -z "$profile" ] && [ -f .env ]; then
            profile=$(grep -E '^RESOURCE_PROFILE=' .env | tail -n 1 | cut -d '=' -f2- | tr -d '\r')
        fi
        if [ -n "$CI" ] || [ "$profile" = full ]; then
            if [ "$profile" = full ]; then
                trigger=RESOURCE_PROFILE
            else
                trigger=CI
            fi
            printf '%s\n' \
                "# resource profile: full ($trigger) - turbo default, vitest 3" \
                "export RESOURCE_PROFILE='full'" \
                "export VITEST_MAX_WORKERS='3'"
        else
            printf '%s\n' \
                "# resource profile: low (auto: 14.5 GiB total memory) - turbo 1, vitest 2, heap 3072 MB" \
                "export RESOURCE_PROFILE='low'" \
                "export VITEST_MAX_WORKERS='2'" \
                "export TURBO_CONCURRENCY='1'" \
                "export NODE_OPTIONS='--max-old-space-size=3072'"
        fi
        exit 0
        ;;
esac
echo "RP=${RESOURCE_PROFILE:-}" >>"$PNPM_STUB_LOG"
echo "NO=${NODE_OPTIONS:-}" >>"$PNPM_STUB_LOG"
exit 0
STUB
chmod +x "$STUB_DIR/pnpm"
cat >"$STUB_DIR/uv" <<'STUB'
#!/bin/sh
echo "$*" >>"$PNPM_STUB_LOG"
exit 0
STUB
chmod +x "$STUB_DIR/uv"

fail=0
n=0

# Build a fresh fixture repo at $1 where the only change on fix/probe is file $2.
build_repo() {
    local repo="$1" file="$2"
    mkdir -p "$repo/.husky" "$repo/.claude/hooks"
    cp "$HOOK_SRC" "$repo/.husky/pre-push"
    cp "$TRACKER_SRC" "$repo/.claude/hooks/tracker-dirty-push-gate.sh"
    cp "$CLOUD_SRC" "$repo/.claude/hooks/cloud-stamp-push-gate.sh"
    cp "$CLOUD_RESULTS_SRC" "$repo/.claude/hooks/cloud-results-push-gate.sh"
    git -C "$repo" init -q
    git -C "$repo" config user.email probe@example.invalid
    git -C "$repo" config user.name probe
    git -C "$repo" config commit.gpgsign false
    echo base >"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -qm base
    git -C "$repo" update-ref refs/remotes/origin/develop HEAD
    git -C "$repo" checkout -qb fix/probe
    mkdir -p "$repo/$(dirname "$file")"
    echo change >"$repo/$file"
    git -C "$repo" add -A
    git -C "$repo" commit -qm change
}

# check LABEL FILE PATH FILTER
#   PATH:   full (turbo run build lint test, and no `ruff check` line in the log)
#         | docs (lines:check, no turbo)
#         | python (turbo run AND a `ruff check` line: the Python block ran)
#   FILTER: filter (--filter=...[origin/develop]) | nofilter (no --filter) | none
#         | none asserts nothing about the filter; every python row uses it
check() {
    local label="$1" file="$2" want_path="$3" want_filter="$4"
    n=$((n + 1))
    local repo="$TMPDIR_PROBE/case-$n"
    local log="$TMPDIR_PROBE/case-$n.pnpm.log"
    local out="$TMPDIR_PROBE/case-$n.out"
    build_repo "$repo" "$file"

    local rc=0
    (cd "$repo" && PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push </dev/null) >"$out" 2>&1 || rc=$?
    touch "$log"

    local turbo_line
    turbo_line=$(grep -F 'turbo run build lint test' "$log" | head -n 1)

    local path_ok=0 filter_ok=0
    if [ "$want_path" = full ]; then
        [ -n "$turbo_line" ] && ! grep -q 'ruff check' "$log" && path_ok=1
    elif [ "$want_path" = python ]; then
        [ -n "$turbo_line" ] && grep -q 'ruff check' "$log" && path_ok=1
    elif ! grep -q turbo "$log" && grep -q 'ops lines:check' "$log"; then
        path_ok=1
    fi

    case "$want_filter" in
        filter)
            [[ "$turbo_line" == *"--filter=...[origin/develop]"* ]] && filter_ok=1
            ;;
        nofilter)
            [ -n "$turbo_line" ] && [[ "$turbo_line" != *"--filter"* ]] && filter_ok=1
            ;;
        none)
            filter_ok=1
            ;;
    esac

    if [ "$rc" = 0 ] && [ "$path_ok" = 1 ] && [ "$filter_ok" = 1 ]; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$rc want=0 | path=$want_path ok=$path_ok | filter=$want_filter ok=$filter_ok | turbo: ${turbo_line:-<none>}]: $label"
        sed 's/^/     out: /' "$out"
        fail=1
    fi
}

# check_profile_env LABEL MAIN_ENV WT_ENV WANT [PROFILE_ENV_VALUE]
#   MAIN_ENV / WT_ENV: the .env file body for the main checkout / the linked
#   worktree, or "-" for no .env file. WANT: throttled | unthrottled.
#   The hook resolves its profile through the CI-reactive resource:env stub
#   (which also honours an explicit RESOURCE_PROFILE=full from its env or the
#   cwd .env); the probe strips inherited CI/NODE_OPTIONS/profile keys, so a
#   case with no flags resolves the stub's low answer. Pushes run from a
#   linked worktree (or, when WT_ENV is the sentinel "@main", from the main
#   checkout itself, with no worktree created). throttled asserts
#   --concurrency=1 in the turbo line, the resolver's profile line echoed in
#   the hook output, and the stub log carrying RP=low and the heap cap (the
#   eval'd exports, as later pnpm calls see them). unthrottled asserts no
#   --concurrency in the turbo line, no heap cap anywhere in the log, and
#   RP=full present (the stub answered full and the hook eval'd it).
#   Optional $5: a RESOURCE_PROFILE value exported into the hook's
#   environment (default: unset). Optional $6: the expected full-profile
#   trigger the stub names in its echoed profile line (e.g. RESOURCE_PROFILE);
#   when set, the hook output must carry "full (<$6>)".
check_profile_env() {
    local label="$1" main_env="$2" wt_env="$3" want="$4" env_value="${5:-}" want_trigger="${6:-}"
    n=$((n + 1))
    local repo="$TMPDIR_PROBE/case-$n"
    local wt="$TMPDIR_PROBE/case-$n-wt"
    local log="$TMPDIR_PROBE/case-$n.pnpm.log"
    local out="$TMPDIR_PROBE/case-$n.out"
    build_repo "$repo" "services/x/src/a.ts"
    if [ "$wt_env" = "@main" ]; then
        wt="$repo"
    else
        git -C "$repo" worktree add -q "$wt" -b fix/probe-wt
        mkdir -p "$wt/services/x/src"
        echo change-wt >"$wt/services/x/src/b.ts"
        git -C "$wt" add -A
        git -C "$wt" commit -qm "change in worktree"
    fi
    # .env is written after the commits so the fixture never tracks it.
    [ "$main_env" = "-" ] || printf '%s\n' "$main_env" >"$repo/.env"
    { [ "$wt_env" = "-" ] || [ "$wt_env" = "@main" ]; } || printf '%s\n' "$wt_env" >"$wt/.env"

    local rc=0
    local env_arg=(-u RESOURCE_PROFILE)
    [ -z "$env_value" ] || env_arg=("RESOURCE_PROFILE=$env_value")
    (cd "$wt" && env "${env_arg[@]}" PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push </dev/null) >"$out" 2>&1 || rc=$?
    touch "$log"

    local turbo_line
    turbo_line=$(grep -F 'turbo run build lint test' "$log" | head -n 1)

    local ok=0
    if [ -n "$turbo_line" ]; then
        if [ "$want" = throttled ]; then
            [[ "$turbo_line" == *"--concurrency=1"* ]] \
                && grep -qF 'resource profile: low' "$out" \
                && grep -qx 'RP=low' "$log" \
                && grep -qx 'NO=--max-old-space-size=3072' "$log" && ok=1
        else
            [[ "$turbo_line" != *"--concurrency"* ]] \
                && ! grep -q 'max-old-space-size' "$log" \
                && grep -qx 'RP=full' "$log" && ok=1
        fi
    fi

    if [ "$rc" = 0 ] && [ "$ok" = 1 ] \
        && { [ -z "$want_trigger" ] || grep -qF "full ($want_trigger)" "$out"; }; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$rc want=0 | want=$want ok=$ok | trigger=${want_trigger:-<none>} | turbo: ${turbo_line:-<none>}]: $label"
        sed 's/^/     out: /' "$out"
        fail=1
    fi
}

# check_resource_fail SHELL LABEL [MODE]
#   A resource:env stub failure (an invalid profile value in the real
#   resolver) must fail the push: the hook exits 1 with its resolution-error
#   message instead of running unthrottled. SHELL is the shell invocation the
#   hook runs under ("sh" plain; husky's real invocation is `sh -e`, pinned by
#   this helper's second call below). MODE selects how the stub answers the
#   resource:env call: fail (default) exits 1 — the `!` arm of the hook's
#   check; empty exits 0 with no output — the `[ -z "$PROFILE_ENV" ]` arm.
#   Assertions are identical for both: rc=1 and the resolution-error banner.
check_resource_fail() {
    local shell="$1" label="$2" mode="${3:-fail}"
    local stub_env=("PNPM_STUB_FAIL=resource:env")
    [ "$mode" = empty ] && stub_env=("PNPM_STUB_EMPTY=resource:env")
    n=$((n + 1))
    local repo="$TMPDIR_PROBE/case-$n"
    local log="$TMPDIR_PROBE/case-$n.pnpm.log"
    local out="$TMPDIR_PROBE/case-$n.out"
    build_repo "$repo" "services/x/src/a.ts"

    local rc=0
    # $shell is unquoted on purpose: it carries an invocation like "sh -e",
    # which must word-split into the shell and its flag.
    (cd "$repo" && PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" env "${stub_env[@]}" $shell .husky/pre-push </dev/null) >"$out" 2>&1 || rc=$?
    touch "$log"

    if [ "$rc" = 1 ] && grep -qF 'Resource profile resolution failed' "$out"; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$rc want=1 | message ok=$(grep -qF 'Resource profile resolution failed' "$out" && echo 1 || echo 0)]: $label"
        sed 's/^/     out: /' "$out"
        fail=1
    fi
}

# check_cloud LABEL FILE STAMP REFTYPE WANT
#   Pushes HEAD of a fixture whose one change is FILE, feeding git's pre-push
#   stdin line for REFTYPE: scratch (remote ref refs/heads/cloud-test/probe) or
#   branch (refs/heads/fix/probe). STAMP: yes (a valid stamp row for HEAD's
#   tree, repo name = the fixture dir's basename) | no (a row for another tree).
#   WANT: skipall (exit 0, the pnpm/uv stub never called) | pyonly (no turbo,
#   env-example guard and ruff ran) | jsskip (no turbo, no ruff; env-example
#   guard ran) | full (turbo ran).
check_cloud() {
    local label="$1" file="$2" stamp="$3" reftype="$4" want="$5"
    n=$((n + 1))
    local repo="$TMPDIR_PROBE/case-$n"
    local log="$TMPDIR_PROBE/case-$n.pnpm.log"
    local out="$TMPDIR_PROBE/case-$n.out"
    local sf="$TMPDIR_PROBE/case-$n.stamp.tsv"
    build_repo "$repo" "$file"
    local head tree rref
    head=$(git -C "$repo" rev-parse HEAD)
    tree=$(git -C "$repo" rev-parse 'HEAD^{tree}')
    if [ "$stamp" = yes ]; then
        printf '%s\t%s\t%s\t%s\n' "$tree" "case-$n" run-1 2026-11-29T01:02:03Z >"$sf"
    else
        printf '%s\t%s\t%s\t%s\n' "$(git -C "$repo" rev-parse 'HEAD~1^{tree}')" "case-$n" run-1 2026-11-29T01:02:03Z >"$sf"
    fi
    if [ "$reftype" = scratch ]; then rref=refs/heads/cloud-test/probe; else rref=refs/heads/fix/probe; fi

    local rc=0
    (cd "$repo" && printf 'refs/heads/fix/probe %s %s 0000000000000000000000000000000000000000\n' "$head" "$rref" \
        | CLOUD_TEST_STAMP_FILE="$sf" PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push) >"$out" 2>&1 || rc=$?
    touch "$log"

    local ok=0
    case "$want" in
        skipall) [ ! -s "$log" ] && ok=1 ;;
        pyonly) ! grep -q turbo "$log" && grep -q 'ops guard:env-example' "$log" && grep -q 'ruff check' "$log" && ok=1 ;;
        jsskip) ! grep -q turbo "$log" && ! grep -q 'knip:dead' "$log" && ! grep -q depcruise "$log" \
            && ! grep -q 'ruff check' "$log" && grep -q 'ops guard:env-example' "$log" && ok=1 ;;
        full) grep -qF 'turbo run build lint test' "$log" && grep -q depcruise "$log" && ok=1 ;;
    esac

    if [ "$rc" = 0 ] && [ "$ok" = 1 ]; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$rc want=0 | want=$want ok=$ok]: $label"
        sed 's/^/     log: /' "$log"
        sed 's/^/     out: /' "$out"
        fail=1
    fi
}

# check_cloud_edge LABEL MODE WANT_RC WANT_LOG [WANT_ABSENT]
#   A stamped code push (valid stamp row for HEAD's tree) with one twist MODE:
#   plain | wfsync-fails (pnpm stub exits 1 on guard:workflow-sync) |
#   bad-branch (branch renamed to one the name check rejects) |
#   verdict-missing (cloud-stamp-push-gate.sh deleted from the fixture) |
#   verdict-fails (that script replaced by `exit 1`).
#   WANT_RC: expected exit code. WANT_LOG: a fixed string that must appear in
#   the pnpm/uv stub log (empty = no check); WANT_ABSENT (optional): one that
#   must not appear.
check_cloud_edge() {
    local label="$1" mode="$2" want_rc="$3" want_log="$4" want_absent="${5:-}"
    n=$((n + 1))
    local repo="$TMPDIR_PROBE/case-$n"
    local log="$TMPDIR_PROBE/case-$n.pnpm.log"
    local out="$TMPDIR_PROBE/case-$n.out"
    local sf="$TMPDIR_PROBE/case-$n.stamp.tsv"
    build_repo "$repo" "services/x/src/a.ts"
    local head tree
    head=$(git -C "$repo" rev-parse HEAD)
    tree=$(git -C "$repo" rev-parse 'HEAD^{tree}')
    printf '%s\t%s\t%s\t%s\n' "$tree" "case-$n" run-1 2026-11-29T01:02:03Z >"$sf"
    case "$mode" in
        bad-branch) git -C "$repo" branch -m badname ;;
        verdict-missing) rm "$repo/.claude/hooks/cloud-stamp-push-gate.sh" ;;
        verdict-fails) printf '#!/bin/sh\nexit 1\n' >"$repo/.claude/hooks/cloud-stamp-push-gate.sh" ;;
    esac
    local fail_match=""
    [ "$mode" != wfsync-fails ] || fail_match="guard:workflow-sync"

    local rc=0
    (cd "$repo" && printf 'refs/heads/x %s refs/heads/fix/probe 0000000000000000000000000000000000000000\n' "$head" \
        | CLOUD_TEST_STAMP_FILE="$sf" PNPM_STUB_FAIL="$fail_match" PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push) >"$out" 2>&1 || rc=$?
    touch "$log"

    local ok=1
    if [ -n "$want_log" ] && ! grep -qF -- "$want_log" "$log"; then ok=0; fi
    if [ -n "$want_absent" ] && grep -qF -- "$want_absent" "$log"; then ok=0; fi
    if [ "$rc" = "$want_rc" ] && [ "$ok" = 1 ]; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$rc want=$want_rc | log has '$want_log' / lacks '$want_absent' ok=$ok]: $label"
        sed 's/^/     log: /' "$log"
        sed 's/^/     out: /' "$out"
        fail=1
    fi
}

check_cloud_edge "a stamped push runs workflow-sync locally and skips turbo" \
    plain 0 "ops guard:workflow-sync" "turbo run build lint test"
check_cloud_edge "a failing workflow-sync fails a stamped push" \
    wfsync-fails 1 "ops guard:workflow-sync" "ruff check"
check_cloud_edge "a stamped push on a bad branch name still exits 1" \
    bad-branch 1 "" "ops guard:workflow-sync"
check_cloud_edge "a missing verdict script falls to the full gate" \
    verdict-missing 0 "ops guard:duplicate-exports"
check_cloud_edge "a failing verdict script falls to the full gate" \
    verdict-fails 0 "ops guard:duplicate-exports"

check_cloud "a cloud-test scratch push skips every check" \
    "services/x/src/a.ts" no scratch skipall

# cloud-results/* skip and non-cloud-ref rejection (TASK-1638).
check_cloud_results() {
    local label="$1" branch="$2" rref="$3" stamp="$4" want_rc="$5"
    n=$((n + 1))
    local repo="$TMPDIR_PROBE/case-$n"
    local log="$TMPDIR_PROBE/case-$n.pnpm.log"
    local out="$TMPDIR_PROBE/case-$n.out"
    local sf="$TMPDIR_PROBE/case-$n.stamp.tsv"
    build_repo "$repo" "cloud-results/leak/report.md"
    if [ "$branch" != fix/probe ]; then git -C "$repo" branch -m "$branch"; fi
    local head tree
    head=$(git -C "$repo" rev-parse HEAD)
    tree=$(git -C "$repo" rev-parse 'HEAD^{tree}')
    if [ "$stamp" = yes ]; then
        printf '%s\t%s\t%s\t%s\n' "$tree" "case-$n" run-1 2026-11-29T01:02:03Z >"$sf"
    else
        printf '' >"$sf"
    fi

    local rc=0
    (cd "$repo" && printf 'refs/heads/%s %s %s 0000000000000000000000000000000000000000\n' "$branch" "$head" "$rref" \
        | CLOUD_TEST_STAMP_FILE="$sf" PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push) >"$out" 2>&1 || rc=$?
    touch "$log"

    if [ "$rc" = "$want_rc" ] && { [ "$want_rc" != 0 ] || [ ! -s "$log" ]; }; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$rc want=$want_rc]: $label"
        sed 's/^/     log: /' "$log"
        sed 's/^/     out: /' "$out"
        fail=1
    fi
}
check_cloud_results "a cloud-results/* push skips every check" \
    scratch/report-task-1-r1 refs/heads/cloud-results/task-1/r1 no 0
check_cloud_results "a feature push adding cloud-results/ fails even when stamped" \
    fix/probe refs/heads/fix/probe yes 1
check_cloud_results "a scratch/* branch targeting a feature ref with cloud-results/ still fails" \
    scratch/leak refs/heads/fix/probe no 1
check_cloud "a stamped code push skips the JS gates but keeps the 1c guard" \
    "services/x/src/a.ts" yes branch jsskip
check_cloud "a stamped Python push still runs the Python checks, no turbo" \
    "services/voice-engine/server.py" yes branch pyonly
check_cloud "an unstamped code push runs the full gate" \
    "services/x/src/a.ts" no branch full
check_cloud "an unstamped Python push runs the full gate" \
    "services/voice-engine/server.py" no branch full

check "package tsconfig takes the code path, filtered" \
    "packages/x/tsconfig.json" full filter
check "service Dockerfile takes the code path, filtered" \
    "services/x/Dockerfile" full filter
check "turbo.json takes the code path, filtered" \
    "turbo.json" full filter
check "root tsconfig.json takes the code path, unfiltered" \
    "tsconfig.json" full nofilter
check "root tsconfig.spec.json takes the code path, unfiltered" \
    "tsconfig.spec.json" full nofilter
check "root .npmrc takes the code path, unfiltered" \
    ".npmrc" full nofilter
check "root pnpm-workspace.yaml takes the code path, unfiltered" \
    "pnpm-workspace.yaml" full nofilter
check "prisma/schema.prisma takes the code path, unfiltered" \
    "prisma/schema.prisma" full nofilter
check "root eslint.config.js takes the code path, unfiltered" \
    "eslint.config.js" full nofilter
check "root vitest.config.ts takes the code path, unfiltered" \
    "vitest.config.ts" full nofilter
check "root package.json takes the code path, unfiltered" \
    "package.json" full nofilter
check "source file takes the code path, filtered" \
    "services/x/src/a.ts" full filter
check "tracker task with a spaced name is docs-only" \
    "tracker/tasks/task-1 - Spaced Name.md" docs none
check "lines baseline json is docs-only" \
    ".github/baselines/lines-baseline.json" docs none
check "markdown doc is docs-only" \
    "docs/a.md" docs none
check "root .node-version takes the code path, unfiltered" \
    ".node-version" full nofilter
check "knip.json takes the code path, filtered" \
    "knip.json" full filter
check "nested turbo.json takes the code path, filtered" \
    "packages/x/turbo.json" full filter
check "voice-engine requirements runs the Python checks" \
    "services/voice-engine/requirements.txt" python none
check "voice-engine dev requirements runs the Python checks" \
    "services/voice-engine/requirements-dev.txt" python none
check "voice-engine pyproject runs the Python checks" \
    "services/voice-engine/pyproject.toml" python none
check "a Python source runs the Python checks" \
    "services/voice-engine/server.py" python none
check "a doc named like a tsconfig is docs-only" \
    "docs/tsconfig-notes.md" docs none
check "requirements outside voice-engine is docs-only" \
    "docs/requirements.txt" docs none
check "root prisma.config.ts takes the code path, unfiltered" \
    "prisma.config.ts" full nofilter
check "a vitest tier config the hook does not run stays filtered" \
    "vitest.component.config.ts" full filter
check "pnpm-lock.yaml takes the code path, filtered" \
    "pnpm-lock.yaml" full filter
check "dependency-cruiser config takes the code path, filtered" \
    ".dependency-cruiser.cjs" full filter

# Profile resolution: the CI-reactive resource:env stub + the hook's eval.
# The no-flag case pins the eval ordering: the stub only answers low while CI
# is empty at eval time, so moving the eval after the hook's own
# `export CI=true` reddens both throttled cases here; unthrottled pass either way.
check_profile_env "no-flag auto resolves low and applies the throttle knobs" \
    "-" "-" throttled
check_profile_env "the hook's eval applies a full-profile answer the stub sourced from the main checkout .env" \
    "RESOURCE_PROFILE=full" "@main" unthrottled "" "RESOURCE_PROFILE"
check_profile_env "an explicit RESOURCE_PROFILE=full in the environment stays unthrottled" \
    "-" "-" unthrottled full
# This case pins the MAIN-CHECKOUT-CWD variant of the no-flag case, not
# .env-low coverage: the stub answers low for any call that is neither CI nor
# an explicit full, so it passes identically without its .env RESOURCE_PROFILE
# line.
check_profile_env "the hook's eval path applies a resolver-provided low profile when run from the main checkout" \
    "RESOURCE_PROFILE=low" "@main" throttled
check_profile_env "the hook's eval applies a full-profile answer the stub sourced from a worktree .env" \
    "-" "RESOURCE_PROFILE=full" unthrottled
# The resource:env failure cases run through the shared check_resource_fail
# helper. The `sh -e` one pins husky's real invocation: the hook's
# `if ! ASSIGN=$(...)` form is errexit-exempt, so the script still reaches its
# resolution-error banner and exits 1. With the old "[ "$?" -ne 0 ]" form
# restored, the script dies at the assignment before the banner and this case
# reddens.
check_resource_fail "sh" "a failing resource:env fails the push"
check_resource_fail "sh -e" "resource:env failure fails the push with the banner under husky's sh -e"
# The `[ -z ]` arm: the resolver exits 0 but answers with NO output (its
# stdout lost). Both cases above drive the `!` arm, so dropping the empty
# guard keeps them green while the hook evals "" and continues unthrottled;
# this one reddens instead.
check_resource_fail "sh -e" "an empty resource:env answer fails the push" empty

# Release checkout states (TASK-1520): tag-only pushes and detached-HEAD or
# non-HEAD pushes targeting valid remote refs (release:publish / release:finalize).
check_push_refs() {
    local label="$1" stdin_data="$2" want_rc="$3" want_turbo="$4"
    local repo="$5" want_empty_log="${6:-no}"
    local log="$TMPDIR_PROBE/case-$n.pnpm.log"
    local out="$TMPDIR_PROBE/case-$n.out"
    local rc=0
    (cd "$repo" && printf '%s\n' "$stdin_data" \
        | PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push) >"$out" 2>&1 || rc=$?
    touch "$log"
    local has_turbo=no empty_log=yes
    grep -qF 'turbo run build lint test' "$log" && has_turbo=yes
    [ -s "$log" ] && empty_log=no
    if [ "$rc" = "$want_rc" ] && [ "$has_turbo" = "$want_turbo" ] \
        && { [ "$want_empty_log" = no ] || [ "$empty_log" = yes ]; }; then
        echo "ok: $label"
    else
        echo "FAIL [exit=$rc want=$want_rc | turbo=$has_turbo want=$want_turbo | empty_log=$empty_log want=$want_empty_log]: $label"
        sed 's/^/     log: /' "$log"
        sed 's/^/     out: /' "$out"
        fail=1
    fi
}

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" update-ref refs/remotes/origin/main "$(git -C "$repo" rev-parse HEAD~1)"
git -C "$repo" tag -a v3.0.0 -m "Release v3.0.0" origin/main
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0)
git -C "$repo" checkout -q --detach HEAD
check_push_refs "detached HEAD pushing annotated tag at origin/main skips branch check and turbo" \
    "refs/tags/v3.0.0 $tag_sha refs/tags/v3.0.0 0000000000000000000000000000000000000000" 0 no "$repo" yes

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" update-ref refs/remotes/origin/main "$(git -C "$repo" rev-parse HEAD~1)"
git -C "$repo" tag -a v3.0.0-unmerged -m "Unmerged tag" HEAD
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0-unmerged)
git -C "$repo" checkout -q --detach HEAD
check_push_refs "detached HEAD pushing unmerged annotated tag skips branch check but runs turbo" \
    "refs/tags/v3.0.0-unmerged $tag_sha refs/tags/v3.0.0-unmerged 0000000000000000000000000000000000000000" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" update-ref refs/remotes/origin/main "$(git -C "$repo" rev-parse HEAD~1)"
git -C "$repo" tag -a v3.0.0 -m "Release v3.0.0" origin/main
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0)
head_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q --detach HEAD
check_push_refs "detached HEAD pushing mixed tag and invalid branch exits 1" \
    "$(printf 'refs/tags/v3.0.0 %s refs/tags/v3.0.0 0000000000000000000000000000000000000000\nrefs/heads/badname %s refs/heads/badname 0000000000000000000000000000000000000000' "$tag_sha" "$head_sha")" 1 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
old_dev=$(git -C "$repo" rev-parse origin/develop)
# Create a second commit with the exact same tree as origin/develop (simulates rebase onto main with identical tree).
rebased_dev=$(git -C "$repo" commit-tree "$(git -C "$repo" rev-parse 'origin/develop^{tree}')" -p "$old_dev" -m "rebased")
git -C "$repo" checkout -q --detach HEAD
check_push_refs "detached HEAD pushing refs/heads/develop matching origin/develop tree exits 0 and skips turbo" \
    "$rebased_dev $rebased_dev refs/heads/develop $old_dev" 0 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
head_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q --detach HEAD
check_push_refs "detached HEAD pushing invalid branch ref exits 1" \
    "refs/heads/badname $head_sha refs/heads/badname 0000000000000000000000000000000000000000" 1 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
old_dev=$(git -C "$repo" rev-parse origin/develop)
rebased_dev=$(git -C "$repo" commit-tree "$(git -C "$repo" rev-parse 'origin/develop^{tree}')" -p "$old_dev" -m "rebased")
git -C "$repo" checkout -q -B main "$old_dev"
mkdir -p "$repo/services/y/src"
echo stale-main >"$repo/services/y/src/stale.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "unrelated main commit"
[ "$(git -C "$repo" rev-parse --abbrev-ref HEAD)" = "main" ] || { echo "FAIL: probe setup not on main"; fail=1; }
check_push_refs "stale main checkout pushing refs/heads/develop matching origin/develop tree exits 0 and skips turbo" \
    "$rebased_dev $rebased_dev refs/heads/develop $old_dev" 0 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
base_dev=$(git -C "$repo" rev-parse origin/develop)
git -C "$repo" checkout -q -b fix/other "$base_dev"
mkdir -p "$repo/services/z/src"
echo other-code >"$repo/services/z/src/other.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "other branch code change"
other_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q fix/probe
check_push_refs "non-HEAD push from fix/probe with code changes and mismatched tree exits 1 without turbo" \
    "refs/heads/fix/other $other_sha refs/heads/fix/other $base_dev" 1 no "$repo"
grep -qF 'Pushed ref tree differs from checked-out HEAD' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: missing tree-mismatch error for non-HEAD push"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
old_dev=$(git -C "$repo" rev-parse origin/develop)
rebased_dev=$(git -C "$repo" commit-tree "$(git -C "$repo" rev-parse 'origin/develop^{tree}')" -p "$old_dev" -m "rebased")
git -C "$repo" checkout -q -b worktree-foo "$old_dev"
check_push_refs "non-conforming branch worktree-foo pushing refs/heads/develop matching origin/develop tree exits 0" \
    "$rebased_dev $rebased_dev refs/heads/develop $old_dev" 0 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
old_dev=$(git -C "$repo" rev-parse origin/develop)
git -C "$repo" checkout -q -b temp/dev-code "$old_dev"
mkdir -p "$repo/services/z/src"
echo dev-code >"$repo/services/z/src/dev.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "develop code change"
dev_code_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q -b scratch/wip "$old_dev"
check_push_refs "scratch/wip pushing non-HEAD refs/heads/develop with code changes does not skip and exits 1" \
    "$dev_code_sha $dev_code_sha refs/heads/develop $old_dev" 1 no "$repo"
grep -qF 'Pushed ref tree differs from checked-out HEAD' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: scratch/wip should hit tree-mismatch guard instead of skipping"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" update-ref refs/remotes/origin/main "$(git -C "$repo" rev-parse HEAD~1)"
git -C "$repo" tag -a v3.0.0 -m "Release v3.0.0" origin/main
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0)
git -C "$repo" checkout -q --detach HEAD
check_push_refs "tag-only push mixed with ref deletion exits 0 with empty stub log" \
    "$(printf '(delete) 0000000000000000000000000000000000000000 refs/heads/old-branch 1111111111111111111111111111111111111111\nrefs/tags/v3.0.0 %s refs/tags/v3.0.0 0000000000000000000000000000000000000000' "$tag_sha")" 0 no "$repo" yes

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
base_dev=$(git -C "$repo" rev-parse origin/develop)
git -C "$repo" checkout -q -b fix/other "$base_dev"
mkdir -p "$repo/services/z/src"
echo other-code >"$repo/services/z/src/other.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "other branch code change"
other_sha=$(git -C "$repo" rev-parse HEAD)
other_tree=$(git -C "$repo" rev-parse 'HEAD^{tree}')
sf="$TMPDIR_PROBE/case-$n.stamp.tsv"
printf '%s\t%s\t%s\t%s\n' "$other_tree" "case-$n" run-1 2026-11-29T01:02:03Z >"$sf"
git -C "$repo" checkout -q fix/probe
log="$TMPDIR_PROBE/case-$n.pnpm.log"
out="$TMPDIR_PROBE/case-$n.out"
rc=0
(cd "$repo" && printf 'refs/heads/fix/other %s refs/heads/fix/other %s\n' "$other_sha" "$base_dev" \
    | CLOUD_TEST_STAMP_FILE="$sf" PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push) >"$out" 2>&1 || rc=$?
touch "$log"
if [ "$rc" = 1 ] \
    && grep -qF 'Pushed ref tree differs from checked-out HEAD' "$out" \
    && ! grep -qF 'ops guard:workflow-sync' "$log" \
    && ! grep -qF 'turbo run build lint test' "$log"; then
    echo "ok: stamped non-HEAD push with mismatched tree exits 1 before workflow-sync and turbo"
else
    echo "FAIL [exit=$rc want=1]: stamped non-HEAD push with mismatched tree"
    sed 's/^/     log: /' "$log"
    sed 's/^/     out: /' "$out"
    fail=1
fi

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
old_dev=$(git -C "$repo" rev-parse origin/develop)
git -C "$repo" tag -a v3.0.0-wip -m "WIP tag on ancestor" HEAD
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0-wip)
echo second >"$repo/services/x/src/b.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "second commit after tag"
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "mixed follow-tags push from named branch with unmerged older tag runs turbo and exits 0" \
    "$(printf 'refs/heads/fix/probe %s refs/heads/fix/probe %s\nrefs/tags/v3.0.0-wip %s refs/tags/v3.0.0-wip 0000000000000000000000000000000000000000' "$head_sha" "$old_dev" "$tag_sha")" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" config remote.origin.url "https://example.invalid/repo.git"
git -C "$repo" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git -C "$repo" update-ref refs/remotes/origin/fix/probe "$(git -C "$repo" rev-parse HEAD)"
git -C "$repo" branch --set-upstream-to=origin/fix/probe fix/probe >/dev/null
[ "$(git -C "$repo" rev-parse --abbrev-ref '@{u}')" = "origin/fix/probe" ] \
    || { echo "FAIL: probe setup upstream not configured"; fail=1; }
[ -z "$(git -C "$repo" diff --name-only '@{u}' HEAD)" ] \
    || { echo "FAIL: probe setup upstream diff not empty"; fail=1; }
git -C "$repo" tag -a v3.0.0-unmerged -m "Unmerged tag" HEAD
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0-unmerged)
check_push_refs "unmerged tag-only push from named branch with clean upstream runs turbo and exits 0" \
    "refs/tags/v3.0.0-unmerged $tag_sha refs/tags/v3.0.0-unmerged 0000000000000000000000000000000000000000" 0 yes "$repo"

# Mixed push from a named branch with clean upstream carrying an unmerged
# non-ancestor tag must hit the tree-mismatch guard instead of exiting 0 at
# "No files detected" (carried from #3154 round 3).
n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" config remote.origin.url "https://example.invalid/repo.git"
git -C "$repo" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
head_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" update-ref refs/remotes/origin/fix/probe "$head_sha"
git -C "$repo" branch --set-upstream-to=origin/fix/probe fix/probe >/dev/null
git -C "$repo" checkout -q -b fix/unmerged-tag-src "$(git -C "$repo" rev-parse origin/develop)"
mkdir -p "$repo/services/x/src"
echo tag-only-code >"$repo/services/x/src/tag-only.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "unmerged non-ancestor commit"
git -C "$repo" tag -a v3.0.0-other -m "Unmerged non-ancestor tag" HEAD
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0-other)
git -C "$repo" checkout -q fix/probe
check_push_refs "named branch with clean upstream pushing mixed branch and unmerged non-ancestor tag exits 1 without turbo" \
    "$(printf 'refs/heads/fix/probe %s refs/heads/fix/probe %s\nrefs/tags/v3.0.0-other %s refs/tags/v3.0.0-other 0000000000000000000000000000000000000000' "$head_sha" "$head_sha" "$tag_sha")" 1 no "$repo"
grep -qF 'Pushed ref tree differs from checked-out HEAD' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: missing tree-mismatch error for mixed clean-upstream non-ancestor tag push"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

# Lockfile duplicate-key check runs only when pnpm-lock.yaml changed, and fails
# fast before turbo (TASK-1518).
n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "pnpm-lock.yaml"
log="$TMPDIR_PROBE/case-$n.pnpm.log"
out="$TMPDIR_PROBE/case-$n.out"
rc=0
(cd "$repo" && PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push </dev/null) >"$out" 2>&1 || rc=$?
touch "$log"
if [ "$rc" = 0 ] && grep -qF 'ops guard:lockfile-keys' "$log" && grep -qF 'turbo run build lint test' "$log"; then
    echo "ok: pnpm-lock.yaml push runs guard:lockfile-keys before turbo"
else
    echo "FAIL [exit=$rc want=0]: pnpm-lock.yaml push runs guard:lockfile-keys before turbo"
    sed 's/^/     log: /' "$log"
    sed 's/^/     out: /' "$out"
    fail=1
fi

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "pnpm-lock.yaml"
log="$TMPDIR_PROBE/case-$n.pnpm.log"
out="$TMPDIR_PROBE/case-$n.out"
rc=0
(cd "$repo" && PNPM_STUB_FAIL="guard:lockfile-keys" PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push </dev/null) >"$out" 2>&1 || rc=$?
touch "$log"
if [ "$rc" = 1 ] && grep -qF 'ops guard:lockfile-keys' "$log" && ! grep -qF 'turbo run build lint test' "$log"; then
    echo "ok: failing guard:lockfile-keys exits 1 before turbo"
else
    echo "FAIL [exit=$rc want=1]: failing guard:lockfile-keys exits 1 before turbo"
    sed 's/^/     log: /' "$log"
    sed 's/^/     out: /' "$out"
    fail=1
fi

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
log="$TMPDIR_PROBE/case-$n.pnpm.log"
out="$TMPDIR_PROBE/case-$n.out"
rc=0
(cd "$repo" && PATH="$STUB_DIR:$PATH" PNPM_STUB_LOG="$log" sh .husky/pre-push </dev/null) >"$out" 2>&1 || rc=$?
touch "$log"
if [ "$rc" = 0 ] && ! grep -qF 'ops guard:lockfile-keys' "$log" && grep -qF 'turbo run build lint test' "$log"; then
    echo "ok: non-lockfile source push skips guard:lockfile-keys"
else
    echo "FAIL [exit=$rc want=0]: non-lockfile source push skips guard:lockfile-keys"
    sed 's/^/     log: /' "$log"
    sed 's/^/     out: /' "$out"
    fail=1
fi

# PUSH_REFS judging on lsha == HEAD, scratch smuggling, tags, deletes, and
# multi-ref pushes (TASK-678).
n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" branch -m scratch/wip
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "scratch/wip pushing HEAD:refs/heads/fix/x runs turbo and exits 0" \
    "HEAD $head_sha refs/heads/fix/x 0000000000000000000000000000000000000000" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" branch -m scratch/wip
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "scratch/wip pushing HEAD:refs/heads/scratch/wip skips all checks" \
    "refs/heads/scratch/wip $head_sha refs/heads/scratch/wip 0000000000000000000000000000000000000000" 0 no "$repo" yes

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" branch -m scratch/wip
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "scratch/wip pushing HEAD:refs/heads/badname exits 1 without turbo" \
    "HEAD $head_sha refs/heads/badname 0000000000000000000000000000000000000000" 1 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" config remote.origin.url "https://example.invalid/repo.git"
git -C "$repo" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
head_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" update-ref refs/remotes/origin/fix/probe "$head_sha"
git -C "$repo" branch --set-upstream-to=origin/fix/probe fix/probe >/dev/null
check_push_refs "clean-upstream fix/probe pushing HEAD:refs/heads/fix/copy runs turbo and exits 0" \
    "HEAD $head_sha refs/heads/fix/copy 0000000000000000000000000000000000000000" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "fix/probe pushing HEAD:refs/heads/badname exits 1 without turbo" \
    "HEAD $head_sha refs/heads/badname 0000000000000000000000000000000000000000" 1 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" checkout -q -b fix/other "$(git -C "$repo" rev-parse origin/develop)"
mkdir -p "$repo/services/z/src"
echo tag-other >"$repo/services/z/src/other.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "other commit for tag"
git -C "$repo" tag -a v3.0.0-other -m "Unmerged non-HEAD tag" HEAD
tag_sha=$(git -C "$repo" rev-parse refs/tags/v3.0.0-other)
git -C "$repo" checkout -q fix/probe
check_push_refs "unmerged tag pointing to non-HEAD commit exits 1 with tree mismatch" \
    "refs/tags/v3.0.0-other $tag_sha refs/tags/v3.0.0-other 0000000000000000000000000000000000000000" 1 no "$repo"
grep -qF 'Pushed ref tree differs from checked-out HEAD' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: missing tree-mismatch error for unmerged non-HEAD tag push"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
old_dev=$(git -C "$repo" rev-parse origin/develop)
check_push_refs "delete-only push from fix/probe with unpushed code exits 0 without turbo" \
    "(delete) 0000000000000000000000000000000000000000 refs/heads/old-branch $old_dev" 0 no "$repo"
grep -qF 'No files detected in push' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: delete-only push missing 'No files detected in push'"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
head_sha=$(git -C "$repo" rev-parse HEAD)
old_dev=$(git -C "$repo" rev-parse origin/develop)
check_push_refs "mixed delete and HEAD branch push runs turbo and exits 0" \
    "$(printf '(delete) 0000000000000000000000000000000000000000 refs/heads/old-branch %s\nrefs/heads/fix/probe %s refs/heads/fix/probe 0000000000000000000000000000000000000000' "$old_dev" "$head_sha")" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" config remote.origin.url "https://example.invalid/repo.git"
git -C "$repo" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
head_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" update-ref refs/remotes/origin/fix/probe "$head_sha"
git -C "$repo" branch --set-upstream-to=origin/fix/probe fix/probe >/dev/null
check_push_refs "multi-ref push of clean-upstream fix/probe and new fix/copy at HEAD runs turbo and exits 0" \
    "$(printf 'refs/heads/fix/probe %s refs/heads/fix/probe %s\nHEAD %s refs/heads/fix/copy 0000000000000000000000000000000000000000' "$head_sha" "$head_sha" "$head_sha")" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
head_sha=$(git -C "$repo" rev-parse HEAD)
base_dev=$(git -C "$repo" rev-parse origin/develop)
git -C "$repo" checkout -q -b fix/other "$base_dev"
mkdir -p "$repo/services/z/src"
echo other-multi >"$repo/services/z/src/other.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm "other branch commit"
other_sha=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q fix/probe
check_push_refs "multi-ref push with HEAD branch and mismatched non-HEAD branch exits 1 without turbo" \
    "$(printf 'refs/heads/fix/probe %s refs/heads/fix/probe %s\nrefs/heads/fix/other %s refs/heads/fix/other %s' "$head_sha" "$base_dev" "$other_sha" "$base_dev")" 1 no "$repo"
grep -qF 'Pushed ref tree differs from checked-out HEAD' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: missing tree-mismatch error for multi-ref mismatched push"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
git -C "$repo" branch -m scratch/wip
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "multi-ref push of scratch/wip and fix/x at HEAD from scratch/wip does not skip and runs turbo" \
    "$(printf 'refs/heads/scratch/wip %s refs/heads/scratch/wip 0000000000000000000000000000000000000000\nHEAD %s refs/heads/fix/x 0000000000000000000000000000000000000000' "$head_sha" "$head_sha")" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "multi-ref push of fix/probe and badname at HEAD exits 1 without turbo" \
    "$(printf 'refs/heads/fix/probe %s refs/heads/fix/probe 0000000000000000000000000000000000000000\nHEAD %s refs/heads/badname 0000000000000000000000000000000000000000' "$head_sha" "$head_sha")" 1 no "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "fix/probe pushing HEAD:refs/heads/scratch/try runs turbo and exits 0" \
    "HEAD $head_sha refs/heads/scratch/try 0000000000000000000000000000000000000000" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
head_sha=$(git -C "$repo" rev-parse HEAD)
check_push_refs "fix/probe mixed push of fix/probe and cloud-test/try at HEAD runs turbo and exits 0" \
    "$(printf 'refs/heads/fix/probe %s refs/heads/fix/probe 0000000000000000000000000000000000000000\nHEAD %s refs/heads/cloud-test/try 0000000000000000000000000000000000000000' "$head_sha" "$head_sha")" 0 yes "$repo"

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
check_push_refs "unresolvable pushed tag lsha exits 1 before turbo" \
    "refs/tags/v3.0.0-bogus deadbeefdeadbeefdeadbeefdeadbeefdeadbeef refs/tags/v3.0.0-bogus 0000000000000000000000000000000000000000" 1 no "$repo"
grep -qF 'could not be resolved' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: missing unresolvable-ref error for bogus tag push"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

n=$((n + 1)); repo="$TMPDIR_PROBE/case-$n"
build_repo "$repo" "services/x/src/a.ts"
check_push_refs "unresolvable pushed branch lsha exits 1 before turbo" \
    "refs/heads/fix/bogus deadbeefdeadbeefdeadbeefdeadbeefdeadbeef refs/heads/fix/bogus 0000000000000000000000000000000000000000" 1 no "$repo"
grep -qF 'could not be resolved' "$TMPDIR_PROBE/case-$n.out" \
    || { echo "FAIL: missing unresolvable-ref error for bogus branch push"; cat "$TMPDIR_PROBE/case-$n.out"; fail=1; }

exit $fail
