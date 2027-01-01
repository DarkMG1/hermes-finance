import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OWNER_STAGES, STAGES, checkDeploy, checkLedger, checkMerge, checkRelease, parseLedger, type Evidence, type Kind } from '../pipeline.ts';

const H = (c: string) => c.repeat(64);
const hashes: Record<string, string> = { mythos: H('a'), opus: H('b'), fable: H('c'), astra: H('d'), hydrogen: H('e') };
const HEAD = '1'.repeat(40);
const ev = (o: Partial<Evidence> = {}): Evidence => ({
  seatHash: (_p, seat) => hashes[seat] ?? null,
  prMerged: () => true,
  prChecksGreen: () => true,
  prFiles: () => ['app-ios/a.swift', 'server/a.ts'],
  prHead: () => HEAD,
  prMergeCommit: () => '',
  ...o,
});
const noApp = (): Partial<Evidence> => ({ prFiles: () => ['server/a.ts'] });
const seatsText = Object.keys(hashes).map((s) => `${s}=${hashes[s]}`).join(' ');
const at = '2026-12-12T18:00:00.000Z';

function build(kind: Kind, over: Record<string, string> = {}, extra: string[] = [], header = ['release: 2.6.0', 'pr: 123']) {
  const lines = [`kind: ${kind}`, ...header];
  const text = (id: string) => (id === 'review' ? seatsText : id === 'fixes' ? `open=0 head=${HEAD}` : id === 'device' && kind !== 'release' ? `head=${HEAD}` : 'done');
  for (const id of STAGES[kind]) lines.push(over[id] ?? `- [x] ${id}: ${text(id)}`);
  for (const id of STAGES[kind]) if (OWNER_STAGES.has(id) && !(over[id] ?? '').includes('[ ]')) lines.push(own(id));
  return [...lines, ...extra].join('\n');
}
// owner-ok.ts writes head= on device and merge stamps
const own = (stage: string, note = 'ok', ledger = 'x.md', head = ['device', 'merge'].includes(stage) ? HEAD : '') => `owner-ok ${stage} ${at} ${ledger}${head ? ` head=${head}` : ''} "${note}"`;
const check = (text: string, e = ev(), through?: string) => checkLedger(parseLedger('x.md', text), e, through);

test('parseLedger reads header, stages and owner lines', () => {
  const l = parseLedger('x.md', ['kind: feature', 'release: 2.6.0', 'pr: 123', 'free text', '- [x] design: spec.md', '- [ ] plan: ', '- [-] device: n/a', own('design', 'approved')].join('\n'));
  assert.equal(l.kind, 'feature');
  assert.equal(l.release, '2.6.0');
  assert.equal(l.pr, 123);
  assert.deepEqual(l.stages, [
    { id: 'design', mark: 'x', text: 'spec.md' },
    { id: 'plan', mark: ' ', text: '' },
    { id: 'device', mark: '-', text: 'n/a' },
  ]);
  assert.deepEqual(l.owner, [{ stage: 'design', at, ledger: 'x.md', note: 'approved' }]);
});

test('unknown kind throws', () => {
  assert.throws(() => parseLedger('x.md', 'kind: nope\nrelease: 1'), /^Error: pipeline: x\.md: /);
  assert.throws(() => parseLedger('x.md', 'release: 1'), /pipeline: x\.md: /);
  assert.throws(() => parseLedger('x.md', 'kind: constructor\nrelease: 1'), /pipeline: x\.md: /);
  assert.throws(() => parseLedger('x.md', 'kind: toString'), /pipeline: x\.md: /);
});

test('complete feature ledger → []', () => {
  assert.deepEqual(check(build('feature')), []);
});

test('open stage reported', () => {
  assert.deepEqual(check(build('feature', { plan: '- [ ] plan: ' })), ['pipeline: x.md: plan not done']);
});

test('missing, duplicated and unknown stages reported', () => {
  const t = build('decision');
  const lines = t.split('\n');
  assert.deepEqual(check(lines.filter((s) => !s.startsWith('- [x] recon')).join('\n')), ['pipeline: x.md: recon missing']);
  assert.deepEqual(check(t + '\n- [x] options: again'), ['pipeline: x.md: options duplicated']);
  assert.deepEqual(check(t + '\n- [x] bogus: z'), ['pipeline: x.md: unknown stage bogus']);
});

test('owner stage without owner-ok reported', () => {
  const t = build('feature').split('\n').filter((s) => !s.startsWith('owner-ok design')).join('\n');
  assert.deepEqual(check(t), ['pipeline: x.md: design needs owner-ok']);
});

test('waived stage without owner waive reported', () => {
  const t = build('feature', { gates: '- [-] gates: skip' });
  assert.deepEqual(check(t), ['pipeline: x.md: gates waived without owner-ok waive-gates']);
  assert.deepEqual(check(t + `\n${own('waive-gates', 'why')}`), []);
});

test('new and unnumbered PRs require both active reviewers and reject retired waivers', () => {
  const review = `- [x] review: astra=${hashes.astra} hydrogen=${hashes.hydrogen}`;
  for (const pr of ['', '0', '133']) {
    const header = ['release: 2.6.0', `pr: ${pr}`];
    const verify = (line: string, extra: string[] = []) => check(build('bugfix', { review: line }, extra, header), ev(), 'review');
    assert.deepEqual(verify(review), []);
    for (const seat of ['astra', 'hydrogen']) {
      assert.deepEqual(verify(review.replace(` ${seat}=${hashes[seat]}`, '')), [`pipeline: x.md: review missing ${seat}`]);
    }
    const waived = `- [-] review: astra=${hashes.astra} opus=${hashes.opus}`;
    assert.deepEqual(verify(waived, [own('waive-review', 'seats=astra')]), []);
    assert.match(verify(waived, [own('waive-review', 'seats=opus')])[0] ?? '', /waiver must name seats/);
  }
});

test('earlier PRs retain their original review requirements and waivers', () => {
  const header = ['release: 2.6.0', 'pr: 132'];
  const review = `- [x] review: astra=${hashes.astra} hydrogen=${hashes.hydrogen}`;
  assert.deepEqual(check(build('bugfix', { review }, [], header)), ['mythos', 'opus', 'fable'].map((s) => `pipeline: x.md: review missing ${s}`));
  const waived = `- [-] review: opus=${hashes.opus}`;
  assert.deepEqual(check(build('bugfix', { review: waived }, [own('waive-review', 'seats=opus')], header)), []);
});

test('review hash mismatch reported', () => {
  const e = ev({ seatHash: (_p, s) => (s === 'opus' ? H('f') : hashes[s] ?? null) });
  assert.deepEqual(check(build('feature'), e), ['pipeline: x.md: review opus hash mismatch']);
  const missing = build('feature', { review: `- [x] review: ${seatsText.replace(/ hydrogen=\w+/, '')}` });
  assert.deepEqual(check(missing), ['pipeline: x.md: review missing hydrogen']);
});

test('waived review checks only listed seats', () => {
  const t = build('feature', { review: `- [-] review: astra=${hashes.astra}` }, [own('waive-review', 'seats=astra tiny app fix')]);
  assert.deepEqual(check(t), []);
  const e = ev({ seatHash: () => H('0') });
  assert.deepEqual(check(t, e), ['pipeline: x.md: review astra hash mismatch']);
  const none = build('feature', { review: '- [-] review: n/a' }, [own('waive-review', 'seats=astra x')]);
  assert.deepEqual(check(none), ['pipeline: x.md: review missing astra']);
});

test('device n/a allowed only when PR has no app-ios files', () => {
  const t = build('feature', { device: '- [-] device: n/a' });
  assert.deepEqual(check(t, ev(noApp())), []);
  assert.deepEqual(check(t, ev()), ['pipeline: x.md: device waived without owner-ok waive-device']);
});

test('ci needs green checks', () => {
  assert.deepEqual(check(build('feature'), ev({ prChecksGreen: () => false })), ['pipeline: x.md: ci checks not green']);
  assert.deepEqual(check(build('feature', {}, [], ['release: 2.6.0'])), ['pipeline: x.md: ci needs pr', 'pipeline: x.md: merge needs pr']);
});

test('merge needs merged PR', () => {
  assert.deepEqual(check(build('feature'), ev({ prMerged: () => false })), ['pipeline: x.md: merge PR not merged']);
});

test('through=merge ignores records', () => {
  const t = build('feature', { records: '- [ ] records: ' });
  assert.deepEqual(check(t, ev(), 'merge'), []);
  assert.deepEqual(check(t), ['pipeline: x.md: records not done']);
});

test('decision kind needs decide owner-ok', () => {
  const t = build('decision', {}, [], []).split('\n').filter((s) => !s.startsWith('owner-ok decide')).join('\n');
  assert.deepEqual(check(t), ['pipeline: x.md: decide needs owner-ok']);
  assert.deepEqual(check(build('decision', {}, [], [])), []);
});

test('checkRelease needs exactly one release ledger and checks the rest through merge', () => {
  const f = parseLedger('f/x.md', build('feature', { records: '- [ ] records: ' }));
  const r = parseLedger('r/x.md', build('release'));
  assert.deepEqual(checkRelease('2.6.0', [f, r], ev(), [123]), []);
  assert.deepEqual(checkRelease('2.6.0', [f], ev(), [123]), ['pipeline: release 2.6.0 has no release ledger']);
  assert.deepEqual(checkRelease('2.6.0', [f, r, r], ev(), [123]), ['pipeline: release 2.6.0 has 2 release ledgers']);
  assert.deepEqual(checkRelease('2.7.0', [f, r], ev(), [123]), ['pipeline: release 2.7.0 has no release ledger', 'pipeline: PR #123 is in the tagged range but its ledger names release 2.6.0 (move its release: line)']);
});

test('checkDeploy needs a ledger for each PR above 117', () => {
  const f = parseLedger('f/x.md', build('feature'));
  assert.deepEqual(checkDeploy([117, 123], [f], ev()), []);
  assert.deepEqual(checkDeploy([118], [f], ev()), ['pipeline: PR #118 has no ledger']);
  assert.deepEqual(checkDeploy([123], [f], ev({ prMerged: () => false })), ['pipeline: f/x.md: merge PR not merged']);
});

test('checkDeploy checks every ledger sharing a PR', () => {
  const f = parseLedger('f/x.md', build('feature', { plan: '- [ ] plan: ' }));
  const r = parseLedger('r/x.md', build('release'));
  assert.deepEqual(checkDeploy([123], [r, f], ev()), ['pipeline: f/x.md: plan not done']);
});

test('CRLF ledgers parse', () => {
  assert.deepEqual(check(build('feature').replace(/\n/g, '\r\n')), []);
});

test('device exemption needs the text n/a exactly', () => {
  const e = ev(noApp());
  assert.deepEqual(check(build('feature', { device: '- [-] device: skipped' }), e), ['pipeline: x.md: device waived without owner-ok waive-device']);
  assert.deepEqual(check(build('feature', { device: '- [-] device: n/a' }, [], ['release: 2.6.0']), e), ['pipeline: x.md: ci needs pr', 'pipeline: x.md: device waived without owner-ok waive-device', 'pipeline: x.md: merge needs pr']);
});

test('review waiver must name valid seats', () => {
  const msg = ['pipeline: x.md: review waiver must name seats from the seat list (seats=a,b)'];
  for (const note of ['no seats', 'seats= nothing', 'seats=astra,gpt']) {
    const t = build('feature', { review: `- [-] review: astra=${hashes.astra}` }, [own('waive-review', note)]);
    assert.deepEqual(check(t), msg);
  }
});

test('header lines: duplicates and malformed pr throw', () => {
  for (const h of ['kind: feature\nkind: bugfix\nrelease: 1.0.0', 'kind: feature\nrelease: 1.0.0\nrelease: 2.0.0', 'kind: feature\nrelease: 1.0.0\npr: 1\npr: 2', 'kind: feature\nrelease: 1.0.0\npr: 12x']) {
    assert.throws(() => parseLedger('x.md', h), /^Error: pipeline: x\.md: /);
  }
});

test('bugfix and datafix ledgers complete → []', () => {
  assert.deepEqual(check(build('bugfix')), []);
  assert.deepEqual(check(build('datafix', {}, [], [])), []);
});

test('release ledger may merge without a pr but still needs owner-ok merge', () => {
  const noPr = ['release: 2.6.0'];
  assert.deepEqual(check(build('release', {}, [], noPr)), []);
  const t = build('release', {}, [], noPr).split('\n').filter((s) => !s.startsWith('owner-ok merge')).join('\n');
  assert.deepEqual(check(t), ['pipeline: x.md: merge needs owner-ok']);
});

test('the last owner line for a stage wins', () => {
  const text = build('feature', { review: '- [-] review: waived' }, [own('waive-review', 'seats=opus'), own('waive-review', 'seats=opus,fable')]);
  assert.ok(check(text).some((p) => p.includes('review missing fable')));
});

test('release: must be x.y.z; a trailing comment is refused', () => {
  for (const r of ['2.6.0   # c', 'v2.6.0', '2.6']) assert.throws(() => parseLedger('x.md', `kind: feature\nrelease: ${r}`), /malformed release/, r);
});

test('a blank pr: is no pr, and header keys after the first stage line are notes', () => {
  assert.equal(parseLedger('x.md', 'kind: feature\nrelease: 2.6.0\npr:').pr, null);
  const l = parseLedger('x.md', 'kind: feature\nrelease: 2.6.0\npr: 5\n- [x] design: d\npr: 9\nkind: nope');
  assert.equal(l.pr, 5);
  assert.equal(l.kind, 'feature');
});

test('checkDeploy: a PR whose only ledger is a release or decision ledger has no feature/bugfix ledger', () => {
  const r = parseLedger('r/x.md', build('release'));
  assert.deepEqual(checkDeploy([123], [r], ev()), ['pipeline: PR #123 has no feature/bugfix ledger']);
});

test('fixes [x] needs open=0 or owner-ok fixes', () => {
  const t = build('feature', { fixes: `- [x] fixes: 3 open after round 2 head=${HEAD}` });
  assert.deepEqual(check(t), ['pipeline: x.md: fixes needs open=0 or owner-ok fixes']);
  assert.deepEqual(check(t + `\n${own('fixes', 'owner accepts the open items')}`), []);
});

test('a stamp counts only in the ledger it names (a copied ledger keeps none)', () => {
  const copied = build('decision', {}, [], []).replace(/ x\.md "/g, ' old.md "');
  assert.deepEqual(check(copied), ['pipeline: x.md: decide needs owner-ok']);
  const waived = build('feature', { review: `- [-] review: astra=${hashes.astra}` }, [own('waive-review', 'seats=astra', 'old.md')]);
  assert.deepEqual(check(waived), ['pipeline: x.md: review waived without owner-ok waive-review']);
});

test('seats= takes a comma list with spaces', () => {
  const t = build('feature', { review: `- [-] review: astra=${hashes.astra}` }, [own('waive-review', 'seats=astra, opus small')]);
  assert.deepEqual(check(t), ['pipeline: x.md: review missing opus']);
});

test('datafix has a records stage', () => {
  assert.ok(STAGES.datafix.includes('records'));
});

test('fixes carries head=; ci and merge need the PR head to equal the device stamp\'s head, else fixes\'', () => {
  assert.deepEqual(check(build('feature', { fixes: '- [x] fixes: open=0' }), ev(), 'ci'), ['pipeline: x.md: fixes needs head=<sha>']);
  const moved = ev({ prHead: () => '2'.repeat(40) });
  const msg = (id: string) => `pipeline: x.md: ${id} PR head is not the reviewed head (device stamp, else fixes)`;
  const stale = 'pipeline: x.md: merge stamp head is not the PR head';
  assert.deepEqual(check(build('feature'), moved), [msg('ci'), stale, msg('merge')]);
  // the owner's device stamp records a later commit: that one counts; an agent-written head= on the device line does not
  const stamped = build('feature', {}, [own('device', 'ok', 'x.md', '2'.repeat(40)), own('merge', 'ok', 'x.md', '2'.repeat(40))]);
  assert.deepEqual(check(stamped, moved), []);
  assert.deepEqual(check(build('feature', { device: `- [x] device: head=${'2'.repeat(40)}` }), moved), [msg('ci'), stale, msg('merge')]);
  assert.deepEqual(check(build('feature', { device: '- [-] device: n/a' }), ev(noApp())), []);
});

test('fixes needs every open= to be 0', () => {
  assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 later open=3 head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0 or owner-ok fixes']);
});

test('checkMerge checks the PR head itself, even with ci waived, and against a merge stamp head', () => {
  const waived = build('feature', { ci: '- [-] ci: waived', merge: '- [ ] merge: ', records: '- [ ] records: ' }, [own('waive-ci'), own('merge')]);
  const moved = ev({ prHead: () => '2'.repeat(40) });
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', waived)], moved), ['pipeline: x.md: PR head is not the reviewed head']);
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', waived)], ev()), []);
  const stale = build('feature', { merge: '- [ ] merge: ', records: '- [ ] records: ' }, [own('merge', 'go', 'x.md', '3'.repeat(40))]);
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', stale)], ev()), ['pipeline: x.md: PR head is not the reviewed head']);
});

test('a release with no PRs since the previous tag is refused', () => {
  const r = parseLedger('x.md', build('release'));
  assert.deepEqual(checkRelease('2.6.0', [r], ev(), []), ['pipeline: release 2.6.0 has no PRs since the previous release tag', 'pipeline: PR #123 of release 2.6.0 is not in the tagged range']);
});

test('release n/a: package files count as server changes; the version bump in project.yml is no app change', () => {
  const na = build('release', { deploy: '- [-] deploy: n/a', health: '- [-] health: n/a', device: '- [-] device: n/a' });
  const r = parseLedger('x.md', na);
  const files: Record<number, string[]> = { 120: ['package-lock.json'], 123: ['app-ios/project.yml'], 122: ['.nvmrc'] };
  const e = ev({ prFiles: (n) => files[n] ?? [] });
  assert.deepEqual(checkLedger(r, e, 'tag', () => [123]), []);
  assert.equal(checkLedger(r, e, 'tag', () => [120]).length, 2);
  assert.equal(checkLedger(r, e, 'tag', () => [122]).length, 2);
  // a feature ledger keeps project.yml as an app change
  assert.deepEqual(check(build('feature', { device: '- [-] device: n/a' }), ev({ prFiles: () => ['app-ios/project.yml'] })), ['pipeline: x.md: device waived without owner-ok waive-device']);
});

test('an owner stamp may carry head=', () => {
  assert.deepEqual(parseLedger('x.md', `kind: decision\n${own('decide', 'go', 'x.md', HEAD)}`).owner, [{ stage: 'decide', at, ledger: 'x.md', head: HEAD, note: 'go' }]);
});

test('checkMerge needs the ledger through device and the owner merge stamp', () => {
  const pending = build('feature', { merge: '- [ ] merge: ', records: '- [ ] records: ' });
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', pending)], ev()), ['pipeline: x.md: merge needs owner-ok']);
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', pending + `\n${own('merge')}`)], ev()), []);
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', build('feature', { device: '- [ ] device: ' }) )], ev()), ['pipeline: x.md: device not done']);
  assert.deepEqual(checkMerge(124, [parseLedger('x.md', pending)], ev()), ['pipeline: PR #124 has no feature/bugfix ledger']);
});

test('release deploy/health/device may be n/a only when the release PRs prove it', () => {
  const na = build('release', { deploy: '- [-] deploy: n/a', health: '- [-] health: n/a', device: '- [-] device: n/a' });
  const r = parseLedger('x.md', na);
  const files: Record<number, string[]> = { 120: ['scripts/a.ts'], 121: ['server/a.ts'], 122: ['app-ios/a.swift'] };
  const e = ev({ prFiles: (n) => files[n] ?? [] });
  assert.deepEqual(checkLedger(r, e, 'tag', () => [120]), []);
  assert.deepEqual(checkLedger(r, e, 'tag', () => [120, 121]), ['pipeline: x.md: deploy waived without owner-ok waive-deploy', 'pipeline: x.md: health waived without owner-ok waive-health']);
  assert.deepEqual(checkLedger(r, e, 'tag', () => [122]), ['pipeline: x.md: device waived without owner-ok waive-device']);
  assert.equal(checkLedger(r, e, 'tag').length, 3);
});

test('a device or merge stamp without head= does not count in a reviewed ledger', () => {
  const bare = (stage: string) => `owner-ok ${stage} ${at} x.md "ok"`;
  const text = build('feature').split('\n').map((l) => (l.startsWith('owner-ok device') ? bare('device') : l)).join('\n');
  assert.deepEqual(check(text, ev(), 'device'), ['pipeline: x.md: device needs owner-ok']);
  // a release ledger has no fixes stage; its merge stamp needs no head
  assert.deepEqual(check(build('release', {}, []).replace(/ head=\w+/g, ''), ev(), 'merge'), []);
});

test('checkMerge with fixes waived and device n/a binds the PR head to the merge stamp', () => {
  const l = build('feature', { fixes: '- [-] fixes: waived', device: '- [-] device: n/a', merge: '- [ ] merge: ', records: '- [ ] records: ' }, [own('waive-fixes'), own('merge')])
    .split('\n').filter((x) => !x.startsWith('owner-ok device')).join('\n');
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', l)], ev(noApp())), []);
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', l)], ev({ ...noApp(), prHead: () => '2'.repeat(40) })), ['pipeline: x.md: PR head is not the reviewed head']);
});

test('shipped files match exactly, folders by prefix', () => {
  const na = parseLedger('x.md', build('release', { deploy: '- [-] deploy: n/a', health: '- [-] health: n/a' }));
  assert.deepEqual(checkLedger(na, ev({ prFiles: () => ['.nvmrc.example', 'package.json.md', 'docs-server/x'] }), 'tag', () => [120]), []);
  assert.equal(checkLedger(na, ev({ prFiles: () => ['server/x.ts'] }), 'tag', () => [120]).length, 2);
});

test('a release tagged on a stale main: the release\'s own PRs must be in the tagged range', () => {
  const f = parseLedger('f.md', build('feature', {}, [], ['release: 2.6.0', 'pr: 119']));
  const r = parseLedger('r.md', build('release', {}, [], ['release: 2.6.0', 'pr: 120']));
  assert.deepEqual(checkRelease('2.6.0', [f, r], ev(), [118]).filter((x) => /tagged range/.test(x)),
    ['pipeline: PR #119 of release 2.6.0 is not in the tagged range', 'pipeline: PR #120 of release 2.6.0 is not in the tagged range']);
});

test('checkLedger at merge: the owner merge stamp head must be the PR head', () => {
  const l = build('feature', {}, [own('merge', 'go', 'x.md', '3'.repeat(40))]);
  assert.ok(check(l).includes('pipeline: x.md: merge stamp head is not the PR head'));
  assert.deepEqual(check(build('feature')), []);
});

test('checkRelease: a PR in the tagged range whose ledger names another release is refused', () => {
  const a = parseLedger('a/x.md', build('feature', {}, [], ['release: 2.6.0', 'pr: 120']));
  const r = parseLedger('r/x.md', build('release', {}, [], ['release: 2.6.0', 'pr: 120']));
  const b = parseLedger('b/x.md', build('feature', {}, [], ['release: 2.7.0', 'pr: 121']));
  assert.deepEqual(checkRelease('2.6.0', [a, r, b], ev(), [120, 121]),
    ['pipeline: PR #121 is in the tagged range but its ledger names release 2.7.0 (move its release: line)']);
});

test('release device n/a: project.yml is exempt only in the release\'s own PR', () => {
  const r = parseLedger('x.md', build('release', { device: '- [-] device: n/a' }, [], ['release: 2.6.0', 'pr: 130']));
  const e = ev({ prFiles: (n) => (n === 129 ? ['app-ios/project.yml'] : []) });
  assert.deepEqual(checkLedger(r, e, 'tag', () => [129, 130]), ['pipeline: x.md: device waived without owner-ok waive-device']);
});

test('checkRelease: a PR merged after the release PR is refused', () => {
  const r = parseLedger('r/x.md', build('release', {}, [], ['release: 2.6.0', 'pr: 120']));
  const a = parseLedger('a/x.md', build('feature', {}, [], ['release: 2.6.0', 'pr: 120']));
  const f = parseLedger('f/x.md', build('feature', {}, [], ['release: 2.6.0', 'pr: 121']));
  assert.deepEqual(checkRelease('2.6.0', [r, a], ev(), [120]), []);
  assert.deepEqual(checkRelease('2.6.0', [r, a, f], ev(), [121, 120]), ['pipeline: PR #121 merged after the release PR; bump and device-check again']);
});

test('fixes: a spaced open= count still counts', () => {
  assert.ok(check(build('feature', { fixes: `- [x] fixes: open=0 later open= 3 head=${HEAD}` })).includes('pipeline: x.md: fixes needs open=0 or owner-ok fixes'));
});

test('checkRelease: a release ledger needs pr: (the release-closing PR)', () => {
  const a = parseLedger('a/x.md', build('feature', {}, [], ['release: 2.6.0', 'pr: 120']));
  const f = parseLedger('f/x.md', build('feature', {}, [], ['release: 2.6.0', 'pr: 121']));
  for (const header of [['release: 2.6.0', 'pr: '], ['release: 2.6.0']]) {
    const r = parseLedger('r/x.md', build('release', {}, [], header));
    assert.deepEqual(checkRelease('2.6.0', [r, a, f], ev(), [121, 120]), ['pipeline: release ledger needs pr: (the release-closing PR)']);
  }
});

test('fixes: a decorated or capitalised later open= still counts', () => {
  for (const t of ['open=0 later open=**3**', 'open=0 later Open=3']) {
    assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0 or owner-ok fixes'], t);
  }
});

test('review waiver: a seat list that runs on with and/& is refused', () => {
  const review = `- [-] review: astra=${hashes.astra} opus=${hashes.opus}`;
  for (const note of ['seats=astra, opus and hydrogen', 'seats=astra,opus & hydrogen']) {
    assert.deepEqual(check(build('feature', { review }, [own('waive-review', note)])), ['pipeline: x.md: review waiver must name seats from the seat list (seats=a,b)'], note);
  }
});

test('review waiver: a list that goes on to another seat name is refused; other trailing words are fine', () => {
  for (const note of ['seats=opus fable', 'seats=opus/fable', 'seats=opus+fable', 'seats=astra, opus + hydrogen', 'seats=astra, opus AND hydrogen']) {
    assert.deepEqual(check(build('feature', { review: `- [-] review: opus=${hashes.opus}` }, [own('waive-review', note)])), ['pipeline: x.md: review waiver must name seats from the seat list (seats=a,b)'], note);
  }
  for (const note of ['seats=opus,fable and docs only', 'seats=opus,fable & nothing else']) {
    assert.deepEqual(check(build('feature', { review: `- [-] review: opus=${hashes.opus}` }, [own('waive-review', note)])), ['pipeline: x.md: review missing fable'], note);
  }
});

test('fixes: open=0 followed by punctuation, or 00, counts as 0; 0.5 does not', () => {
  for (const t of [`open=0, head=${HEAD}`, `(open=0) head=${HEAD}`, `open=0; head=${HEAD}`, `head=${HEAD} open=0.`, `open=00 head=${HEAD}`]) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t}` })), [], t);
  for (const t of ['open=**3**', 'Open=3', 'open=0.5']) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0 or owner-ok fixes'], t);
});

test('review waiver: a reason that starts with a skipped seat\'s name after a space is fine', () => {
  for (const note of ['seats=opus,astra mythos access is down today', 'seats=opus,astra Mythos unavailable']) {
    assert.deepEqual(check(build('feature', { review: `- [-] review: opus=${hashes.opus}` }, [own('waive-review', note)])), ['pipeline: x.md: review missing astra'], note);
  }
});

test('fixes: head= in backticks or bold parses to the sha; a malformed sha is refused', () => {
  for (const h of [`\`${HEAD}\``, `**${HEAD}**`]) {
    assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 head=${h}` }), ev(), 'ci'), [], h);
    assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 head=${h}` }), ev({ prHead: () => '2'.repeat(40) }), 'ci'), ['pipeline: x.md: ci PR head is not the reviewed head (device stamp, else fixes)'], h);
  }
  for (const h of [`\`${HEAD.slice(1)}\``, `**${HEAD}x**`]) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 head=${h}` }), ev(), 'ci'), ['pipeline: x.md: fixes needs head=<sha>'], h);
});

test('fixes: open=0 in Markdown or before trailing marks counts as 0', () => {
  for (const t of ['`open=0`', '**open=0**', 'open=0: all fixed', 'open=0]', 'open=0"']) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), [], t);
  for (const t of ['open=**3**', '`open=3`', 'Open=3', 'open=0.5', 'open=']) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0 or owner-ok fixes'], t);
});
