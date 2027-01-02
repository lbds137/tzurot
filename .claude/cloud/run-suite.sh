#!/usr/bin/env bash
# Runs Tzurot's cloud test tiers sequentially, continuing past failures; suite.md starts it in the background.
# Tiers: build (turbo run build --continue=dependencies-successful: every package and service, since turbo test/lint depend only on ^build),
# unit (pnpm test --continue=dependencies-successful), quality (every check in package.json scripts.quality, continuing past failures,
# with --continue=dependencies-successful on turbo-backed checks), component (pnpm test:component), integration
# (pnpm test:integration, which includes the contract tier), clean-tree (no tracked file modified by the run).
# Voice-engine Python is deliberately not a tier: the pre-push hook keeps its Python arm local.
# Outputs under CLOUD_SUITE_DIR (default /tmp): tiers/<tier>.out and <tier>.rc (`rc=N`), then suite.out, and LAST suite.rc
# (`rc=0` iff every tier rc is 0): the file's appearance is the "suite finished" signal.
# Knobs (defaults are the cloud VM's): CLOUD_SUITE_DIR (output dir), CLOUD_ENV_FILE (env file to source; setup.sh writes it),
# CLOUD_QUALITY_TIMEOUT_S (overall quality-tier timeout in seconds, default 2700).
set -u
cd -- "$(dirname -- "$0")/../.." || { echo "run-suite: can't reach the repo root" >&2; exit 1; }
out=${CLOUD_SUITE_DIR:-/tmp}
envf=${CLOUD_ENV_FILE:-/tmp/cloud-env.sh}
rm -f "$out/suite.rc" "$out/suite.out"
rm -rf "$out/tiers"; mkdir -p "$out/tiers"
. "$envf" || { echo "run-suite: $envf missing or failing" >&2; echo rc=1 > "$out/suite.rc"; exit 1; }

if ! suite_tmp=$(mktemp -d) || [ -z "$suite_tmp" ]; then
  echo "run-suite: mktemp failed" >&2
  echo rc=1 > "$out/suite.rc"
  exit 1
fi
trap 'rm -rf "$suite_tmp"' EXIT

tiers=()
walls=()

emit_turbo_failures() {   # emit_turbo_failures FILE [TAIL_LINES]
  local file=$1 tail_lines=${2:-50}
  [ -s "$file" ] || return 1
  node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    const tail = Number(process.argv[2] || 50);
    const raw = fs.readFileSync(file, "utf8");
    const text = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
    const lines = text.split("\n");
    let failedLine = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /^\s*Failed:\s+(.+)$/.exec(lines[i]);
      if (m) {
        failedLine = m[1];
        break;
      }
    }
    if (!failedLine) process.exit(1);
    const tasks = failedLine.split(",").map((s) => s.trim()).filter(Boolean);
    if (tasks.length === 0) process.exit(1);
    for (const task of tasks) {
      const hashIdx = task.lastIndexOf("#");
      const prefix = (hashIdx >= 0 ? task.slice(0, hashIdx) + ":" + task.slice(hashIdx + 1) : task) + ": ";
      const matching = lines.filter((l) => l.startsWith(prefix));
      console.log(`--- failed task: ${task} (last ${tail} lines) ---`);
      if (matching.length === 0) {
        console.log("(no prefixed output captured)");
      } else {
        console.log(matching.slice(-tail).join("\n"));
      }
    }
  ' "$file" "$tail_lines"
}

run_tier() {   # run_tier NAME TIMEOUT_S CMD...
  local name=$1 limit=$2 start rc; shift 2
  start=$(date +%s)
  timeout "$limit" "$@" >"$out/tiers/$name.out" 2>&1
  rc=$?
  echo "rc=$rc" > "$out/tiers/$name.rc"
  tiers+=("$name"); walls+=("$(( $(date +%s) - start ))")
}

run_quality_tier() {   # run_quality_tier TIMEOUT_S
  local limit=$1 start deadline cmds_file parse_err qout
  start=$(date +%s)
  deadline=$(( start + limit ))
  cmds_file="$suite_tmp/quality-cmds.txt"
  parse_err="$suite_tmp/quality-parse.err"
  qout="$out/tiers/quality.out"
  : > "$qout"

  if ! node -e '
    const fs = require("node:fs");
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    const scripts = pkg && typeof pkg === "object" && pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
    if (typeof scripts.quality !== "string" || scripts.quality.trim() === "") {
      console.error("run-suite: package.json scripts.quality is missing or empty");
      process.exit(2);
    }
    const segments = scripts.quality.split("&&").map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) {
      console.error("run-suite: package.json scripts.quality contains no commands");
      process.exit(2);
    }
    for (const seg of segments) {
      if (!/^pnpm\s/.test(seg) || /[\x27\x22`]/.test(seg)) {
        console.error(`run-suite: unsupported scripts.quality segment (must start with "pnpm " and contain no quotes): ${seg}`);
        process.exit(2);
      }
      const m = /^pnpm\s+([A-Za-z0-9:_-]+)$/.exec(seg);
      if (m) {
        const body = scripts[m[1]];
        if (typeof body === "string" && /\bturbo\s+run\b/.test(body) && !/--continue\b/.test(body)) {
          console.log(`${seg} --continue=dependencies-successful`);
          continue;
        }
      }
      console.log(seg);
    }
  ' >"$cmds_file" 2>"$parse_err"; then
    {
      echo "run-suite: failed to parse scripts.quality from package.json"
      cat "$parse_err"
    } >"$qout"
    echo "rc=1" > "$out/tiers/quality.rc"
    tiers+=(quality); walls+=("$(( $(date +%s) - start ))")
    return
  fi

  local quality_cmds=()
  mapfile -t quality_cmds < "$cmds_file"
  local total=${#quality_cmds[@]}
  if [ "$total" -eq 0 ]; then
    echo "run-suite: package.json scripts.quality parsed to 0 commands" >"$qout"
    echo "rc=1" > "$out/tiers/quality.rc"
    tiers+=(quality); walls+=("$(( $(date +%s) - start ))")
    return
  fi

  local passed=0 skipped=0 tier_rc=0
  local failed_idxs=() failed_cmds=() failed_rcs=() failed_walls=() failed_logs=()
  local i idx cmd rem check_log check_start check_rc check_wall
  for (( i = 0; i < total; i++ )); do
    idx=$(( i + 1 ))
    cmd=${quality_cmds[$i]}
    rem=$(( deadline - $(date +%s) ))
    if [ "$rem" -le 0 ]; then
      tier_rc=124
      skipped=$(( total - i ))
      echo "--- [${idx}/${total}] SKIPPED (quality timeout reached; ${skipped} check(s) remaining) ---" >>"$qout"
      break
    fi
    check_log="$suite_tmp/q-${idx}.out"
    check_start=$(date +%s)
    timeout "$rem" bash -c "$cmd" >"$check_log" 2>&1
    check_rc=$?
    check_wall=$(( $(date +%s) - check_start ))
    {
      echo "--- [${idx}/${total}] ${cmd}"
      cat "$check_log"
      echo "--- [${idx}/${total}] rc=${check_rc} wall=${check_wall}s"
    } >>"$qout"
    if [ "$check_rc" -eq 0 ]; then
      passed=$(( passed + 1 ))
    else
      failed_idxs+=("$idx")
      failed_cmds+=("$cmd")
      failed_rcs+=("$check_rc")
      failed_walls+=("$check_wall")
      failed_logs+=("$check_log")
      if [ "$check_rc" -eq 124 ] && [ "$(date +%s)" -ge "$deadline" ]; then
        tier_rc=124
        skipped=$(( total - idx ))
        echo "--- [${idx}/${total}] TIMEOUT after ${check_wall}s; ${skipped} check(s) skipped ---" >>"$qout"
        break
      fi
      [ "$tier_rc" -eq 124 ] || tier_rc=1
    fi
  done

  if [ "${#failed_cmds[@]}" -eq 0 ] && [ "$skipped" -eq 0 ]; then
    echo "=== Quality summary: ${passed}/${total} passed, 0 failed ===" >>"$qout"
  else
    local skipped_note="" j
    if [ "$skipped" -gt 0 ]; then skipped_note=", ${skipped} skipped (timeout)"; fi
    {
      echo "=== Quality failures (${#failed_cmds[@]}/${total} failed${skipped_note}) ==="
      if [ "${#failed_cmds[@]}" -gt 0 ]; then
        for j in "${!failed_cmds[@]}"; do
          echo "--- FAILED [${failed_idxs[$j]}/${total}] rc=${failed_rcs[$j]} (${failed_walls[$j]}s): ${failed_cmds[$j]}"
          if emit_turbo_failures "${failed_logs[$j]}" 40; then
            tail -n 10 "${failed_logs[$j]}"
          else
            tail -n 40 "${failed_logs[$j]}"
          fi
        done
      fi
      echo "=== Quality summary: ${passed}/${total} passed, ${#failed_cmds[@]} failed${skipped_note} ==="
      if [ "${#failed_cmds[@]}" -gt 0 ]; then
        for j in "${!failed_cmds[@]}"; do
          echo "  - [${failed_idxs[$j]}/${total}] ${failed_cmds[$j]} (rc=${failed_rcs[$j]}, ${failed_walls[$j]}s)"
        done
      fi
    } >"$suite_tmp/quality-failures.out"
    cat "$suite_tmp/quality-failures.out" >>"$qout"
  fi

  echo "rc=$tier_rc" > "$out/tiers/quality.rc"
  tiers+=(quality); walls+=("$(( $(date +%s) - start ))")
}

run_tier build 1500 pnpm exec turbo run build --continue=dependencies-successful
run_tier unit 2700 pnpm test --continue=dependencies-successful
run_quality_tier "${CLOUD_QUALITY_TIMEOUT_S:-2700}"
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
    rc=$(cat "$out/tiers/$t.rc" 2>/dev/null || true)
    [ "$rc" = rc=0 ] || all=1
    echo "=== $t  ${rc:-rc=MISSING}  wall=${walls[$i]}s"
    if [ "$t" = quality ] && [ "$rc" != rc=0 ] && [ -s "$suite_tmp/quality-failures.out" ]; then
      cat "$suite_tmp/quality-failures.out"
    elif { [ "$t" = unit ] || [ "$t" = build ]; } && [ "$rc" != rc=0 ] && emit_turbo_failures "$out/tiers/$t.out" 50; then
      echo "--- tail of tiers/$t.out ---"
      tail -n 25 "$out/tiers/$t.out"
    else
      tail -n 60 "$out/tiers/$t.out"
    fi
    echo
  done
} > "$out/suite.out"
if [ "$all" = 0 ]; then echo rc=0 > "$out/suite.rc"; else echo rc=1 > "$out/suite.rc"; fi
