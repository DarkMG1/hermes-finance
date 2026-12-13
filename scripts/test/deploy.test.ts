import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const deploy = readFileSync(new URL('../deploy.sh', import.meta.url), 'utf8');
const rollback = deploy.slice(deploy.indexOf('echo "deploy: /v1/health did not report'), deploy.lastIndexOf('\nREMOTE'));
const restartOn = deploy.slice(deploy.indexOf('set -a\n'), deploy.lastIndexOf('\nREMOTE'));

// Run the real failure branch with fake service, schema, switch and health commands.
function runRollback(scenario: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-rollback-'));
  try {
    const result = spawnSync('bash', ['-s', '--', dir, scenario], { encoding: 'utf8', input: `
set -euo pipefail
root="$1"
scenario="$2"
rel="$root/releases/new"
prev="$root/releases/old"
sha=new
before=22
[ "$scenario" != unknown-before ] || before=unknown
port=5010
envfile="$root/host.env"
: > "$envfile"
HERMES_API_TOKEN=synthetic-health-token
stopped=0
stops=0
[ "$scenario" != env-fails ] || mkdir "$root/release.env"
sudo() {
  # only the exact commands the host's sudoers rule allows
  [ "$1 $2 $4 $#" = "-n /usr/bin/systemctl hermes.service 4" ] || return 99
  shift 2
  echo "service:$1" >> "$root/trace"
  if [ "$1" = stop ]; then
    stops=$((stops + 1))
    [ "$scenario" != stop-fails ] || return 1
    [ "$scenario:$stops" != recovery-stop-fails:2 ] || return 1
    stopped=1
  elif [ "$1" = start ]; then
    stopped=0
  fi
  [ "$scenario:$1" != restart-fails:restart ] || return 1
  [ "$scenario:$1" != start-fails:start ]
}
schema_version() {
  echo "schema:$stopped" >> "$root/trace"
  if [ "$scenario" = unknown-after ]; then echo unknown
  elif [ "$scenario:$stopped" = migration:1 ]; then echo 23; else echo 22; fi
}
ln() { echo switch >> "$root/trace"; [ "$scenario" != switch-fails ]; }
mv() { echo move >> "$root/trace"; [ "$scenario" != move-fails ]; }
curl() {
  [ "$2" = -H ] && [ "$3" = @- ] && [ "$(cat)" = "authorization: Bearer $HERMES_API_TOKEN" ] || return 22
  [ "$4" = "http://127.0.0.1:5010/v1/health" ] || return 22
  echo health >> "$root/trace"
  if [ "$scenario" = unhealthy ] || [ "$scenario" = recovery-stop-fails ]; then echo '{"gitSha":"new"}'; else echo '{"gitSha":"old"}'; fi
}
sleep() { :; }
${scenario === 'restart-fails' ? restartOn : rollback}
` });
    return { ...result, root: dir, trace: readFileSync(join(dir, 'trace'), 'utf8').trim().split('\n') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('rollback stops the migrating server before reading its final schema', () => {
  const r = runRollback('migration');
  assert.equal(r.status, 1);
  assert.deepEqual(r.trace.slice(0, 2), ['service:stop', 'schema:1']);
  assert.match(r.stderr, /schema changed 22 -> 23/);
  assert.doesNotMatch(r.stderr, /rolled back/);
});

test('deploy sources the host env and authenticates its detailed health probe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-health-'));
  try {
    const health = deploy.slice(deploy.indexOf('set -a\n'), deploy.indexOf('echo "deploy: /v1/health did not report'));
    const r = spawnSync('bash', ['-s', '--', dir], { encoding: 'utf8', input: `
set -euo pipefail
root="$1"
envfile="$root/host.env"
printf '%s\n' 'HERMES_API_TOKEN="synthetic-health-token"' 'HERMES_PORT=5123' > "$envfile"
HERMES_API_TOKEN=wrong-inherited-token
HERMES_PORT=5999
sha=new
prev=old
curl() {
  # the token comes on stdin, never in argv
  [ "$2" = -H ] && [ "$3" = @- ] && [ "$(cat)" = "authorization: Bearer synthetic-health-token" ] || return 22
  [ "$4" = "http://127.0.0.1:5123/v1/health" ] || return 22
  echo '{"ok":true,"gitSha":"new","dbVersion":23}'
}
find() { :; }
xargs() { :; }
sleep() { :; }
sudo() { :; }
${health}
` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /healthy at new/);
    assert.doesNotMatch(r.stdout + r.stderr, /synthetic-health-token/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rollback reports success only after switching, starting and verifying the previous release', () => {
  const r = runRollback('healthy');
  assert.equal(r.status, 1, 'the failed deployment still exits unsuccessfully');
  assert.deepEqual(r.trace, ['service:stop', 'schema:1', 'switch', 'move', 'service:start', 'health']);
  assert.match(r.stderr, /rolled back to old/);
});

test('rollback stop, switch, start and health failures never report success', () => {
  for (const scenario of ['stop-fails', 'switch-fails', 'move-fails', 'start-fails', 'unhealthy']) {
    const r = runRollback(scenario);
    assert.equal(r.status, 1, scenario);
    assert.match(r.stderr, /rollback failed/, scenario);
    assert.doesNotMatch(r.stderr, /rolled back/, scenario);
    if (scenario === 'stop-fails') assert.deepEqual(r.trace, ['service:stop']);
    if (scenario === 'switch-fails') assert.deepEqual(r.trace.slice(0, 3), ['service:stop', 'schema:1', 'switch']);
  }
});

test('every failed recovery after stopping reports the stopped service and exact restart commands for both releases', () => {
  for (const scenario of ['migration', 'unknown-before', 'unknown-after', 'switch-fails', 'move-fails', 'env-fails', 'start-fails', 'unhealthy']) {
    const r = runRollback(scenario);
    assert.equal(r.status, 1, scenario);
    assert.match(r.stderr, /hermes\.service is stopped/, scenario);
    for (const release of ['old', 'new']) {
      assert.ok(r.stderr.includes(`ln -sfn '${r.root}/releases/${release}' '${r.root}/current.new' && mv -T '${r.root}/current.new' '${r.root}/current' && printf 'HERMES_GIT_SHA=%s\\n' '${release}' > '${r.root}/release.env' && sudo -n /usr/bin/systemctl start hermes.service`), scenario);
    }
    if (scenario.startsWith('unknown')) {
      assert.match(r.stderr, /could not read the schema version/, scenario);
      assert.doesNotMatch(r.stderr, /schema changed unknown|schema changed \d+ -> unknown/, scenario);
    }
    assert.equal(r.trace.at(-1), 'service:stop', scenario);
  }
});

test('a failed recovery stop reports uncertainty instead of claiming the service is stopped', () => {
  const r = runRollback('recovery-stop-fails');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not confirm hermes\.service is stopped/);
  assert.doesNotMatch(r.stderr, /^deploy: hermes\.service is stopped$/m);
  assert.match(r.stderr, /restart previous release/);
  assert.match(r.stderr, /restart new release/);
});

test('deploy runs remote steps as the service user and only warns about unit files that differ from the installed ones', () => {
  assert.match(deploy, /SSH=\(ssh .* sudo -n -u "\$DEPLOY_USER" -H bash -s\)/);
  assert.doesNotMatch(deploy, /systemctl --user|daemon-reload\n|\.npm-global/);
  for (const cmd of deploy.match(/sudo -n \/usr\/bin\/systemctl \w+ [\w.]+/g) ?? []) {
    assert.match(cmd, /^sudo -n \/usr\/bin\/systemctl (restart|stop|start) hermes\.service$/);
  }
  const dir = mkdtempSync(join(tmpdir(), 'hermes-units-'));
  try {
    const check = deploy.slice(deploy.indexOf('stale=""'), deploy.indexOf('\nif [ -f "$root/data/hermes.db" ]'));
    const r = spawnSync('bash', ['-s', '--', dir], { encoding: 'utf8', input: `
set -euo pipefail
rel="$1/rel"
mkdir -p "$rel/ops"
echo same > "$rel/ops/hermes.service"
echo new > "$rel/ops/hermes-backup.timer"
cmp() { [ "$(cat "$2")" = same ]; }
${check}
` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /differ from \/etc\/systemd\/system: hermes-backup\.timer\n/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed restart goes into the rollback instead of exiting with the new release switched in', () => {
  const r = runRollback('restart-fails');
  assert.equal(r.status, 1);
  assert.deepEqual(r.trace, ['service:restart', 'service:stop', 'schema:1', 'switch', 'move', 'service:start', 'health']);
  assert.match(r.stderr, /restarting hermes\.service failed[\s\S]*rolled back to old/);
});

test('deploy checks the installed unit and the restart rule before the backup and the switch', () => {
  const at = (s: string) => deploy.indexOf(s);
  assert.ok(at('test -f /etc/systemd/system/hermes.service') > 0 && at('sudo -n -l /usr/bin/systemctl restart hermes.service') > 0);
  assert.ok(at('sudo -n -l /usr/bin/systemctl restart hermes.service') < at('backup-cli.ts backup'));
  assert.ok(at('sudo -n -l /usr/bin/systemctl restart hermes.service') < at('mv -T "$root/current.new" "$root/current"'));
});

test('pipeline check runs before the release upload', () => {
  const check = deploy.indexOf('pipeline-check.ts deploy');
  assert.ok(check > 0 && check < deploy.indexOf('git archive'));
});

test('the pipeline gate requires the pipeline: ok line, not just exit 0', () => {
  assert.match(deploy, /pipeline-check\.ts deploy[^\n]*\n[^\n]*\n[^\n]*grep -qx 'pipeline: ok'/);
});

// Run deploy.sh itself up to the upload, with stub ssh and node on PATH in a throwaway repo.
function runGate(live: string, node: { out: string; rc?: number }, env: Record<string, string> = {}, onMain: 'first-parent' | 'no' | 'second-parent' = 'first-parent', history = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-gate-'));
  try {
    const bin = join(dir, 'bin');
    const repo = join(dir, 'repo');
    mkdirSync(bin);
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    writeFileSync(join(repo, 'scripts', 'deploy.sh'), deploy);
    const cfg = ['-c', 'commit.gpgsign=false', '-c', 'user.name=Synthetic Quill', '-c', 'user.email=synthetic@example.com', '-C', repo];
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', [...cfg, 'add', '-A']);
    execFileSync('git', [...cfg, 'commit', '-q', '-m', 'x']);
    const g = (a: string[]) => execFileSync('git', [...cfg, ...a], { encoding: 'utf8' }).trim();
    // a long first-parent line (fast-import, one process); HEAD stays its tip
    if (history) {
      const stream = Array.from({ length: history }, (_, i) => `commit refs/heads/main\ncommitter Synthetic Quill <synthetic@example.com> ${i} +0000\ndata 1\nx\n${i ? '' : `from ${g(['rev-parse', 'HEAD'])}\n`}\n`).join('');
      execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: stream });
      g(['reset', '-q', '--hard', 'main']);
    }
    if (onMain === 'first-parent') g(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    if (onMain === 'second-parent') {
      // HEAD is a merged branch's own commit: main's merge has it as its second parent
      const base = g(['rev-parse', 'HEAD']);
      g(['commit', '-q', '--allow-empty', '-m', 'inner']);
      g(['update-ref', 'refs/remotes/origin/main', g(['commit-tree', 'HEAD^{tree}', '-p', base, '-p', 'HEAD', '-m', 'merge'])]);
    }
    const sha = g(['rev-parse', 'HEAD']);
    // git fetch is stubbed (no network); everything else is the real git
    const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/bash\nif [ "$1" = fetch ]; then echo "$*" >> "${join(dir, 'fetch.log')}"; exit 0; fi\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    // the first ssh call reads the live link; any later one is the upload, past the gate
    writeFileSync(join(bin, 'ssh'), `#!/bin/bash\nin=$(cat)\nif [[ "$in" == *readlink* ]]; then printf '%s\\n' "$LIVE"; else echo upload-reached >&2; exit 3; fi\n`);
    writeFileSync(join(bin, 'node'), `#!/bin/sh\necho "$*" > "${join(dir, 'node.args')}"\nprintf '%s\\n' "$NODE_OUT"\nexit "\${NODE_RC:-0}"\n`);
    chmodSync(join(bin, 'ssh'), 0o755);
    chmodSync(join(bin, 'node'), 0o755);
    const r = spawnSync('bash', [join(repo, 'scripts', 'deploy.sh')], {
      cwd: repo, encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin:/opt/homebrew/bin`, HOME: dir, HERMES_DEPLOY_HOST: 'synthetic-host', LIVE: live, NODE_OUT: node.out, NODE_RC: String(node.rc ?? 0), ...env },
    });
    let nodeArgs = '';
    try { nodeArgs = readFileSync(join(dir, 'node.args'), 'utf8').trim(); } catch { /* node never ran */ }
    let fetched = '';
    try { fetched = readFileSync(join(dir, 'fetch.log'), 'utf8').trim(); } catch { /* no fetch */ }
    return { status: r.status, stderr: r.stderr, nodeArgs, fetched, sha };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const LIVE_SHA = 'a'.repeat(40);

test('deploy gate: an ok pipeline check lets the deploy go on to the upload', () => {
  const r = runGate(`/home/synthetic/hermes/releases/${LIVE_SHA}`, { out: 'pipeline: ok' });
  assert.equal(r.nodeArgs, `scripts/pipeline-check.ts deploy ${LIVE_SHA} ${r.sha}`);
  assert.match(r.stderr, /upload-reached/);
});

test('deploy gate: a failing or silent pipeline check stops the deploy', () => {
  for (const node of [{ out: 'pipeline: PR #130 has no ledger', rc: 1 }, { out: '' }]) {
    const r = runGate(`/home/synthetic/hermes/releases/${LIVE_SHA}`, node);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stderr, /upload-reached/);
  }
});

test('deploy gate: no live release is refused unless HERMES_DEPLOY_FIRST=1; a non-sha live release is refused', () => {
  const none = runGate('', { out: 'pipeline: ok' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /HERMES_DEPLOY_FIRST=1/);
  assert.doesNotMatch(none.stderr, /upload-reached/);
  assert.match(runGate('', { out: '' }, { HERMES_DEPLOY_FIRST: '1' }).stderr, /upload-reached/);
  const odd = runGate('/home/synthetic/hermes/releases/garbage', { out: 'pipeline: ok' });
  assert.equal(odd.status, 1);
  assert.equal(odd.nodeArgs, '');
  assert.match(odd.stderr, /not a commit sha/);
});

test('deploy gate: HEAD must be on origin/main\'s first-parent line after a fetch', () => {
  const ok = runGate(`/home/synthetic/hermes/releases/${LIVE_SHA}`, { out: 'pipeline: ok' });
  assert.equal(ok.fetched, 'fetch -q origin main');
  for (const where of ['no', 'second-parent'] as const) {
    const off = runGate(`/home/synthetic/hermes/releases/${LIVE_SHA}`, { out: 'pipeline: ok' }, {}, where);
    assert.equal(off.status, 1, where);
    assert.match(off.stderr, /is not on origin\/main's first-parent line/);
    assert.equal(off.nodeArgs, '');
  }
});

test('deploy gate: a long first-parent line does not break the pipe (grep reads to the end)', () => {
  const r = runGate(`/home/synthetic/hermes/releases/${LIVE_SHA}`, { out: 'pipeline: ok' }, {}, 'first-parent', 3000);
  assert.match(r.stderr, /upload-reached/, r.stderr);
  assert.equal(r.nodeArgs, `scripts/pipeline-check.ts deploy ${LIVE_SHA} ${r.sha}`);
});

test('the remote step refuses when another deploy holds the lock or current moved since the gate', () => {
  const remote = deploy.slice(deploy.indexOf("<<'REMOTE'\n") + 10, deploy.lastIndexOf('\nREMOTE'));
  const dir = mkdtempSync(join(tmpdir(), 'hermes-race-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(join(dir, 'hermes', 'releases'), { recursive: true });
    mkdirSync(bin);
    // macOS has no flock; stand in for the host's util-linux one, free or held
    writeFileSync(join(bin, 'flock'), '#!/bin/sh\nexit "$FLOCK_RC"\n');
    chmodSync(join(bin, 'flock'), 0o755);
    const link = join(dir, 'hermes', 'current');
    const live = join(dir, 'hermes', 'releases', 'a'.repeat(40));
    const run = (current: string, held = false) => {
      rmSync(link, { force: true });
      execFileSync('ln', ['-s', current, link]);
      return spawnSync('bash', ['-s', 'b'.repeat(40), '1.1', live], { encoding: 'utf8', input: remote, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, FLOCK_RC: held ? '1' : '0' } });
    };
    const moved = run(join(dir, 'hermes', 'releases', 'c'.repeat(40)));
    assert.notEqual(moved.status, 0);
    assert.match(moved.stderr, /current changed since the pipeline check/);
    const busy = run(live, true);
    assert.notEqual(busy.status, 0);
    assert.match(busy.stderr, /another deploy is running/);
    assert.equal(readlinkSync(link), live);
    const same = run(live);
    assert.match(same.stderr, /missing .*hermes\.env/);
    // the upload takes the same lock, so a second deploy of the same sha cannot wipe the first one's unpacked tree
    const upload = spawnSync('bash', ['-c', `SHA=${'b'.repeat(40)}; tok=1.1; ${deploy.match(/^ {2}(echo "set -e;.*)$/m)![1]}`], { encoding: 'utf8' }).stdout;
    const tmp = join(dir, 'hermes', 'releases', `${'b'.repeat(40)}.tmp.1.1`);
    mkdirSync(tmp);
    writeFileSync(join(tmp, 'marker'), '');
    const up = spawnSync('bash', ['-s'], { encoding: 'utf8', input: upload, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, FLOCK_RC: '1' } });
    assert.notEqual(up.status, 0);
    assert.ok(existsSync(join(tmp, 'marker')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a second upload of the same sha, cut off midway, leaves the first upload\'s tree for its remote step', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-upload-'));
  try {
    const sha = 'b'.repeat(40);
    const bin = join(dir, 'bin');
    const src = join(dir, 'src');
    mkdirSync(join(dir, 'hermes', 'releases'), { recursive: true });
    mkdirSync(bin);
    mkdirSync(src);
    writeFileSync(join(bin, 'flock'), '#!/bin/sh\nexit 0\n');
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n');
    chmodSync(join(bin, 'flock'), 0o755);
    chmodSync(join(bin, 'npm'), 0o755);
    writeFileSync(join(src, 'marker'), 'first');
    writeFileSync(join(src, 'big'), 'x'.repeat(100_000));
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir };
    const upload = (tok: string, tar: Buffer) => {
      const head = spawnSync('bash', ['-c', `SHA=${sha}; tok=${tok}; ${deploy.match(/^ {2}(echo "set -e;.*)$/m)![1]}`], { encoding: 'utf8' }).stdout;
      return spawnSync('bash', ['-s'], { input: Buffer.concat([Buffer.from(head), tar]), env });
    };
    assert.equal(upload('1.1', execFileSync('tar', ['-c', '-C', src, 'marker'])).status, 0);
    const cut = execFileSync('tar', ['-c', '-C', src, 'big']);
    assert.notEqual(upload('1.2', cut.subarray(0, cut.length / 2)).status, 0);
    // the first deploy's remote step, from its unpack to its rename, with npm stubbed
    const remote = deploy.slice(deploy.indexOf("<<'REMOTE'\n") + 10, deploy.lastIndexOf('\nREMOTE'));
    const step = remote.slice(remote.indexOf('cd "$rel.tmp'), remote.indexOf('\n', remote.indexOf('mv "$rel.tmp'))).replace('/usr/bin/npm', 'npm');
    const r = spawnSync('bash', ['-c', `set -e; root="$HOME/hermes"; rel="$root/releases/$1"; ${step}`, 'x', sha, '1.1', ''], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dir, 'hermes', 'releases', sha, 'marker'), 'utf8'), 'first');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('first deploy: ssh joins the args, so an empty live release must not shift the token into its place', () => {
  const remote = deploy.slice(deploy.indexOf("<<'REMOTE'\n") + 10, deploy.lastIndexOf('\nREMOTE'));
  const dir = mkdtempSync(join(tmpdir(), 'hermes-first-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(join(dir, 'hermes', 'releases'), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(bin, 'flock'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'flock'), 0o755);
    // the remote shell re-splits what ssh joined with spaces, as for "${SSH[@]}" "$SHA" "$tok" "$live" with live empty
    const args = deploy.match(/^"\$\{SSH\[@\]\}" (.*) <<'REMOTE'$/m)![1]!;
    const joined = spawnSync('bash', ['-c', `SHA=${'b'.repeat(40)}; tok=1.1; live=; echo ${args}`], { encoding: 'utf8' }).stdout.trim();
    const r = spawnSync('bash', ['-c', `bash -s ${joined}`], { encoding: 'utf8', input: remote, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir } });
    assert.doesNotMatch(r.stderr, /current changed/);
    assert.match(r.stderr, /missing .*hermes\.env/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('leftover staging dirs are removed under the lock and never count toward the keep-5 cleanup', () => {
  const remote = deploy.slice(deploy.indexOf("<<'REMOTE'\n") + 10, deploy.lastIndexOf('\nREMOTE'));
  const dir = mkdtempSync(join(tmpdir(), 'hermes-keep-'));
  try {
    const rels = join(dir, 'hermes', 'releases');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n');
    // macOS find has no -printf: pass every other arg to it and print '%T@ %p' with BSD stat (on Linux the real GNU find runs)
    if (process.platform === 'darwin') writeFileSync(join(bin, 'find'), '#!/bin/bash\na=(); while [ $# -gt 0 ]; do if [ "$1" = -printf ]; then shift 2; else a+=("$1"); shift; fi; done\nexec /usr/bin/find "${a[@]}" -exec stat -f "%m %N" {} +\n', { mode: 0o755 });
    chmodSync(join(bin, 'npm'), 0o755);
    const sha = 'f'.repeat(40);
    // r1..r5 older releases (r5 is the rollback target), then five failed uploads' leftovers, then this deploy's staging dir
    const names = ['r1', 'r2', 'r3', 'r4', 'r5', ...[1, 2, 3, 4, 5].map((n) => `${'e'.repeat(40)}.tmp.${n}`), `${sha}.tmp.9`];
    names.forEach((n, i) => { mkdirSync(join(rels, n), { recursive: true }); utimesSync(join(rels, n), 1000 + i, 1000 + i); });
    const step = remote.slice(remote.indexOf('cd "$rel.tmp'), remote.indexOf('\nmkdir -p "$root/data"')).replace('/usr/bin/npm', 'npm');
    const clean = remote.match(/^\s*(find "\$root\/releases".*)$/m)![1]!;
    const r = spawnSync('bash', ['-c', `set -e; root="$HOME/hermes"; rel="$root/releases/$1"; ${step}\n${clean}`, 'x', sha, '9', ''], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(rels).sort(), ['r2', 'r3', 'r4', 'r5', sha].sort());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
