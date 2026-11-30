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

One-time host setup, as root (Node 24 with npm installed system-wide at `/usr/bin/node` and `/usr/bin/npm`;
`<ssh user>` is the account you ssh in as, `<old home>` its home if Hermes ran there as a user service before):

    useradd --system --create-home --home-dir /home/hermes --shell /usr/sbin/nologin hermes
    # moving an existing install: stop the old user units first, as <ssh user>:
    #   systemctl --user disable --now hermes.service hermes-backup.timer
    mkdir -p /home/hermes/.config
    mv <old home>/hermes /home/hermes/hermes
    mv <old home>/.config/hermes /home/hermes/.config/hermes
    sed -i 's#<old home>/#/home/hermes/#g' /home/hermes/.config/hermes/hermes.env
    ln -sfn "/home/hermes/hermes/releases/$(basename "$(readlink /home/hermes/hermes/current)")" /home/hermes/hermes/current
    chown -R hermes:hermes /home/hermes && chmod 700 /home/hermes
    cp /home/hermes/hermes/current/ops/hermes.service /home/hermes/hermes/current/ops/hermes-backup.service \
       /home/hermes/hermes/current/ops/hermes-backup.timer /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now hermes.service hermes-backup.timer
    visudo -f /etc/sudoers.d/hermes

with `/etc/sudoers.d/hermes` holding exactly these rules (the service user may restart, stop and start its own
service and nothing else as root; the ssh user may run a script as `hermes`, never as root):

    hermes ALL=(root) NOPASSWD: /usr/bin/systemctl restart hermes.service, /usr/bin/systemctl stop hermes.service, /usr/bin/systemctl start hermes.service
    <ssh user> ALL=(hermes) NOPASSWD: /usr/bin/bash

On a fresh host, skip the `mv`, `sed` and `ln` lines, write `/home/hermes/.config/hermes/hermes.env`, copy the units from a
checkout's `ops/`, and run the first deploy before `systemctl enable --now`.

Backups run nightly (`hermes-backup.timer`): an online SQLite backup, integrity-checked, encrypted with
`age` to `HERMES_BACKUP_AGE_RECIPIENT`, keeping the newest of each of the last 14 days + 12 months,
plus every backup from the last 48 hours, so the pre-deploy backup survives same-day and nightly runs for two days.
Restore never overwrites; as `hermes` (`sudo -u hermes -H bash`), write the output inside the mode-700 `~/hermes/data` (it is plaintext):

    npm run backup -- restore --archive hermes-<stamp>.db.age --identity <age identity> --out ~/hermes/data/restored.db

Then swap it in:

    sudo -n /usr/bin/systemctl stop hermes.service
    cd ~/hermes/data && aside="pre-restore-$(date -u +%Y%m%dT%H%M%SZ)" && mkdir "$aside"
    for f in hermes.db hermes.db-wal hermes.db-shm; do [ -e "$f" ] && mv "$f" "$aside/"; done
    mv restored.db hermes.db
    sudo -n /usr/bin/systemctl start hermes.service
    curl -fsS http://127.0.0.1:<HERMES_PORT>/v1/health

Transaction history from before Hermes was imported once from Actual Budget (rows with `source = 'actual'`); each account's `cutover_date` marks where bank sync takes over.

The iPhone app reaches the server through a reverse proxy with TLS: see `ops/nginx-hermes.conf.example`.
The server itself stays bound to 127.0.0.1; every API call needs the bearer token.

Set `TZ` (an IANA zone such as `America/New_York`) in `~/.config/hermes/hermes.env`: net worth snapshots are dated by the server's local day.
