import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventTexts } from '../ci-personal-data.ts';

test('pull_request event yields title, body, branch and range', () => {
  const r = eventTexts({ pull_request: { title: 'T', body: 'B', head: { ref: 'feat/x', sha: 'h' }, base: { sha: 'b' } } });
  assert.deepEqual(r.texts, [{ path: 'PR title', content: 'T' }, { path: 'PR body', content: 'B' }, { path: 'branch name', content: 'feat/x' }]);
  assert.deepEqual(r.range, ['b', 'h']);
});

test('issue_comment yields comment body', () => {
  assert.deepEqual(eventTexts({ comment: { body: 'hi' } }), { texts: [{ path: 'comment', content: 'hi' }], range: null });
});

test('null body is skipped', () => {
  const r = eventTexts({ pull_request: { title: 'T', body: null, head: { ref: 'r', sha: 'h' }, base: { sha: 'b' } } });
  assert.deepEqual(r.texts.map((t) => t.path), ['PR title', 'branch name']);
});
