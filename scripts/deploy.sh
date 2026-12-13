#!/usr/bin/env bash
# Deploy the committed HEAD to the VPS: copy, install deps on the host, back up, switch, restart, verify.
# Every remote step runs as the unprivileged service user; installing the systemd units is a one-time root step (README).
set -euo pipefail

HOST="${HERMES_DEPLOY_HOST:?set HERMES_DEPLOY_HOST to the ssh host alias}"
DEPLOY_USER="${HERMES_DEPLOY_USER:-hermes}"
[[ "$DEPLOY_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "deploy: bad HERMES_DEPLOY_USER" >&2; exit 1; }
SSH=(ssh -o BatchMode=yes -o LogLevel=ERROR "$HOST" sudo -n -u "$DEPLOY_USER" -H bash -s)

cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git status --porcelain)" ]; then
  echo "deploy: working tree is not clean" >&2
  exit 1
fi
SHA="$(git rev-parse HEAD)"
# only what is on GitHub's main ships: a local commit with a PR-like subject cannot pass the gate
git fetch -q origin main
# first-parent: a merged branch's inner commit (main^2) is on main but never went through a merge on its own
# grep reads to the end (no -q): an early exit would SIGPIPE rev-list and fail the pipeline under pipefail
git rev-list --first-parent refs/remotes/origin/main | grep -Fx "$SHA" >/dev/null || { echo "deploy: $SHA is not on origin/main's first-parent line" >&2; exit 1; }
echo "deploy: $SHA -> $HOST"

# shellcheck disable=SC2016 # $HOME must expand on the host, not here
live="$("${SSH[@]}" <<<'readlink "$HOME/hermes/current" 2>/dev/null || true')"
if [[ "$live" == */releases/"$SHA" ]]; then
  echo "deploy: $SHA is already live; restart with sudo -n /usr/bin/systemctl restart hermes.service" >&2
  exit 1
fi

if [ -n "$live" ]; then
  [[ "${live##*/}" =~ ^[0-9a-f]{40}$ ]] || { echo "deploy: live release ${live##*/} is not a commit sha; refusing" >&2; exit 1; }
  gate="$(node scripts/pipeline-check.ts deploy "${live##*/}" "$SHA" 2>&1)" || { echo "$gate" >&2; exit 1; }
  echo "$gate"
  grep -qx 'pipeline: ok' <<<"$gate" || { echo "deploy: pipeline check did not report ok" >&2; exit 1; }
elif [ "${HERMES_DEPLOY_FIRST:-}" = 1 ]; then
  echo "deploy: no live release; first deploy (HERMES_DEPLOY_FIRST=1), skipping the pipeline check" >&2
else
  echo "deploy: no live release found; for a first deploy on a new host set HERMES_DEPLOY_FIRST=1" >&2
  exit 1
fi

# bash reads a piped script a byte at a time, so tar gets the archive that follows the first line
tok="$(date +%s).$$"
{
  # the lock and a per-deploy staging dir: a second deploy of the same sha must not wipe or cut this one's tree
  echo "set -e; mkdir -p \"\$HOME/hermes/releases\"; exec 9>\"\$HOME/hermes/.deploy.lock\"; flock -n 9 || { echo 'deploy: another deploy is running' >&2; exit 1; }; d=\"\$HOME/hermes/releases/$SHA.tmp.$tok\"; rm -rf \"\$d\"; mkdir -p \"\$d\"; exec tar -x -C \"\$d\""
  git archive --format=tar "$SHA" package.json package-lock.json .nvmrc shared server ops
} | "${SSH[@]}"

"${SSH[@]}" "$SHA" "$tok" "$live" <<'REMOTE'
set -euo pipefail
sha="$1"
root="$HOME/hermes"
rel="$root/releases/$sha"
# held to the end: a second deploy gated against the same live release must not switch current back
exec 9>"$root/.deploy.lock"
flock -n 9 || { echo "deploy: another deploy is running" >&2; exit 1; }
[ "$(readlink "$root/current" 2>/dev/null || true)" = "${3:-}" ] || { echo "deploy: current changed since the pipeline check; rerun" >&2; exit 1; }
envfile="$HOME/.config/hermes/hermes.env"
test -f "$envfile" || { echo "deploy: missing $envfile" >&2; exit 1; }
# before anything changes: the service is installed and this user may restart it, so a failure later lands in the rollback
test -f /etc/systemd/system/hermes.service || { echo "deploy: hermes.service is not installed in /etc/systemd/system (see README)" >&2; exit 1; }
sudo -n -l /usr/bin/systemctl restart hermes.service >/dev/null || { echo "deploy: no sudo rule to restart hermes.service (see README)" >&2; exit 1; }

cd "$rel.tmp.$2"
/usr/bin/npm ci --omit=dev --no-audit --no-fund --loglevel=error
cd "$root"
rm -rf "$rel"
mv "$rel.tmp.$2" "$rel"
# still under the lock: failed uploads' staging dirs
rm -rf "$root"/releases/*.tmp.*

mkdir -p "$root/data" "$root/backups"
chmod 700 "$root/data" "$root/backups"
stale=""
for unit in "$rel"/ops/*.service "$rel"/ops/*.timer; do
  cmp -s "$unit" "/etc/systemd/system/$(basename "$unit")" || stale="$stale $(basename "$unit")"
done
if [ -n "$stale" ]; then
  echo "deploy: WARNING: these units differ from /etc/systemd/system:$stale" >&2
  echo "deploy: as root, copy them from $rel/ops to /etc/systemd/system and run systemctl daemon-reload (see README)" >&2
fi

if [ -f "$root/data/hermes.db" ]; then
  (cd "$rel" && /usr/bin/node --env-file="$envfile" server/src/backup-cli.ts backup)
fi

schema_version() {
  (cd "$1" && /usr/bin/node -e "const D=require('better-sqlite3');const db=new D(process.argv[1],{readonly:true});console.log(db.prepare('SELECT MAX(version) AS v FROM migrations').get().v ?? 0)" "$root/data/hermes.db" 2>/dev/null) || echo unknown
}
before="$(schema_version "$rel")"

prev="$(readlink "$root/current" 2>/dev/null || true)"
ln -sfn "$rel" "$root/current.new"
mv -T "$root/current.new" "$root/current"
printf 'HERMES_GIT_SHA=%s\n' "$sha" > "$root/release.env"

set -a
# shellcheck source=/dev/null
. "$envfile"
set +a
port="${HERMES_PORT:-5010}"
restarted=1
sudo -n /usr/bin/systemctl restart hermes.service || { restarted=0; echo "deploy: restarting hermes.service failed" >&2; }
for _ in $(seq 1 30); do
  [ "$restarted" = 1 ] || break
  if curl -fsS -H @- "http://127.0.0.1:${port:-5010}/v1/health" 2>/dev/null <<<"authorization: Bearer $HERMES_API_TOKEN" | grep -q "\"gitSha\":\"$sha\""; then
    echo "deploy: healthy at $sha (previous: ${prev:-none})"
    find "$root/releases" -mindepth 1 -maxdepth 1 -type d ! -name '*.tmp.*' -printf '%T@ %p\n' | sort -rn | tail -n +6 | cut -d' ' -f2- | xargs -r rm -rf
    exit 0
  fi
  sleep 1
done
echo "deploy: /v1/health did not report $sha" >&2
if [ -n "$prev" ]; then
  if ! sudo -n /usr/bin/systemctl stop hermes.service; then
    echo "deploy: rollback failed: could not stop the failed service" >&2
    exit 1
  fi
  after="$(schema_version "$rel")"
  if [ "$before" != unknown ] && [ "$before" = "$after" ]; then
    previous_sha="$(basename "$prev")"
    if ln -sfn "$prev" "$root/current.new" && mv -T "$root/current.new" "$root/current" &&
      printf 'HERMES_GIT_SHA=%s\n' "$previous_sha" > "$root/release.env" && sudo -n /usr/bin/systemctl start hermes.service; then
      for _ in $(seq 1 30); do
        if curl -fsS -H @- "http://127.0.0.1:${port:-5010}/v1/health" 2>/dev/null <<<"authorization: Bearer $HERMES_API_TOKEN" | grep -q "\"gitSha\":\"$previous_sha\""; then
          echo "deploy: rolled back to $previous_sha (schema unchanged at version $before)" >&2
          exit 1
        fi
        sleep 1
      done
    fi
    echo "deploy: rollback failed: previous release did not become healthy" >&2
  elif [ "$before" = unknown ] || [ "$after" = unknown ]; then
    echo "deploy: could not read the schema version; restore the pre-deploy backup before restarting the previous release" >&2
  else
    echo "deploy: schema changed $before -> $after; restore the pre-deploy backup before restarting the previous release" >&2
  fi
  if sudo -n /usr/bin/systemctl stop hermes.service; then
    echo "deploy: hermes.service is stopped" >&2
  else
    echo "deploy: could not confirm hermes.service is stopped; check its status before recovery" >&2
  fi
  echo "restart previous release (restore the pre-deploy backup first if the schema changed or could not be read):" >&2
  echo "  ln -sfn '$prev' '$root/current.new' && mv -T '$root/current.new' '$root/current' && printf 'HERMES_GIT_SHA=%s\n' '$(basename "$prev")' > '$root/release.env' && sudo -n /usr/bin/systemctl start hermes.service" >&2
  echo "restart new release:" >&2
  echo "  ln -sfn '$rel' '$root/current.new' && mv -T '$root/current.new' '$root/current' && printf 'HERMES_GIT_SHA=%s\n' '$sha' > '$root/release.env' && sudo -n /usr/bin/systemctl start hermes.service" >&2
fi
exit 1
REMOTE
