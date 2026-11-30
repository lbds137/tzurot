#!/usr/bin/env bash
# Fixture check for the refusal guards in .claude/cloud/setup.sh — run after ANY edit to the script.
#
# Runs a COPY of setup.sh inside a throwaway git repo. Pins the refusal order (all rc=2):
# no CLOUD_SETUP_VM; any symlinked .env (even to a marked file); an unmarked .env; the local
# hostname. Refused files are left byte-identical; a marker-first .env or no .env passes the
# first three guards.
#
# Safe to run anywhere: EVERY case sets CLOUD_SETUP_LOCAL_HOST to this machine's own hostname, so
# the hostname refusal is a safety net that stops the body (sudo installs, Postgres superuser,
# .env overwrite) if an earlier guard is ever missing. Cases d and e are expected to be stopped
# by that net. Never run setup.sh from here with the net disarmed.
#
# Usage: .claude/cloud/setup.probe.sh   (from anywhere)

set -uo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC="$SCRIPT_DIR/setup.sh"
MARKER='# written by .claude/cloud/setup.sh for a cloud VM'
HOST=$(uname -n)

TMPDIR_PROBE=$(mktemp -d)
trap 'rm -rf "$TMPDIR_PROBE"' EXIT

REPO="$TMPDIR_PROBE/repo"
mkdir -p "$REPO/.claude/cloud"
cp "$SRC" "$REPO/.claude/cloud/setup.sh"
git -C "$REPO" init -q
printf '.env\n' >"$REPO/.gitignore"
printf 'DISCORD_TOKEN=\n' >"$REPO/.env.example"

fail=0

# expect LABEL WANT_CMD... : ok when the command succeeds
expect() {
    local label=$1; shift
    if "$@"; then echo "ok: $label"; else echo "FAIL: $label"; fail=1; fi
}

# run_case VM_VALUE -> sets RC and OUT; the hostname net is always armed
run_case() {
    OUT="$TMPDIR_PROBE/out.log"
    (cd "$REPO" && CLOUD_SETUP_LOCAL_HOST="$HOST" CLOUD_ENV_FILE="$TMPDIR_PROBE/cloud-env.sh" \
        CLOUD_SETUP_VM="$1" bash "$REPO/.claude/cloud/setup.sh" >"$OUT" 2>&1)
    RC=$?
}

# check LABEL WANT_MSG: rc=2, the refusal message, and no "== host" banner
check() {
    expect "$1: rc=2" [ "$RC" = 2 ]
    expect "$1: message '$2'" grep -qF "cloud setup: $2" "$OUT"
    expect "$1: body never started" bash -c '! grep -qF "== host" "$1"' _ "$OUT"
}

VMMSG="refusing: CLOUD_SETUP_VM=1 is not set"
ENVMSG="refusing: .env exists and was not written by this script"
SYMMSG="refusing: .env is a symlink"
HOSTMSG="refusing on the Deck"

reset_env() { rm -f "$REPO/.env" "$TMPDIR_PROBE/target"; }

# Case a: no VM flag, unmarked .env present.
reset_env
printf 'DISCORD_TOKEN=real-secret-value\n' >"$REPO/.env"
cp "$REPO/.env" "$TMPDIR_PROBE/env.saved"
run_case ""
check a "$VMMSG"
expect "a: .env unchanged" cmp -s "$REPO/.env" "$TMPDIR_PROBE/env.saved"

# Case b: VM flag, unmarked .env.
run_case 1
check b "$ENVMSG"
expect "b: .env unchanged" cmp -s "$REPO/.env" "$TMPDIR_PROBE/env.saved"

# Case c: VM flag, .env is a symlink to a file.
reset_env
printf 'DISCORD_TOKEN=real-secret-value\n' >"$TMPDIR_PROBE/target"
cp "$TMPDIR_PROBE/target" "$TMPDIR_PROBE/target.saved"
ln -s "$TMPDIR_PROBE/target" "$REPO/.env"
run_case 1
check c "$SYMMSG"
expect "c: symlink target unchanged" cmp -s "$TMPDIR_PROBE/target" "$TMPDIR_PROBE/target.saved"

# Case f: VM flag, .env is a symlink to a MARKED file -> still refused (the write would follow the link).
reset_env
printf '%s\nDISCORD_TOKEN=x\n' "$MARKER" >"$TMPDIR_PROBE/target"
cp "$TMPDIR_PROBE/target" "$TMPDIR_PROBE/target.saved"
ln -s "$TMPDIR_PROBE/target" "$REPO/.env"
run_case 1
check f "$SYMMSG"
expect "f: symlink target unchanged" cmp -s "$TMPDIR_PROBE/target" "$TMPDIR_PROBE/target.saved"

# Case d: VM flag, .env whose first line is the marker -> passes both guards, the net stops it.
reset_env
printf '%s\nDISCORD_TOKEN=x\n' "$MARKER" >"$REPO/.env"
cp "$REPO/.env" "$TMPDIR_PROBE/env.saved"
run_case 1
check d "$HOSTMSG"
expect "d: .env unchanged" cmp -s "$REPO/.env" "$TMPDIR_PROBE/env.saved"

# Case e: VM flag, no .env -> the net stops it.
reset_env
run_case 1
check e "$HOSTMSG"
expect "e: no .env created" [ ! -e "$REPO/.env" ]

if [ "$fail" = 0 ]; then echo "setup probe: all ok"; else echo "setup probe: FAILURES"; fi
exit "$fail"
