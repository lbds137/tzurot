#!/usr/bin/env bash
# Runs Tzurot's cloud test tiers sequentially, continuing past failures; suite.md starts it in the background.
# Tiers: build (turbo run build: every package and service, since turbo test/lint depend only on ^build), unit (pnpm test), quality (pnpm quality), component (pnpm test:component), integration
# (pnpm test:integration, which includes the contract tier), clean-tree (no tracked file modified by the run).
# Voice-engine Python is deliberately not a tier: the pre-push hook keeps its Python arm local.
# Outputs: /tmp/tiers/<tier>.out and <tier>.rc (`rc=N`), then /tmp/suite.out, and LAST /tmp/suite.rc
# (`rc=0` iff every tier rc is 0): the file's appearance is the "suite finished" signal.
set -u
cd -- "$(dirname -- "$0")/../.." || { echo "run-suite: can't reach the repo root" >&2; exit 1; }
rm -f /tmp/suite.rc /tmp/suite.out
rm -rf /tmp/tiers; mkdir -p /tmp/tiers
. /tmp/cloud-env.sh || { echo "run-suite: /tmp/cloud-env.sh missing or failing" >&2; echo rc=1 > /tmp/suite.rc; exit 1; }

tiers=()
walls=()
run_tier() {   # run_tier NAME TIMEOUT_S CMD...
  local name=$1 limit=$2 start rc; shift 2
  start=$(date +%s)
  timeout "$limit" "$@" >"/tmp/tiers/$name.out" 2>&1
  rc=$?
  echo "rc=$rc" > "/tmp/tiers/$name.rc"
  tiers+=("$name"); walls+=("$(( $(date +%s) - start ))")
}

run_tier build 1500 pnpm exec turbo run build
run_tier unit 2700 pnpm test
run_tier quality 2700 pnpm quality
run_tier component 1500 pnpm test:component
run_tier integration 1500 pnpm test:integration

# clean-tree: tracked files must be unmodified after every tier ran (untracked files are ignored on purpose).
start=$(date +%s)
git status --porcelain --untracked-files=no > /tmp/tiers/clean-tree.out 2>&1
if [ ! -s /tmp/tiers/clean-tree.out ]; then echo rc=0 > /tmp/tiers/clean-tree.rc; else echo rc=1 > /tmp/tiers/clean-tree.rc; fi
tiers+=(clean-tree); walls+=("$(( $(date +%s) - start ))")

all=0
{
  for i in "${!tiers[@]}"; do
    t=${tiers[$i]}
    rc=$(cat "/tmp/tiers/$t.rc")
    [ "$rc" = rc=0 ] || all=1
    echo "=== $t  $rc  wall=${walls[$i]}s"
    tail -n 60 "/tmp/tiers/$t.out"
    echo
  done
} > /tmp/suite.out
if [ "$all" = 0 ]; then echo rc=0 > /tmp/suite.rc; else echo rc=1 > /tmp/suite.rc; fi
