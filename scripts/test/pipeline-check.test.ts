import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STAGES, type Evidence } from '../pipeline.ts';
import { ghEvidence, loadLedgers, prsBetween, releasePrs, runCli } from '../pipeline-check.ts';
import { appendOwnerOk, ownerOkLine } from '../owner-ok.ts';

const ev: Evidence = { seatHash: () => null, prMerged: () => true, prChecksGreen: () => true, prFiles: () => [], prHead: () => '', prMergeCommit: () => 'a' }; // the stub logs' merge commits are named a
const at = '2026-12-12T18:00:00.000Z';
const tmp = () => mkdtempSync(join(tmpdir(), 'pipeline-'));

test('prsBetween reads merge and squash subjects on the first-parent line', () => {
  let args: string[] = [];
  const git = (a: string[]) => { args = a; return 'a1\0p q\0Merge pull request #118 from x/y\nb2\0p\0Fix a thing (#120)\n'; };
  assert.deepEqual(prsBetween('abc', git), [{ pr: 118, sha: 'a1' }, { pr: 120, sha: 'b2' }]);
  assert.deepEqual(args, ['log', '--first-parent', '--format=%H%x00%p%x00%s', 'abc..HEAD']);
});

test('prsBetween refuses a first-parent commit that is not a PR merge', () => {
  assert.throws(() => prsBetween('abc', () => 'a1\0p q\0Merge pull request #118 from x/y\nc3\0p\0Unreviewed direct commit\n'), /pipeline: commit c3 is not a PR merge/);
});

test('prsBetween throws on unknown sha', () => {
  assert.throws(() => prsBetween('abc', () => { throw new Error('bad'); }), /pipeline: abc is not in local history; git fetch first/);
});

test('deploy mode: PR without ledger refused, PR <=117 exempt', () => {
  const dir = tmp();
  try {
    const git = () => 'a\0p q\0Merge pull request #117 from a/b\na\0p q\0Merge pull request #118 from a/b\n';
    assert.deepEqual(runCli(['deploy', 'abc'], { ev, git, dir }), ['pipeline: PR #118 has no ledger']);
    const gitOld = () => 'a\0p q\0Merge pull request #117 from a/b\n';
    assert.deepEqual(runCli(['deploy', 'abc'], { ev, git: gitOld, dir }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// for-each-ref lines for annotated tags, all published (ls-remote lists them)
const SHA7 = '7'.repeat(40);
const refs = (...t: string[]) => t.map((x) => (x.includes(' ') ? x : `tag ${SHA7} ${x}`)).join('\n');
const published = (...t: string[]) => t.map((x) => `${SHA7}\trefs/tags/${x}`).join('\n');
const tagGit = (tags: string[], log: string, pub = tags) => (a: string[]) => (a[0] === 'for-each-ref' ? refs(...tags) : a[0] === 'ls-remote' ? published(...pub) : log);
const noPrs = (a: string[]) => (a[0] === 'for-each-ref' ? refs('v9.9.8') : a[0] === 'ls-remote' ? published('v9.9.8') : 'a\0p q\0Merge pull request #100 from x/y\n');

test('release mode needs exactly one release ledger', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'a.md'), 'kind: decision\nrelease: 9.9.9\n');
    assert.deepEqual(runCli(['release', '9.9.9'], { ev, dir, git: noPrs }), ['pipeline: release 9.9.9 has no release ledger']);
    const rel = ['kind: release', 'release: 9.9.9', ...STAGES.release.map((s) => `- [ ] ${s}:`)].join('\n');
    writeFileSync(join(dir, 'r1.md'), rel);
    writeFileSync(join(dir, 'r2.md'), rel);
    assert.deepEqual(runCli(['release', '9.9.9'], { ev, dir, git: noPrs }), ['pipeline: release 9.9.9 has 2 release ledgers']);
    assert.equal(loadLedgers(join(dir, 'none')).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ghEvidence reads merged, checks and touched files from gh', () => {
  const g = ghEvidence((a) => {
    if (a[0] === 'api') return 'server/x.ts\napp-ios/x.swift\n';
    if (a[1] === 'checks') return JSON.stringify([{ name: 'personal-data', bucket: 'pass', event: 'pull_request_target' }, { name: 'x', bucket: 'skipping' }]);
    return JSON.stringify({ state: 'MERGED', headRefOid: 'abc', mergeCommit: { oid: 'm1' } });
  });
  assert.ok(g.prMerged(5) && g.prChecksGreen(140));
  assert.equal(g.prMergeCommit(5), 'm1');
  assert.deepEqual(g.prFiles(5), ['server/x.ts', 'app-ios/x.swift']);
  assert.equal(g.prHead(5), 'abc');
  const bad = ghEvidence((a) => {
    if (a[1] === 'checks') return JSON.stringify([{ name: 'personal-data', bucket: 'fail' }]);
    return JSON.stringify({ state: 'OPEN' });
  });
  assert.ok(!bad.prMerged(5) && !bad.prChecksGreen(5));
  assert.ok(!ghEvidence(() => '[]').prChecksGreen(5));
});

test('ci needs the personal-data check itself to pass, not skip or be missing', () => {
  const checks = (c: object[]) => ghEvidence(() => JSON.stringify(c)).prChecksGreen(140);
  assert.ok(!checks([{ name: 'check', bucket: 'pass' }]));
  assert.ok(!checks([{ name: 'check', bucket: 'pass' }, { name: 'personal-data', bucket: 'skipping' }]));
  assert.ok(checks([{ name: 'check', bucket: 'pass' }, { name: 'personal-data', bucket: 'pass', event: 'pull_request_target' }]));
  // a passing push run does not stand in for the PR's own run
  assert.ok(!checks([{ name: 'personal-data', bucket: 'pass', event: 'push' }, { name: 'personal-data', bucket: 'skipping', event: 'pull_request_target' }]));
  // nor does a same-named job a branch's own workflow adds on pull_request
  assert.ok(!checks([{ name: 'personal-data', bucket: 'pass', event: 'pull_request' }]));
  // PRs before the cutoff ran the old workflow on pull_request, and stay green for deploy and release
  const at = (pr: number, event: string) => ghEvidence(() => JSON.stringify([{ name: 'personal-data', bucket: 'pass', event }])).prChecksGreen(pr);
  assert.ok(at(119, 'pull_request') && !at(119, 'pull_request_target'));
  assert.ok(at(120, 'pull_request_target') && !at(120, 'pull_request'));
});

test('prFiles pages through every changed file, old names of renames included', () => {
  let args: string[] = [];
  ghEvidence((a) => { args = a; return ''; }).prFiles(7);
  assert.deepEqual(args, ['api', '--paginate', 'repos/{owner}/{repo}/pulls/7/files', '--jq', '.[] | .filename, (.previous_filename // empty)']);
});

test('seatHash: only one finished, non-empty seat output counts', () => {
  const dir = tmp();
  try {
    const ledger = join(dir, 'l.md');
    mkdirSync(join(dir, 'l'));
    const put = (f: string, t: string) => writeFileSync(join(dir, 'l', f), t);
    const h = (seat: string) => ghEvidence(() => '').seatHash(ledger, seat);
    put('opus.json', JSON.stringify({ is_error: false, result: 'findings' }));
    assert.match(h('opus') ?? '', /^[0-9a-f]{64}$/);
    put('fable.json', JSON.stringify({ is_error: true, result: 'x' }));
    put('hydrogen.json', JSON.stringify({ response: '' }));
    put('mythos.json', '');
    put('astra.jsonl', JSON.stringify({ type: 'thread.started' }));
    for (const s of ['fable', 'hydrogen', 'mythos', 'astra']) assert.equal(h(s), null, s);
    const msg = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'findings' } });
    const done = JSON.stringify({ type: 'turn.completed' });
    put('astra.jsonl', `${msg}\n${done}\n`);
    assert.match(h('astra') ?? '', /^[0-9a-f]{64}$/);
    // a failed turn after the completion, a truncated line, or no message: not a finished run
    for (const bad of [`${msg}\n${done}\n${JSON.stringify({ type: 'turn.failed' })}`, `${msg}\n${done}\n{"type":`, done]) {
      put('astra.jsonl', bad);
      assert.equal(h('astra'), null, bad);
    }
    put('astra.jsonl', `${msg}\n${done}`);
    put('astra.json', JSON.stringify({ result: 'x' }));
    assert.equal(h('astra'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('release mode also holds every PR since the previous tag to the deploy rule, up to the tagged commit', () => {
  const dir = tmp();
  try {
    const calls: string[][] = [];
    const g = tagGit(['v9.9.8'], 'a\0p q\0Merge pull request #130 from x/y\n');
    const git = (a: string[]) => { calls.push(a); return g(a); };
    const out = runCli(['release', '9.9.9', 'c0ffee'], { ev, git, dir });
    assert.ok(out.includes('pipeline: PR #130 has no ledger'), out.join('\n'));
    assert.deepEqual(calls[1], ['for-each-ref', '--merged', 'c0ffee', '--format=%(objecttype) %(objectname) %(refname:short)', 'refs/tags/v*']);
    assert.deepEqual(calls[2], ['log', '--first-parent', '--format=%H%x00%p%x00%s', 'v9.9.8..c0ffee']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('merge mode runs checkMerge for the PR', () => {
  const dir = tmp();
  try {
    assert.deepEqual(runCli(['merge', '131'], { ev, dir }), ['pipeline: PR #131 has no feature/bugfix ledger']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an evidence failure becomes a problem and the other PRs are still checked', () => {
  const dir = tmp();
  try {
    const rel = ['kind: release', 'release: 9.9.9', 'pr: 118', '- [x] bump: v', '- [x] merge: v', `owner-ok merge ${at} r.md "ok"`].join('\n');
    writeFileSync(join(dir, 'r.md'), rel);
    const git = () => 'a\0p q\0Merge pull request #118 from a/b\nb\0p q\0Merge pull request #119 from a/b\n';
    const boom: Evidence = { ...ev, prMerged: () => { throw new Error('gh exploded'); } };
    const out = runCli(['deploy', 'abc'], { ev: boom, git, dir });
    assert.ok(out.some((p) => p.includes('gh exploded')));
    assert.ok(out.includes('pipeline: PR #119 has no ledger'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ownerOkLine names the ledger file', () => {
  assert.equal(ownerOkLine('merge', '.superpowers/pipeline/l.md', 'go', new Date(at)), `owner-ok merge ${at} l.md "go"`);
});

test('owner-ok refuses unknown stage', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'l.md');
    writeFileSync(p, 'kind: decision\nrelease: 1.0.0\n');
    assert.throws(() => appendOwnerOk(p, 'merge', 'x'), /pipeline: merge is not a decision stage/);
    assert.throws(() => appendOwnerOk(p, 'waive-merge', 'x'), /not a decision stage/);
    assert.equal(appendOwnerOk(p, 'waive-decide', 'x', new Date(at)), `owner-ok waive-decide ${at} l.md "x"`);
    assert.match(readFileSync(p, 'utf8'), /\nowner-ok waive-decide .* l\.md "x"\n$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('releasePrs starts at the highest published annotated vX.Y.Z tag below the release, by version', () => {
  const calls: string[][] = [];
  const tags = ['v2.10.0', 'v2.9.0', 'v2.6.0-rc1', `commit ${SHA7} v2.10.5`, 'v2.12.0', 'vnext', 'v2.10.9'];
  const g = tagGit(tags, '', ['v2.10.0', 'v2.9.0', 'v2.12.0']);
  const git = (a: string[]) => { calls.push(a); return g(a); };
  releasePrs('2.11.0', 'HEAD', git);
  // v2.10.9 is local only (its push failed)
  assert.deepEqual(calls[2], ['log', '--first-parent', '--format=%H%x00%p%x00%s', 'v2.10.0..HEAD']);
  assert.throws(() => releasePrs('1.0.0', 'HEAD', tagGit(['v1.0.0', 'v1.2.0'], '')), /no release tag before v1\.0\.0/);
});

test('ledger mode at bump on a release PR branch needs no release PRs; an unproven n/a needs a waiver', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'r.md');
    writeFileSync(p, ['kind: release', 'release: 9.9.9', '- [x] bump: v', '- [ ] merge:', '- [-] deploy: n/a'].join('\n'));
    const unmerged = () => { throw new Error('commit abc is not a PR merge'); };
    assert.deepEqual(runCli(['ledger', p, '--through', 'bump'], { ev, git: unmerged }), []);
    writeFileSync(p, ['kind: release', 'release: 9.9.9', '- [x] bump: v', '- [x] merge: v', '- [-] deploy: n/a', `owner-ok merge ${at} r.md "ok"`].join('\n'));
    assert.deepEqual(runCli(['ledger', p, '--through', 'deploy'], { ev, git: unmerged }), [`pipeline: ${p}: deploy waived without owner-ok waive-deploy`]);
    assert.deepEqual(runCli(['ledger', p, '--through', 'deploy'], { ev, git: tagGit(['v9.9.8'], '') }), [`pipeline: ${p}: deploy waived without owner-ok waive-deploy`]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ledger mode passes a release ledger its release PRs, so a proven n/a holds', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'r.md');
    const lines = ['kind: release', 'release: 9.9.9', '- [x] bump: v', '- [x] merge: v', '- [-] deploy: n/a', '- [-] health: n/a', `owner-ok merge ${at} r.md "ok"`];
    writeFileSync(p, lines.join('\n'));
    assert.deepEqual(runCli(['ledger', p, '--through', 'health'], { ev, git: noPrs }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('owner-ok records the checked commit on device and merge stamps', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'l.md');
    writeFileSync(p, 'kind: feature\nrelease: 1.0.0\n');
    const head = 'a'.repeat(40);
    assert.equal(appendOwnerOk(p, 'device', 'x', new Date(at), () => head), `owner-ok device ${at} l.md head=${head} "x"`);
    assert.equal(appendOwnerOk(p, 'design', 'x', new Date(at), () => { throw new Error('not read'); }), `owner-ok design ${at} l.md "x"`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('prsBetween: a squash is read only by its trailing (#N), a merge commit only by its subject', () => {
  assert.deepEqual(prsBetween('abc', () => 'a1\0p\0Merge pull request #116 from x/y (#123)\n'), [{ pr: 123, sha: 'a1' }]);
  assert.throws(() => prsBetween('abc', () => 'a1\0p q\0Fix a thing (#120)\n'), /commit a1 is not a PR merge/);
});

test('deploy mode: a HEAD behind the live release is refused', () => {
  const dir = tmp();
  try {
    assert.deepEqual(runCli(['deploy', 'b', 'a'], { ev, git: () => '', dir }), ["pipeline: deploy: no PR merged since the live release (HEAD at or behind it); a rollback is the owner's"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deploy and release modes: a squash whose (#N) is not PR N\'s merge commit is refused', () => {
  const dir = tmp();
  try {
    const sq = 'f'.repeat(40);
    const e: Evidence = { ...ev, prMergeCommit: (n) => (n === 111 ? 'e'.repeat(40) : sq) };
    const msg = `pipeline: commit ${sq} is not PR #111's merge`;
    assert.ok(runCli(['deploy', 'abc'], { ev: e, git: () => `${sq}\0p\0Follow-up (#111)\n`, dir }).includes(msg));
    assert.ok(runCli(['release', '9.9.9'], { ev: e, git: tagGit(['v9.9.8'], `${sq}\0p\0Follow-up (#111)\n`), dir }).includes(msg));
    assert.deepEqual(runCli(['deploy', 'abc'], { ev: e, git: () => `${sq}\0p\0Follow-up (#112)\n`, dir }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('seatHash: a failed turn followed by an empty completed retry is not a finished seat', () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, 'l'));
    const j = (o: object) => JSON.stringify(o);
    const start = j({ type: 'turn.started' });
    const msg = j({ type: 'item.completed', item: { type: 'agent_message', text: 'findings' } });
    const put = (t: string) => writeFileSync(join(dir, 'l', 'astra.jsonl'), t);
    const h = () => ghEvidence(() => '').seatHash(join(dir, 'l.md'), 'astra');
    put([start, msg, j({ type: 'turn.failed' }), start, j({ type: 'turn.completed' })].join('\n'));
    assert.equal(h(), null);
    put([start, msg, j({ type: 'turn.failed' }), start, msg, j({ type: 'turn.completed' })].join('\n'));
    assert.match(h() ?? '', /^[0-9a-f]{64}$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
