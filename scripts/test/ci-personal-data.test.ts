import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventTexts, scanEvent } from '../ci-personal-data.ts';
import { scanCommit } from '../pre-push.ts';

const pr = (over: object = {}) => ({ pull_request: { title: 'T', body: 'B', head: { ref: 'feat/x', sha: 'h' }, base: { sha: 'b' }, ...over } });
const terms = ['Zorblax Bank'];

test('pull_request event yields title, body, branch and range', () => {
  const r = eventTexts(pr());
  assert.deepEqual(r.texts.map((t) => t.path), ['PR title', 'PR body', 'branch name']);
  assert.deepEqual(r.range, ['b', 'h']);
});

test('branch name is scanned with its separators read as spaces', () => {
  assert.equal(scanEvent(pr({ head: { ref: 'feat/zorblax-bank', sha: 'h' } }), () => '', terms).length, 1);
});

test('issue_comment yields comment body', () => {
  assert.deepEqual(eventTexts({ comment: { body: 'hi' }, issue: { title: 'x' } }), { texts: [{ path: 'comment', content: 'hi' }], range: null });
});

test('issue, review and review comment events yield their text, no range', () => {
  assert.deepEqual(eventTexts({ issue: { title: 'a', body: 'b' } }).texts.map((t) => t.path), ['issue title', 'issue body']);
  assert.deepEqual(eventTexts({ review: { body: 'r' }, pull_request: {} }), { texts: [{ path: 'review', content: 'r' }], range: null });
  assert.equal(eventTexts({ comment: { body: 'c' }, pull_request: {} }).range, null);
});

test('null body is skipped', () => {
  assert.deepEqual(eventTexts(pr({ body: null })).texts.map((t) => t.path), ['PR title', 'branch name']);
});

test('malformed events fail closed with a clear message', () => {
  for (const ev of [null, 'x', {}, { pull_request: { title: 'T' } }, pr({ base: undefined }), pr({ head: { ref: 'r' } })]) {
    assert.throws(() => eventTexts(ev), /^Error: personal-data check: malformed event/);
  }
});

test('an empty denylist fails closed', () => {
  assert.throws(() => scanEvent(pr(), () => '', []), /denylist is empty/);
});

function repo(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-pd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = ['-c', 'commit.gpgsign=false', '-c', 'user.name=Synthetic Quill', '-c', 'user.email=synthetic@example.com', '-c', 'init.defaultBranch=main'];
  const git = (a: string[]) => execFileSync('git', [...cfg, ...a], { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  const commit = (text: string) => {
    writeFileSync(join(dir, 'f.txt'), text);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'synthetic change']);
    return git(['rev-parse', 'HEAD']).trim();
  };
  return { git, commit };
}

test('a term in a commit between base and head is reported; a clean range is not', (t) => {
  const { git, commit } = repo(t);
  const base = commit('one\n');
  const clean = commit('two\n');
  const dirty = commit('paid Zorblax Bank today\n');
  const ev = (head: string) => pr({ head: { ref: 'feat/x', sha: head }, base: { sha: base } });
  assert.deepEqual(scanEvent(ev(clean), git, terms), []);
  const out = scanEvent(ev(dirty), git, terms);
  assert.equal(out.length, 1);
  assert.ok(out[0]!.startsWith(dirty.slice(0, 12)));
  assert.ok(!out[0]!.includes('Zorblax'));
});

test('CI prints file#n, never the file name', (t) => {
  const { git, commit } = repo(t);
  const base = commit('one\n');
  const dirty = commit('paid Zorblax Bank today\n');
  assert.deepEqual(scanEvent(pr({ head: { ref: 'feat/x', sha: dirty }, base: { sha: base } }), git, terms), [`${dirty.slice(0, 12)} file#1:1: personal data (term #0)`]);
});

const push = (over: object = {}) => ({ ref: 'refs/heads/feat/x', before: 'b', after: 'h', repository: { default_branch: 'main' }, ...over });

test('push events: ref name and the pushed range; a new ref is ranged from the default branch; a delete has no range', () => {
  assert.deepEqual(eventTexts(push()), { texts: [{ path: 'ref name', content: 'feat/x' }], range: ['b', 'h'] });
  assert.deepEqual(eventTexts(push({ before: '0'.repeat(40) })).range, ['refs/remotes/origin/main', 'h']);
  assert.equal(eventTexts(push({ deleted: true })).range, null);
  assert.equal(scanEvent(push({ ref: 'refs/tags/zorblax-bank', deleted: true }), () => '', terms).length, 1);
  assert.throws(() => eventTexts({ ref: 'refs/heads/x' }), /malformed event/);
});

test('release events: name, notes and tag name', () => {
  const r = eventTexts({ release: { name: 'N', body: 'about Zorblax Bank', tag_name: 'v1.0.0' } });
  assert.deepEqual(r.texts.map((x) => x.path), ['release name', 'release notes', 'tag name']);
  assert.equal(r.range, null);
  assert.deepEqual(scanEvent({ release: { name: 'N', body: 'about Zorblax Bank', tag_name: 'v1.0.0' } }, () => '', terms), ['release notes:1: personal data (term #0)']);
});

test('a force-push is ranged from the default branch (the old tip may be missing)', () => {
  assert.deepEqual(eventTexts(push({ forced: true })).range, ['refs/remotes/origin/main', 'h']);
});

test('a pushed annotated tag has its tagger and message scanned', (t) => {
  const { git, commit } = repo(t);
  const base = commit('one\n');
  git(['-c', 'tag.gpgsign=false', '-c', 'user.name=Synthetic Quill', '-c', 'user.email=synthetic@example.com', 'tag', '-a', 'rel', '-m', 'notes about Zorblax\nBank']);
  const tag = git(['rev-parse', 'rel']).trim();
  assert.deepEqual(scanEvent(push({ ref: 'refs/tags/rel', before: base, after: tag }), git, terms), ['tag message:2: personal data (term #0)']);
});

test('a force-push to the default branch fails closed (it would scan nothing)', () => {
  assert.throws(() => eventTexts(push({ ref: 'refs/heads/main', forced: true })), /force-push to the default branch/);
});

test('CI finds a one-word CamelCase term in glued code', (t) => {
  const { git, commit } = repo(t);
  const base = commit('one\n');
  const dirty = commit('const zorblaxbankRate = 1\n');
  assert.equal(scanEvent(pr({ head: { ref: 'feat/x', sha: dirty }, base: { sha: base } }), git, ['ZorblaxBank']).length, 1);
});

test('U19: a binary is scanned as printable runs at pre-push but skipped in CI', (t) => {
  const { git, commit } = repo(t);
  const base = commit('clean\n');
  const dir = git(['rev-parse', '--show-toplevel']).trim();
  writeFileSync(join(dir, 'b.bin'), Buffer.from('\x89PNG\0\0xx\0Zorblax Bank\0yy'));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'synthetic binary']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanCommit(head, git, terms), [`${head.slice(0, 12)} b.bin:1: personal data (term #0)`]);
  assert.deepEqual(scanEvent(pr({ head: { ref: 'feat/x', sha: head }, base: { sha: base } }), git, terms), []);
});

test('V01: CI applies the path rules to binaries', (t) => {
  const { git, commit } = repo(t);
  const base = commit('clean\n');
  const dir = git(['rev-parse', '--show-toplevel']).trim();
  mkdirSync(join(dir, 'docs'));
  for (const f of ['hermes.db', 'stmt.pdf', 'docs/p.png']) writeFileSync(join(dir, f), Buffer.from('\x89PNG\0\0xx\0yy'));
  git(['add', '-A', '-f']);
  git(['commit', '-q', '-m', 'synthetic binary']);
  const head = git(['rev-parse', 'HEAD']).trim();
  const out = scanEvent(pr({ head: { ref: 'feat/x', sha: head }, base: { sha: base } }), git, terms);
  assert.equal(out.length, 3);
  assert.ok(out.every((l) => /^\w{12} file#\d: /.test(l)), out.join('\n'));
});
