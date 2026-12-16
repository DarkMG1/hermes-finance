# Hermes

Personal finance app for one person: Plaid bank sync into a SQLite ledger, with an
iOS app.

    nvm use && npm ci
    git config core.hooksPath .githooks   # gitleaks on every commit (brew install gitleaks)
    npm run check

## Operations

The server runs as a hardened system service under the unprivileged `hermes` user on one host, bound to loopback.

    HERMES_DEPLOY_HOST=<ssh alias> scripts/deploy.sh   # deploy committed HEAD

The deploy runs every remote step as `HERMES_DEPLOY_USER` (default `hermes`) through `sudo -n -u hermes -H bash -s`,
installs dependencies with the system `/usr/bin/npm`, and controls the service only with
`sudo -n /usr/bin/systemctl restart|stop|start hermes.service`. It never installs unit files: when a release's
`ops/*.service` or `ops/*.timer` differs from the copy in `/etc/systemd/system`, it prints a warning naming them;
install those as root (`cp` + `systemctl daemon-reload`).

Host layout, all in the `hermes` user's home (`~` below): `~/hermes/releases/<sha>`, `~/hermes/current` (symlink),
`~/hermes/data/hermes.db`, `~/hermes/backups`, secrets in `~/.config/hermes/hermes.env` (see `.env.example`;
`HERMES_DB_PATH`, `HERMES_BACKUP_DIR` and any other paths must be under `/home/hermes/hermes/data` or `/home/hermes/hermes/backups`
to be writable, as the units allow nothing else). Units live in `ops/`.

One-time host setup, in this order. `<ssh user>` is the account you ssh in as and `<ssh alias>` its ssh host alias; `<old home>`
is that account's home when moving an install that ran there as a user service. Commands are run as root unless they say otherwise.

1. Prerequisites: Node 24 with npm installed system-wide, and `age` on the `PATH`.

       /usr/bin/node --version && /usr/bin/npm --version && command -v age

2. Create the service user.

       useradd --system --create-home --home-dir /home/hermes --shell /usr/sbin/nologin hermes

3. Moving an existing install only: as `<ssh user>`, stop and remove the old user units.

       systemctl --user disable --now hermes.service hermes-backup.timer
       rm -f ~/.config/systemd/user/hermes*
       systemctl --user daemon-reload

4. Move the data and config, and point the env file and the `current` link at the new home (the `sed` only finds paths written
   in full, so every path in `hermes.env` must be absolute).

       mkdir -p /home/hermes/.config
       mv <old home>/hermes /home/hermes/hermes
       mv <old home>/.config/hermes /home/hermes/.config/hermes
       sed -i 's#<old home>/#/home/hermes/#g' /home/hermes/.config/hermes/hermes.env
       ln -sfn "/home/hermes/hermes/releases/$(basename "$(readlink /home/hermes/hermes/current)")" /home/hermes/hermes/current

   On a fresh host instead: `mkdir -p /home/hermes/hermes /home/hermes/.config/hermes`, then write
   `/home/hermes/.config/hermes/hermes.env` from `.env.example`.

5. Hand it all to `hermes`; the env file holds secrets.

       chown -R hermes:hermes /home/hermes
       chmod 700 /home/hermes
       chmod 600 /home/hermes/.config/hermes/hermes.env

6. Sudo rules: the service user may restart, stop and start its own service and nothing else as root; the ssh user may
   run a script as `hermes`, never as root. Check the file before relying on it.

       cat > /etc/sudoers.d/hermes <<'RULES'
       hermes ALL=(root) NOPASSWD: /usr/bin/systemctl restart hermes.service, /usr/bin/systemctl stop hermes.service, /usr/bin/systemctl start hermes.service
       <ssh user> ALL=(hermes) NOPASSWD: /usr/bin/bash
       RULES
       chmod 440 /etc/sudoers.d/hermes
       visudo -cf /etc/sudoers.d/hermes

7. Install the units from your checkout of the release you are about to deploy (never from an old release's `ops/`).
   From your machine, at that commit:

       scp ops/hermes.service ops/hermes-backup.service ops/hermes-backup.timer <ssh alias>:/tmp/

   Then on the host, as root:

       install -m 644 /tmp/hermes.service /tmp/hermes-backup.service /tmp/hermes-backup.timer /etc/systemd/system/
       systemctl daemon-reload

8. Moving an existing install: start the moved release under the new unit and check it is healthy before the first deploy, so a
   failed deploy leaves it running. On a fresh host, only `systemctl enable hermes.service` (there is no release yet).

       systemctl enable --now hermes.service
       sudo -u hermes -H bash -c 'set -a; . ~/.config/hermes/hermes.env; curl -fsS -H @- "http://127.0.0.1:${HERMES_PORT:-5010}/v1/health" <<<"authorization: Bearer $HERMES_API_TOKEN"'

   If it is ever down after a failed step: `systemctl start hermes.service`.

9. First deploy, from your machine (it backs up the database, then restarts the service on the new release):

       HERMES_DEPLOY_HOST=<ssh alias> scripts/deploy.sh

10. Turn on the nightly backups.

       systemctl enable --now hermes-backup.timer

Backups run nightly (`hermes-backup.timer`): an online SQLite backup, integrity-checked, encrypted with
`age` to `HERMES_BACKUP_AGE_RECIPIENT`, keeping the newest of each of the last 14 days + 12 months,
plus every backup from the last 48 hours, so the pre-deploy backup survives same-day and nightly runs for two days.
Restore never overwrites; as `hermes` (`sudo -u hermes -H bash`), write the output inside the mode-700 `~/hermes/data` (it is plaintext):

    cd ~/hermes/current && npm run backup -- restore --archive ~/hermes/backups/hermes-<stamp>.db.age --identity <age identity> --out ~/hermes/data/restored.db

If restore refuses a leftover file (such as `restored.db.partial` from an interrupted restore), check that no other restore is running, delete the named file (it is plaintext) and rerun.

Then swap it in:

    sudo -n /usr/bin/systemctl stop hermes.service
    cd ~/hermes/data && aside="pre-restore-$(date -u +%Y%m%dT%H%M%SZ)" && mkdir "$aside"
    for f in hermes.db hermes.db-wal hermes.db-shm hermes.db-journal; do [ -e "$f" ] && mv "$f" "$aside/"; done
    mv restored.db hermes.db
    sudo -n /usr/bin/systemctl start hermes.service
    curl -fsS http://127.0.0.1:<HERMES_PORT>/v1/health

Transaction history from before Hermes was imported once from Actual Budget (rows with `source = 'actual'`); each account's `cutover_date` marks where bank sync takes over.

The iPhone app reaches the server through a reverse proxy with TLS: see `ops/nginx-hermes.conf.example`.
The server itself stays bound to 127.0.0.1; every API call needs the bearer token.

Set `TZ` (an IANA zone such as `America/New_York`) in `~/.config/hermes/hermes.env`: net worth snapshots are dated by the server's local day.
