#!/usr/bin/env bash
# Cloud VM setup for Tzurot's test suite, run once by .claude/cloud/step0.md.
# Ported from leket's .claude/cloud/setup.sh. Verified as root on the Default cloud image by a
# full cloud run with no FAILED/MISSING lines; the non-root (sudo) paths are unverified. The Postgres major is the installed server's
# (/usr/lib/postgresql); 16 is the pgvector pin only when no server is installed before the install step.
# Postgres: setup starts the image's own cluster (pg_ctlcluster) and installs only pgvector; it never
# installs a Postgres server, and prints "install FAILED: postgres" when the image has none.
#
# Node: the cloud Default environment's setup installs node 24 at /opt/node24; when
# that is present and reports v24.x it is used as-is. Otherwise setup provisions a
# pinned node v24.21.0 linux-x64 tarball (sha256 pinned here, so a nodejs.org-side
# change fails closed) into /usr/local/lib/tzurot-cloud-node24 and puts it first on
# PATH via the env file. Node is the one non-best-effort piece: if it cannot be
# provisioned, setup stops before the env file (exit 1) and no suite runs.
#
# Exit 0 = the env file was written (everything after it is best effort and reported);
# 1 = setup could not reach the env-file step (cwd, node provision, pnpm activation,
# temp file or write failure);
# 2 = refused (CLOUD_SETUP_VM unset, a symlinked .env, an existing .env this script did not
# write, or the local host's hostname). Every failure inside exit 0 prints a line
# the report must carry: MISSING / STILL MISSING, install FAILED, git FAILED.
set -u
cd -- "$(dirname -- "$0")/../.." || { echo "cloud setup: can't reach the repo root from $0" >&2; exit 1; }
envf=${CLOUD_ENV_FILE:-/tmp/cloud-env.sh}
# Refusals, in order. Setup sudo-installs packages, creates a Postgres superuser and writes .env, so it
# runs only where the VM flag is set, and (like the node prefix, which setup only replaces when its marker
# is present) only replaces a .env it wrote itself: a developer's real .env carries no marker.
envmarker='# written by .claude/cloud/setup.sh for a cloud VM'
if [ "${CLOUD_SETUP_VM:-}" != 1 ]; then
  echo "cloud setup: refusing: CLOUD_SETUP_VM=1 is not set (step0.md sets it on the cloud VM)" >&2; exit 2
fi
if [ -L .env ]; then
  echo "cloud setup: refusing: .env is a symlink (setup never writes one; the write would follow it)" >&2; exit 2
fi
if [ -e .env ] && [ "$(head -n 1 .env 2>/dev/null)" != "$envmarker" ]; then
  echo "cloud setup: refusing: .env exists and was not written by this script (it would be overwritten)" >&2; exit 2
fi
local_host=${CLOUD_SETUP_LOCAL_HOST:-steamdeck}   # set it to this machine's name to run the body elsewhere
case "$(uname -n)" in "$local_host") echo "cloud setup: refusing on the Deck ($(uname -n))" >&2; exit 2 ;; esac

echo "== host"
uname -n; nproc
. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-unknown os}"
echo "node: $(command -v node >/dev/null && node --version 2>&1 || echo MISSING)"
for t in git curl psql pg_ctlcluster redis-server redis-cli pgrep free; do
  printf '%s: %s\n' "$t" "$(command -v "$t" || echo MISSING)"
done

# ---- node 24 -------------------------------------------------------------------------
nodepathline=
nodeprefix=${CLOUD_NODE_PREFIX:-/usr/local/lib/tzurot-cloud-node24}
nver=v24.21.0   # the pinned tarball's version; the sha below is pinned to it
nodemarker=.tzurot-cloud-node
nvmaj() { "$1" --version 2>/dev/null | sed -n 's/^v\([0-9][0-9]*\)\..*/\1/p'; }
if [ "$(nvmaj /opt/node24/bin/node)" = 24 ]; then
  export PATH="/opt/node24/bin:$PATH"
  nodepathline='export PATH="/opt/node24/bin:$PATH"'
  echo "node: using /opt/node24 ($(node --version)); provisioning skipped"
elif [ "$("$nodeprefix/bin/node" --version 2>/dev/null)" = "$nver" ]; then
  # A re-run must keep the provisioned prefix on PATH, or the env file would revert to the image's node.
  export PATH="$nodeprefix/bin:$PATH"
  nodepathline="export PATH=\"$nodeprefix/bin:\$PATH\""
  echo "node: PATH leads with $nodeprefix/bin ($nver); provisioning skipped"
elif [ "$(nvmaj "$(command -v node || echo /nonexistent)")" = 24 ]; then
  nodepathline=:   # the system node is already 24; nothing to export
  echo "node: system node is $(node --version); provisioning skipped"
else
  nv=$(node --version 2>/dev/null)
  dlc=
  if command -v curl >/dev/null; then dlc="curl -fsSL --retry 2 -o"
  elif command -v wget >/dev/null; then dlc="wget -q -O"
  fi
  dlp=$(mktemp -d) || dlp=
  ok=1
  if [ -z "$dlc" ]; then echo "node install FAILED: no curl or wget on PATH"; ok=
  elif [ -z "$dlp" ]; then echo "node install FAILED: no temp dir"; ok=
  elif [ "$(uname -m)" != x86_64 ]; then echo "node install FAILED: unsupported arch $(uname -m) (the pinned tarball is linux-x64)"; ok=
  fi
  tgz=node-$nver-linux-x64.tar.gz
  sha=6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff
  if [ "$ok" = 1 ]; then
    # timeout bounds a stalled dist server so the FAILED line lands before the Bash call's cap.
    if ! timeout 180 $dlc "$dlp/$tgz" "https://nodejs.org/dist/$nver/$tgz"; then
      echo "node install FAILED: download of $nver"; ok=
    elif ! printf '%s  %s\n' "$sha" "$tgz" | (cd "$dlp" && sha256sum -c -); then
      echo "node install FAILED: sha256 of $tgz (want $sha)"; ok=
    fi
  fi
  if [ "$ok" = 1 ]; then
    # Replace only a prefix setup itself provisioned (marker file): CLOUD_NODE_PREFIX is a
    # knob, and rm -rf on a directory setup does not own is not acceptable.
    if [ -d "$nodeprefix" ] && [ ! -f "$nodeprefix/$nodemarker" ]; then
      echo "node install FAILED: $nodeprefix exists and is not a tzurot-provisioned node (no $nodemarker marker); refusing to replace it"; ok=
    else
      rm -rf "$nodeprefix"
      if ! mkdir -p "$nodeprefix" \
         || ! tar -xzf "$dlp/$tgz" -C "$nodeprefix" --strip-components=1; then
        echo "node install FAILED: unpack into $nodeprefix"; ok=
      elif [ "$("$nodeprefix/bin/node" --version 2>/dev/null)" != "$nver" ]; then
        echo "node install FAILED: $nodeprefix/bin/node does not report $nver (binary or library mismatch)"; ok=
      else
        echo "$nver" > "$nodeprefix/$nodemarker"
      fi
    fi
  fi
  [ -z "$dlp" ] || rm -rf "$dlp"
  if [ "$ok" = 1 ]; then
    export PATH="$nodeprefix/bin:$PATH"
    nodepathline="export PATH=\"$nodeprefix/bin:\$PATH\""
    echo "node: system was ${nv:-absent}; installed $nver at $nodeprefix (node now reports $(node --version))"
  else
    echo "node: VERSION PROBLEM (system ${nv:-absent}; provisioning $nver failed): stop and report"
    rm -f "$envf"   # no env file, no suite run: a stale one from an earlier run must not survive
    exit 1
  fi
fi

# ---- pnpm via corepack ----------------------------------------------------------------
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 LC_ALL=C.UTF-8
pnpm_want=$(node -p "require('./package.json').packageManager" 2>/dev/null)
if [ -z "$pnpm_want" ]; then
  echo "pnpm install FAILED: no packageManager field readable from package.json"
  rm -f "$envf"; exit 1
fi
# corepack ships with node 24; `prepare --activate` fetches the pinned pnpm (timeout: a registry hang).
if ! { timeout 180 corepack enable && timeout 180 corepack prepare "$pnpm_want" --activate; }; then
  echo "pnpm install FAILED: corepack could not activate $pnpm_want"
  rm -f "$envf"; exit 1
fi
echo "pnpm: $(pnpm --version 2>&1) (want ${pnpm_want%%+*})"

# ---- env file -------------------------------------------------------------------------
db_url=postgresql://tzurot:tzurot@localhost:5432/tzurot_integration_test   # the lane-a integration DB name
tmp=$(mktemp "$envf.XXXXXX") || { rm -f "$envf"; echo "cloud setup: can't create a temp file beside $envf" >&2; exit 1; }
{ echo "# written by .claude/cloud/setup.sh; source before running repo tools"
  [ "$nodepathline" = : ] || echo "$nodepathline"
  echo "export LC_ALL=C.UTF-8"
  echo "export COREPACK_ENABLE_DOWNLOAD_PROMPT=0"
  echo "export CI=true"
  echo "export DATABASE_URL=$db_url"
  echo "export REDIS_URL=redis://localhost:6379"
  echo "export REDIS_IP_FAMILY=4"   # the VM has no IPv6
} > "$tmp" && mv -f "$tmp" "$envf" || { rm -f "$tmp" "$envf"; echo "cloud setup: can't write $envf" >&2; exit 1; }
echo "user $(id -un) (uid $(id -u))"
echo "== env file $envf"; cat "$envf"

# ---- everything below is best effort; each failure prints a line the report carries ---
sudo=; [ "$(id -u)" = 0 ] || sudo=sudo

echo "== git"
if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = true ]; then
  timeout 300 git fetch --unshallow origin || echo "git FAILED: fetch --unshallow"
fi
# quality's guard:workflow-sync and the guard:hook-probes develop-guard probe need local main and develop.
cur=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
case "$cur" in
  main|develop) echo "git FAILED: current branch is $cur; the local-branch fetch below would be refused" ;;
  *) timeout 300 git fetch origin +main:main +develop:develop || echo "git FAILED: fetch of local main and develop" ;;
esac

echo "== installs (best effort)"
alog=$(mktemp) || alog=/dev/null
apt_tail() { tail -n 3 "$alog" | cut -c1-200 | sed 's/^/  apt: /'; }
apt_ready=
apt_prep() {   # one update per run, retried once; the error is kept and its tail printed
  [ -z "$apt_ready" ] || return 0
  command -v apt-get >/dev/null || { echo "no apt-get; cannot install"; return 1; }
  local try rc wait_s=${CLOUD_APT_RETRY_SLEEP:-15}
  for try in 1 2; do
    if timeout 120 $sudo apt-get update -qq >"$alog" 2>&1; then apt_ready=1; return 0; else rc=$?; fi
    if [ "$try" = 1 ]; then echo "apt-get update failed (status $rc), retrying in $wait_s s:"; apt_tail; sleep "$wait_s"
    else echo "apt-get update failed again (status $rc):"; apt_tail; fi
  done
  return 1
}
apt_get() {
  apt_prep || { echo "install FAILED: $1 (apt update)"; return; }
  if timeout 300 $sudo apt-get install -y -qq "$1" >"$alog" 2>&1; then echo "installed $1"
  else echo "install FAILED: $1 (status $?)"; apt_tail; fi
}
command -v redis-server >/dev/null || apt_get redis-server
# pgvector's control file is the extension-availability probe (the Default env's setup normally installs it).
pgmajor=$(ls /usr/lib/postgresql 2>/dev/null | sort -n | tail -n 1); pgmajor=${pgmajor:-16}   # pre-install pin
ls "/usr/share/postgresql/$pgmajor/extension/vector.control" >/dev/null 2>&1 || apt_get "postgresql-$pgmajor-pgvector"
[ "$alog" = /dev/null ] || rm -f "$alog"

echo "== redis"
if command -v redis-server >/dev/null; then
  redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes --dir /tmp >/dev/null   # --dir keeps dump.rdb out of the repo
  for _ in 1 2 3 4 5; do redis-cli ping 2>/dev/null | grep -q PONG && break; sleep 1; done
  redis-cli ping 2>&1 | grep -q PONG && echo "redis ok" || echo "install FAILED: redis (no PONG)"
fi

echo "== postgres"
# Postgres commands run as the postgres user: sudo -u when this is not root; su at root (sudo not needed there).
as_postgres() {
  if [ -n "$sudo" ]; then $sudo -u postgres sh -c "$1"; else su postgres -c "$1"; fi
}
if command -v pg_ctlcluster >/dev/null; then
  pgmajor=$(ls /usr/lib/postgresql 2>/dev/null | sort -n | tail -n 1)
  if [ -z "$pgmajor" ]; then echo "install FAILED: postgres (no server major under /usr/lib/postgresql)"
  else
    $sudo pg_ctlcluster "$pgmajor" main start 2>&1 || true   # already-running is not an error here; readiness is checked below
    pgok=
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if as_postgres "psql -tAc 'select 1'" >/dev/null 2>&1; then pgok=1; break; fi; sleep 1
    done
    if [ -z "$pgok" ]; then echo "install FAILED: postgres (cluster $pgmajor/main not accepting connections)"
    else
      as_postgres "psql -tAc \"select 1 from pg_roles where rolname='tzurot'\"" | grep -qx 1 \
        || as_postgres "psql -c \"CREATE ROLE tzurot LOGIN SUPERUSER PASSWORD 'tzurot'\"" \
        || echo "install FAILED: postgres role tzurot"
      as_postgres "psql -tAc \"select 1 from pg_database where datname='tzurot_integration_test'\"" | grep -qx 1 \
        || as_postgres "createdb -O tzurot tzurot_integration_test" \
        || echo "install FAILED: postgres database tzurot_integration_test"
      as_postgres "psql -d tzurot_integration_test -c 'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS citext'" \
        || echo "install FAILED: postgres extensions vector/citext"
    fi
  fi
else
  echo "install FAILED: postgres (pg_ctlcluster missing: the image has no Postgres; setup installs only pgvector)"
fi

echo "== .env"
if git check-ignore -q .env; then
  # DATABASE_URL and REDIS_URL are pinned in .env too, so the tooling resolves the VM's values whichever
  # of the process env or .env it reads first (not verified which wins).
  # REDIS_IP_FAMILY=4 is exported via $envf only (not appended to .env) so .env stays in active-key
  # lockstep with .env.example for `pnpm ops guard:env-example`.
  if { printf '%s\n' "$envmarker"; cat .env.example; } > .env \
    && sed -i -E 's/^(BOT_OWNER_ID|DISCORD_CLIENT_ID|GUILD_ID)=.*/\1=100000000000000000/' .env \
    && sed -i -E "s|^DATABASE_URL=.*|DATABASE_URL=$db_url|; s|^REDIS_URL=.*|REDIS_URL=redis://localhost:6379|" .env; then
    echo ".env ok"
  else
    echo "install FAILED: .env"
  fi
else
  echo "install FAILED: .env (not gitignored; refusing to write it)"
fi

echo "== pnpm install"
. "$envf"
if timeout 900 pnpm install --frozen-lockfile >/tmp/pnpm-install.log 2>&1; then echo "pnpm install ok"
else echo "install FAILED: pnpm install --frozen-lockfile (status $?)"; tail -n 5 /tmp/pnpm-install.log | cut -c1-200 | sed 's/^/  pnpm: /'; fi
if timeout 300 npx prisma generate >/tmp/prisma-generate.log 2>&1; then echo "prisma generate ok"
else echo "install FAILED: prisma generate (status $?)"; tail -n 5 /tmp/prisma-generate.log | cut -c1-200 | sed 's/^/  prisma: /'; fi
if timeout 900 pnpm --filter "./packages/**" build >/tmp/pkg-build.log 2>&1; then echo "package build ok"
else echo "install FAILED: packages build (status $?)"; tail -n 5 /tmp/pkg-build.log | cut -c1-200 | sed 's/^/  build: /'; fi
# db:deploy is non-interactive and reads DATABASE_URL from the process env (run-migration.ts runs
# `prisma migrate deploy` then `prisma generate` for env=local; no TTY, no confirmation). It needs the
# built tooling package, hence after the packages build. 03-database.md bans raw prisma migrate.
if timeout 600 pnpm ops db:deploy >/tmp/db-deploy.log 2>&1; then echo "migrations ok"
else echo "install FAILED: migrations (pnpm ops db:deploy, status $?)"; tail -n 5 /tmp/db-deploy.log | cut -c1-200 | sed 's/^/  migrate: /'; fi

# The checks above ran before the installs; this re-check states the outcome. The report must
# not ignore a STILL MISSING line.
for t in node pnpm psql redis-cli; do
  command -v "$t" >/dev/null || echo "$t: STILL MISSING after installs"
done
exit 0
