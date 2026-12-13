import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STAGES, type Evidence } from '../pipeline.ts';
import { ghEvidence, loadLedgers, prsBetween, runCli } from '../pipeline-check.ts';
import { appendOwnerOk, ownerOkLine } from '../owner-ok.ts';

const ev: Evidence = { seatHash: () => null, prMerged: () => true, prChecksGreen: () => true, prTouchesApp: () => false };
const at = '2026-12-12T18:00:00.000Z';
const tmp = () => mkdtempSync(join(tmpdir(), 'pipeline-'));

test('prsBetween parses merge subjects and skips others', () => {
  const git = () => 'Merge pull request #118 from x/y\nMerge branch main into z\nMerge pull request #120 from a/b\n';
  assert.deepEqual(prsBetween('abc', git), [118, 120]);
});

test('prsBetween throws on unknown sha', () => {
  assert.throws(() => prsBetween('abc', () => { throw new Error('bad'); }), /pipeline: abc is not in local history; git fetch first/);
});

test('deploy mode: PR without ledger refused, PR <=117 exempt', () => {
  const dir = tmp();
  try {
    const git = () => 'Merge pull request #117 from a/b\nMerge pull request #118 from a/b\n';
    assert.deepEqual(runCli(['deploy', 'abc'], { ev, git, dir }), ['pipeline: PR #118 has no ledger']);
    const gitOld = () => 'Merge pull request #117 from a/b\n';
    assert.deepEqual(runCli(['deploy', 'abc'], { ev, git: gitOld, dir }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('release mode needs exactly one release ledger', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'a.md'), 'kind: decision\nrelease: 9.9.9\n');
    assert.deepEqual(runCli(['release', '9.9.9'], { ev, dir }), ['pipeline: release 9.9.9 has no release ledger']);
    const rel = ['kind: release', 'release: 9.9.9', ...STAGES.release.map((s) => `- [ ] ${s}:`)].join('\n');
    writeFileSync(join(dir, 'r1.md'), rel);
    writeFileSync(join(dir, 'r2.md'), rel);
    assert.deepEqual(runCli(['release', '9.9.9'], { ev, dir }), ['pipeline: release 9.9.9 has 2 release ledgers']);
    assert.equal(loadLedgers(join(dir, 'none')).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ghEvidence reads merged, checks and touched files from gh', () => {
  const answers: Record<string, unknown> = {
    'view|mergedAt': { mergedAt: '2026-12-12T00:00:00Z' },
    'view|files': { files: [{ path: 'app-ios/x.swift' }] },
    'checks|bucket': [{ bucket: 'pass' }, { bucket: 'skipping' }],
  };
  const g = ghEvidence((a) => JSON.stringify(answers[`${a[1]}|${a[4]}`]));
  assert.ok(g.prMerged(5) && g.prChecksGreen(5) && g.prTouchesApp(5));
  const bad = ghEvidence((a) => JSON.stringify(a[1] === 'checks' ? [{ bucket: 'fail' }] : { mergedAt: null, files: [] }));
  assert.ok(!bad.prMerged(5) && !bad.prChecksGreen(5) && !bad.prTouchesApp(5));
  assert.ok(!ghEvidence(() => '[]').prChecksGreen(5));
});

test('ownerOkLine format', () => {
  assert.equal(ownerOkLine('merge', 'go', new Date(at)), `owner-ok merge ${at} "go"`);
});

test('owner-ok refuses unknown stage', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'l.md');
    writeFileSync(p, 'kind: decision\nrelease: 1.0.0\n');
    assert.throws(() => appendOwnerOk(p, 'merge', 'x'), /pipeline: merge is not a decision stage/);
    assert.throws(() => appendOwnerOk(p, 'waive-merge', 'x'), /not a decision stage/);
    assert.equal(appendOwnerOk(p, 'waive-decide', 'x', new Date(at)), `owner-ok waive-decide ${at} "x"`);
    assert.match(readFileSync(p, 'utf8'), /\nowner-ok waive-decide .* "x"\n$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
