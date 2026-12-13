import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outgoingCommits, parsePushLines, scanPush, type PushRef } from '../pre-push.ts';

const terms = ['Zorblax Bank', 'Quentin Example'];
const ZERO = '0'.repeat(40);
const noRelease = () => [];
const AT = '@';
const S = (sha: string) => sha.slice(0, 12);

function repo(t: { after: (f: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'pre-push-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'user.name=Synthetic Quill', '-c', 'user.email=synthetic@example.com', '-c', 'init.defaultBranch=main'];
  execFileSync('git', [...cfg, 'init', '-q', '--bare', join(root, 'remote.git')]);
  execFileSync('git', [...cfg, 'clone', '-q', join(root, 'remote.git'), join(root, 'clone')], { stdio: 'ignore' });
  const dir = join(root, 'clone');
  const git = (a: string[]) => execFileSync('git', [...cfg, ...a], { cwd: dir, encoding: 'utf8' });
  const commit = (file: string, text: string, msg = 'synthetic change') => {
    writeFileSync(join(dir, file), text);
    git(['add', '-A']);
    git(['commit', '-q', '-m', msg]);
    return git(['rev-parse', 'HEAD']).trim();
  };
  return { git, commit, root, dir, cfg };
}

const branchRef = (name: string, localSha: string, remoteSha = ZERO): PushRef =>
  ({ localRef: `refs/heads/${name}`, localSha, remoteRef: `refs/heads/${name}`, remoteSha });

test('parsePushLines reads the four fields per line', () => {
  assert.deepEqual(parsePushLines(`refs/heads/a ${'1'.repeat(40)} refs/heads/a ${ZERO}\n\n`), [branchRef('a', '1'.repeat(40))]);
});

test('new branch scans only unpushed commits', (t) => {
  const { git, commit } = repo(t);
  commit('pub.txt', 'public Zorblax Bank line\n');
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', '-b', 'feat']);
  commit('a.txt', 'clean\n');
  const head = commit('b.txt', 'one\ntwo Quentin Example\n', 'msg about Zorblax Bank');
  const ref = branchRef('feat', head);
  assert.equal(outgoingCommits(ref, 'origin', git).length, 2);
  const out = scanPush('origin', [ref], git, terms, new Set(), noRelease);
  assert.deepEqual(out, [`${head.slice(0, 12)} b.txt:2: personal data (term #1)`, `${head.slice(0, 12)} commit message:1: personal data (term #0)`]);
});

test('merge of main into branch does not re-flag main\'s lines', (t) => {
  const { git, commit } = repo(t);
  commit('f.txt', 'a\nb\n');
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', '-b', 'feat']);
  commit('g.txt', 'branch\n');
  const pushed = git(['rev-parse', 'HEAD']).trim();
  git(['push', '-q', 'origin', 'feat']);
  git(['checkout', '-q', 'main']);
  commit('f.txt', 'Zorblax Bank on main\na\nb\n');
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', 'feat']);
  git(['merge', '-q', '--no-edit', 'main']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head, pushed)], git, terms, new Set(), noRelease), []);
  assert.deepEqual(scanPush('origin', [branchRef('feat2', head)], git, terms, new Set(), noRelease), []);
});

test('branch name with a term is refused', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  const out = scanPush('origin', [branchRef('fix/zorblax-bank-sync', head), branchRef('quentin example', head)], git, terms, new Set(), noRelease);
  assert.deepEqual(out, ['ref name:1: personal data (term #0)', 'ref name:1: personal data (term #1)']);
});

test('tag message with a term is refused', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'v1.0.0', '-m', 'release for Zorblax Bank']);
  const sha = git(['rev-parse', 'v1.0.0']).trim();
  const ref: PushRef = { localRef: 'refs/tags/v1.0.0', localSha: sha, remoteRef: 'refs/tags/v1.0.0', remoteSha: ZERO };
  assert.ok(scanPush('origin', [ref], git, terms, new Set(), noRelease).includes('tag message:1: personal data (term #0)'));
});

test('tag v9.9.9 runs the release check', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  git(['tag', 'v9.9.9']);
  const seen: string[] = [];
  const ref: PushRef = { localRef: 'refs/tags/v9.9.9', localSha: head, remoteRef: 'refs/tags/v9.9.9', remoteSha: ZERO };
  const out = scanPush('origin', [ref], git, terms, new Set(), (v) => { seen.push(v); return ['pipeline: release 9.9.9 incomplete']; });
  assert.deepEqual(seen, ['9.9.9']);
  assert.deepEqual(out, ['pipeline: release 9.9.9 incomplete']);
});

test('delete push scans nothing', (t) => {
  const { git } = repo(t);
  const ref: PushRef = { localRef: '(delete)', localSha: ZERO, remoteRef: 'refs/heads/quentin-example', remoteSha: '1'.repeat(40) };
  assert.deepEqual(outgoingCommits(ref, 'origin', git), []);
  assert.deepEqual(scanPush('origin', [ref], git, terms, new Set(), () => ['x']), []);
});

test('file names are scanned with separators read as spaces', (t) => {
  const { git, commit } = repo(t);
  const a = commit('Quentin_Example.ts', 'clean\n');
  const b = commit('zorblax-bank.md', 'clean\n');
  assert.deepEqual(scanPush('origin', [branchRef('feat', b)], git, terms, new Set(), noRelease), [
    `${S(b)} file name:1: personal data (term #0)`, `${S(a)} file name:1: personal data (term #1)`,
  ]);
});

test('root commit is scanned whole', (t) => {
  const { git, commit } = repo(t);
  const head = commit('r.txt', 'x\nQuentin Example\n');
  assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  assert.deepEqual(scanPush('origin', [branchRef('main', head)], git, terms, new Set(), noRelease), [`${S(head)} r.txt:2: personal data (term #1)`]);
});

test('octopus merge is refused', (t) => {
  const { git, commit } = repo(t);
  commit('base.txt', 'base\n');
  for (const b of ['o1', 'o2']) {
    git(['checkout', '-q', '-b', b, 'main']);
    commit(`${b}.txt`, `${b}\n`);
  }
  git(['checkout', '-q', 'main']);
  commit('main.txt', 'main\n');
  git(['merge', '-q', '--no-edit', 'o1', 'o2']);
  assert.equal(git(['rev-list', '--parents', '-n1', 'HEAD']).trim().split(' ').length, 4);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.throws(() => scanPush('origin', [branchRef('main', head)], git, terms, new Set(), noRelease),
    { message: `personal-data check: ${head} is an octopus merge, which cannot be scanned; merge one branch at a time` });
});

test('color.ui=always does not break the scan', (t) => {
  const { git, commit } = repo(t);
  git(['config', 'color.ui', 'always']);
  const head = commit('a.txt', 'Zorblax Bank\n');
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} a.txt:1: personal data (term #0)`]);
});

test('only the pushed-to remote counts as public', (t) => {
  const { git, commit, root } = repo(t);
  execFileSync('git', ['init', '-q', '--bare', join(root, 'other.git')]);
  git(['remote', 'add', 'other', join(root, 'other.git')]);
  const head = commit('a.txt', 'Zorblax Bank\n');
  git(['push', '-q', 'other', 'main']);
  assert.deepEqual(scanPush('other', [branchRef('feat', head)], git, terms, new Set(), noRelease), []);
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} a.txt:1: personal data (term #0)`]);
});

test('remote sha missing locally asks for a fetch', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  const gone = 'f'.repeat(40);
  assert.throws(() => outgoingCommits(branchRef('feat', head, gone), 'origin', git),
    { message: `personal-data check: ${gone} is not in local history; git fetch first` });
});

test('tag message: a fake signature marker hides nothing; a real trailing block is skipped', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  const tag = (name: string, msg: string): PushRef => {
    git(['tag', '-a', name, '-m', msg]);
    return { localRef: `refs/tags/${name}`, localSha: git(['rev-parse', name]).trim(), remoteRef: `refs/tags/${name}`, remoteSha: ZERO };
  };
  const fake = tag('t1', 'notes\n-----BEGIN SSH SIGNATURE-----\nZorblax Bank');
  assert.deepEqual(scanPush('origin', [fake], git, terms, new Set(), noRelease), ['tag message:3: personal data (term #0)']);
  const block = tag('t2', 'notes\n-----BEGIN SSH SIGNATURE-----\nU1NIU0lH+/Cafe\n-----END SSH SIGNATURE-----');
  assert.deepEqual(scanPush('origin', [block], git, [...terms, 'Cafe'], new Set(), noRelease), []);
  const only = tag('t3', '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH+/Cafe\n-----END SSH SIGNATURE-----');
  assert.deepEqual(scanPush('origin', [only], git, [...terms, 'Cafe'], new Set(), noRelease), []);
  const wrong = tag('t4', 'notes\n-----BEGIN SSH SIGNATURE-----\nab+/Cafe\n-----END SSH SIGNATURE-----');
  assert.deepEqual(scanPush('origin', [wrong], git, [...terms, 'Cafe'], new Set(), noRelease), ['tag message:3: personal data (term #2)']);
});

test('author, committer and tagger identities are scanned', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['commit', '-q', '--allow-empty', '-m', 'x', `--author=Quentin Example <qe${AT}corp.io>`]);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [
    `${S(head)} identity:1: personal data (term #1)`, `${S(head)} identity:2: email address`,
  ]);
  git(['-c', `user.email=tagger${AT}corp.io`, 'tag', '-a', 'v0.0.1', '-m', 'ok', 'HEAD~1']);
  const ref: PushRef = { localRef: 'refs/tags/v0.0.1', localSha: git(['rev-parse', 'v0.0.1']).trim(), remoteRef: 'refs/tags/v0.0.1', remoteSha: ZERO };
  assert.deepEqual(scanPush('origin', [ref], git, terms, new Set(), noRelease), ['tag header:2: email address']);
});

test('pre-push main exits 1 with a personal-data message when git fails', (t) => {
  const { dir, root } = repo(t);
  const deny = join(root, 'deny.txt');
  writeFileSync(deny, 'Zorblax Bank\n');
  const res = spawnSync(process.execPath, [join(import.meta.dirname, '../pre-push.ts'), 'origin', 'url'], {
    cwd: dir, encoding: 'utf8', input: `refs/heads/x ${'1'.repeat(40)} refs/heads/x ${ZERO}\n`,
    env: { ...process.env, HERMES_DENYLIST: deny, HERMES_ALLOWLIST: join(root, 'none.txt') },
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^personal-data check: push refused/);
});

test('the tag object\'s own name and nested tags are scanned', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'quentin-example', '-m', 'ok']);
  const renamed: PushRef = { localRef: 'refs/tags/quentin-example', localSha: git(['rev-parse', 'quentin-example']).trim(), remoteRef: 'refs/tags/v1.0.0', remoteSha: ZERO };
  assert.deepEqual(scanPush('origin', [renamed], git, terms, new Set(), noRelease), ['tag header:1: personal data (term #1)']);
  git(['tag', '-a', 'zorblaxBank', '-m', 'Quentin Example inside']);
  git(['tag', '-a', 'outer', '-m', 'ok', 'zorblaxBank']);
  const outer: PushRef = { localRef: 'refs/tags/outer', localSha: git(['rev-parse', 'outer']).trim(), remoteRef: 'refs/tags/outer', remoteSha: ZERO };
  assert.deepEqual(scanPush('origin', [outer], git, terms, new Set(), noRelease), [
    'tag header:1: personal data (term #0)', 'tag message:1: personal data (term #1)',
  ]);
});

test('camelCase names match multi-word terms', (t) => {
  const { commit, git } = repo(t);
  const head = commit('QuentinExample.ts', 'clean\n');
  assert.deepEqual(scanPush('origin', [branchRef('fixZorblaxBank', head)], git, terms, new Set(), noRelease), [
    `${S(head)} file name:1: personal data (term #1)`, 'ref name:1: personal data (term #0)',
  ]);
});

test('an annotated tag pushed outside refs/tags is still scanned, without the release check', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'v2.0.0', '-m', 'for Quentin Example']);
  const ref: PushRef = { localRef: 'refs/tags/v2.0.0', localSha: git(['rev-parse', 'v2.0.0']).trim(), remoteRef: 'refs/custom/v2.0.0', remoteSha: ZERO };
  assert.deepEqual(scanPush('origin', [ref], git, terms, new Set(), () => ['release ran']), ['tag message:1: personal data (term #1)']);
});

test('a capital run before a capitalized word is split', (t) => {
  const { git, commit } = repo(t);
  const head = commit('clean.txt', 'clean\n');
  assert.deepEqual(scanPush('origin', [branchRef('ZORBLAXBank', head)], git, terms, new Set(), noRelease), ['ref name:1: personal data (term #0)']);
});
