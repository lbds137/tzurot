#!/usr/bin/env bash
# Runs Tzurot's cloud test tiers sequentially, continuing past failures; suite.md starts it in the background.
# Tiers: build (turbo run build: every package and service, since turbo test/lint depend only on ^build), unit (pnpm test), quality (pnpm quality), component (pnpm test:component), integration
# (pnpm test:integration, which includes the contract tier), clean-tree (no tracked file modified by the run).
# Voice-engine Python is deliberately not a tier: the pre-push hook keeps its Python arm local.
# Outputs under CLOUD_SUITE_DIR (default /tmp): tiers/<tier>.out and <tier>.rc (`rc=N`), then suite.out, and LAST suite.rc
# (`rc=0` iff every tier rc is 0): the file's appearance is the "suite finished" signal.
# Knobs (defaults are the cloud VM's): CLOUD_SUITE_DIR (output dir), CLOUD_ENV_FILE (env file to source; setup.sh writes it).
set -u
cd -- "$(dirname -- "$0")/../.." || { echo "run-suite: can't reach the repo root" >&2; exit 1; }
out=${CLOUD_SUITE_DIR:-/tmp}
envf=${CLOUD_ENV_FILE:-/tmp/cloud-env.sh}
rm -f "$out/suite.rc" "$out/suite.out"
rm -rf "$out/tiers"; mkdir -p "$out/tiers"
. "$envf" || { echo "run-suite: $envf missing or failing" >&2; echo rc=1 > "$out/suite.rc"; exit 1; }

tiers=()
walls=()
run_tier() {   # run_tier NAME TIMEOUT_S CMD...
  local name=$1 limit=$2 start rc; shift 2
  start=$(date +%s)
  timeout "$limit" "$@" >"$out/tiers/$name.out" 2>&1
  rc=$?
  echo "rc=$rc" > "$out/tiers/$name.rc"
  tiers+=("$name"); walls+=("$(( $(date +%s) - start ))")
}

run_tier build 1500 pnpm exec turbo run build
run_tier unit 2700 pnpm test
run_tier quality 2700 pnpm quality
run_tier component 1500 pnpm test:component
run_tier integration 1500 pnpm test:integration

# clean-tree: tracked files must be unmodified after every tier ran (untracked files are ignored on purpose).
start=$(date +%s)
git status --porcelain --untracked-files=no > "$out/tiers/clean-tree.out" 2>&1
if [ ! -s "$out/tiers/clean-tree.out" ]; then echo rc=0 > "$out/tiers/clean-tree.rc"; else echo rc=1 > "$out/tiers/clean-tree.rc"; fi
tiers+=(clean-tree); walls+=("$(( $(date +%s) - start ))")

all=0
{
  for i in "${!tiers[@]}"; do
    t=${tiers[$i]}
    rc=$(cat "$out/tiers/$t.rc")
    [ "$rc" = rc=0 ] || all=1
    echo "=== $t  $rc  wall=${walls[$i]}s"
    tail -n 60 "$out/tiers/$t.out"
    echo
  done
} > "$out/suite.out"
if [ "$all" = 0 ]; then echo rc=0 > "$out/suite.rc"; else echo rc=1 > "$out/suite.rc"; fi
