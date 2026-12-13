import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventTexts, scanEvent } from '../ci-personal-data.ts';

const pr = (over: object = {}) => ({ pull_request: { title: 'T', body: 'B', head: { ref: 'feat/x', sha: 'h' }, base: { sha: 'b' }, ...over } });
const terms = ['Zorblax Bank'];

test('pull_request event yields title, body, branch and range', () => {
  const r = eventTexts(pr());
  assert.deepEqual(r.texts.map((t) => t.path), ['PR title', 'PR body', 'branch name']);
  assert.deepEqual(r.range, ['b', 'h']);
});

test('branch name is scanned in its spaced form', () => {
  const r = eventTexts(pr({ head: { ref: 'feat/zorblax-bank', sha: 'h' } }));
  assert.equal(scanEvent(pr({ head: { ref: 'feat/zorblax-bank', sha: 'h' } }), () => '', terms).length, 1);
  assert.match(r.texts[2]!.content, /zorblax bank/);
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
