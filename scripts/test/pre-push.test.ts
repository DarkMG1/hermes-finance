import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outgoingCommits, parsePushLines, scanPush, type PushRef } from '../pre-push.ts';

const terms = ['Zorblax Bank', 'Quentin Example'];
const ZERO = '0'.repeat(40);
const noRelease = () => [];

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
  return { git, commit };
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
  assert.equal(outgoingCommits(ref, git).length, 2);
  const out = scanPush([ref], git, terms, new Set(), noRelease);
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
  assert.deepEqual(scanPush([branchRef('feat', head, pushed)], git, terms, new Set(), noRelease), []);
  assert.deepEqual(scanPush([branchRef('feat2', head)], git, terms, new Set(), noRelease), []);
});

test('branch name with a term is refused', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  const out = scanPush([branchRef('fix/zorblax-bank-sync', head), branchRef('quentin example', head)], git, terms, new Set(), noRelease);
  assert.deepEqual(out, ['ref name:1: personal data (term #1)']);
});

test('tag message with a term is refused', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'v1.0.0', '-m', 'release for Zorblax Bank']);
  const sha = git(['rev-parse', 'v1.0.0']).trim();
  const ref: PushRef = { localRef: 'refs/tags/v1.0.0', localSha: sha, remoteRef: 'refs/tags/v1.0.0', remoteSha: ZERO };
  assert.ok(scanPush([ref], git, terms, new Set(), noRelease).includes('tag message:1: personal data (term #0)'));
});

test('tag v9.9.9 runs the release check', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  git(['tag', 'v9.9.9']);
  const seen: string[] = [];
  const ref: PushRef = { localRef: 'refs/tags/v9.9.9', localSha: head, remoteRef: 'refs/tags/v9.9.9', remoteSha: ZERO };
  const out = scanPush([ref], git, terms, new Set(), (v) => { seen.push(v); return ['pipeline: release 9.9.9 incomplete']; });
  assert.deepEqual(seen, ['9.9.9']);
  assert.deepEqual(out, ['pipeline: release 9.9.9 incomplete']);
});

test('delete push scans nothing', (t) => {
  const { git } = repo(t);
  const ref: PushRef = { localRef: '(delete)', localSha: ZERO, remoteRef: 'refs/heads/quentin-example', remoteSha: '1'.repeat(40) };
  assert.deepEqual(outgoingCommits(ref, git), []);
  assert.deepEqual(scanPush([ref], git, terms, new Set(), () => ['x']), []);
});
