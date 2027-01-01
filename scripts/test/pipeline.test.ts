import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STAGES, checkDeploy, checkLedger, checkMerge, checkRelease, parseLedger, type Evidence, type Kind } from '../pipeline.ts';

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

function build(kind: Kind, over: Record<string, string> = {}, header = ['release: 2.6.0', 'pr: 123']) {
  const lines = [`kind: ${kind}`, ...header];
  const text = (id: string) => (id === 'review' ? seatsText : id === 'fixes' ? `open=0 head=${HEAD}` : id === 'device' && kind !== 'release' ? `head=${HEAD}` : 'done');
  for (const id of STAGES[kind]) lines.push(over[id] ?? `- [x] ${id}: ${text(id)}`);
  return lines.join('\n');
}
const check = (text: string, e = ev(), through?: string) => checkLedger(parseLedger('x.md', text), e, through);

test('parseLedger reads header and stages', () => {
  const l = parseLedger('x.md', ['kind: feature', 'release: 2.6.0', 'pr: 123', 'free text', '- [x] design: spec.md', '- [ ] plan: ', '- [-] device: n/a'].join('\n'));
  assert.equal(l.kind, 'feature');
  assert.equal(l.release, '2.6.0');
  assert.equal(l.pr, 123);
  assert.deepEqual(l.stages, [
    { id: 'design', mark: 'x', text: 'spec.md' },
    { id: 'plan', mark: ' ', text: '' },
    { id: 'device', mark: '-', text: 'n/a' },
  ]);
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

test('all kinds use stage evidence without manual approvals', () => {
  for (const kind of Object.keys(STAGES) as Kind[]) assert.deepEqual(check(build(kind)), []);
  assert.deepEqual(check(build('decision', { decide: '- [ ] decide:' })), ['pipeline: x.md: decide not done']);
});

test('only explicit waivers with a reason excuse a skipped stage', () => {
  const t = build('feature', { gates: '- [-] gates: skip' });
  assert.deepEqual(check(t), ['pipeline: x.md: gates needs a valid exemption or waiver']);
  assert.deepEqual(check(build('feature', { gates: '- [-] gates: waived: documentation only' })), []);
});

test('new and unnumbered PRs require both active reviewers and reject retired waivers', () => {
  const review = `- [x] review: astra=${hashes.astra} hydrogen=${hashes.hydrogen}`;
  for (const pr of ['', '0', '133']) {
    const header = ['release: 2.6.0', `pr: ${pr}`];
    const verify = (review: string) => check(build('bugfix', { review }, header), ev(), 'review');
    assert.deepEqual(verify(review), []);
    for (const seat of ['astra', 'hydrogen']) {
      assert.deepEqual(verify(review.replace(` ${seat}=${hashes[seat]}`, '')), [`pipeline: x.md: review missing ${seat}`]);
    }
    const waived = (seat: string) => `- [-] review: seats=${seat} | astra=${hashes.astra} opus=${hashes.opus}`;
    assert.deepEqual(verify(waived('astra')), []);
    assert.match(verify(waived('opus'))[0] ?? '', /waiver must name seats/);
  }
});

test('earlier PRs retain their original review requirements and waivers', () => {
  const header = ['release: 2.6.0', 'pr: 132'];
  const review = `- [x] review: astra=${hashes.astra} hydrogen=${hashes.hydrogen}`;
  assert.deepEqual(check(build('bugfix', { review }, header)), ['mythos', 'opus', 'fable'].map((s) => `pipeline: x.md: review missing ${s}`));
  const waived = `- [-] review: seats=opus | opus=${hashes.opus}`;
  assert.deepEqual(check(build('bugfix', { review: waived }, header)), []);
});

test('review hash mismatch reported', () => {
  const e = ev({ seatHash: (_p, s) => (s === 'opus' ? H('f') : hashes[s] ?? null) });
  assert.deepEqual(check(build('feature'), e), ['pipeline: x.md: review opus hash mismatch']);
  const missing = build('feature', { review: `- [x] review: ${seatsText.replace(/ hydrogen=\w+/, '')}` });
  assert.deepEqual(check(missing), ['pipeline: x.md: review missing hydrogen']);
});

test('waived review checks only listed seats', () => {
  const t = build('feature', { review: `- [-] review: seats=astra | astra=${hashes.astra}` });
  assert.deepEqual(check(t), []);
  const e = ev({ seatHash: () => H('0') });
  assert.deepEqual(check(t, e), ['pipeline: x.md: review astra hash mismatch']);
  const none = build('feature', { review: '- [-] review: seats=astra | missing output' });
  assert.deepEqual(check(none), ['pipeline: x.md: review missing astra']);
});

test('device n/a allowed only when PR has no app-ios files', () => {
  const t = build('feature', { device: '- [-] device: n/a' });
  assert.deepEqual(check(t, ev(noApp())), []);
  assert.deepEqual(check(t, ev()), ['pipeline: x.md: device needs a valid exemption or waiver']);
});

test('ci needs green checks', () => {
  assert.deepEqual(check(build('feature'), ev({ prChecksGreen: () => false })), ['pipeline: x.md: ci checks not green']);
  assert.deepEqual(check(build('feature', {}, ['release: 2.6.0'])), ['pipeline: x.md: ci needs pr', 'pipeline: x.md: merge needs pr']);
});

test('merge needs merged PR', () => {
  assert.deepEqual(check(build('feature'), ev({ prMerged: () => false })), ['pipeline: x.md: merge PR not merged']);
});

test('through=merge ignores records', () => {
  const t = build('feature', { records: '- [ ] records: ' });
  assert.deepEqual(check(t, ev(), 'merge'), []);
  assert.deepEqual(check(t), ['pipeline: x.md: records not done']);
});

test('decision ledgers need no release or PR number', () => {
  assert.deepEqual(check(build('decision', {}, [])), []);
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
  assert.deepEqual(check(build('feature', { device: '- [-] device: skipped' }), e), ['pipeline: x.md: device needs a valid exemption or waiver']);
  assert.deepEqual(check(build('feature', { device: '- [-] device: n/a' }, ['release: 2.6.0']), e), ['pipeline: x.md: ci needs pr', 'pipeline: x.md: device needs a valid exemption or waiver', 'pipeline: x.md: merge needs pr']);
});

test('review waiver must name valid seats', () => {
  const msg = ['pipeline: x.md: review waiver must name seats from the seat list (seats=a,b)'];
  for (const note of ['no seats', 'seats= nothing', 'seats=astra,gpt', 'seats=astra, opus and hydrogen', 'seats=astra/opus', 'seats=astra opus', 'seats=opus+astra', 'seats=astra,']) {
    const t = build('feature', { review: `- [-] review: ${note} | astra=${hashes.astra}` });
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
  assert.deepEqual(check(build('datafix', {}, [])), []);
});

test('release ledger may merge without a PR', () => {
  const noPr = ['release: 2.6.0'];
  assert.deepEqual(check(build('release', {}, noPr)), []);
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

test('fixes [x] needs open=0', () => {
  const t = build('feature', { fixes: `- [x] fixes: 3 open after round 2 head=${HEAD}` });
  assert.deepEqual(check(t), ['pipeline: x.md: fixes needs open=0']);
});

test('seats= takes a comma list with spaces', () => {
  const t = build('feature', { review: `- [-] review: seats=astra, opus | astra=${hashes.astra}` });
  assert.deepEqual(check(t), ['pipeline: x.md: review missing opus']);
});

test('datafix has a records stage', () => {
  assert.ok(STAGES.datafix.includes('records'));
});

test('fixes, device and live PR must agree on the reviewed commit', () => {
  assert.deepEqual(check(build('feature', { fixes: '- [x] fixes: open=0' }), ev(), 'ci'), ['pipeline: x.md: fixes needs head=<sha>']);
  const moved = ev({ prHead: () => '2'.repeat(40) });
  const msg = (id: string) => `pipeline: x.md: ${id} PR head is not the reviewed head`;
  assert.deepEqual(check(build('feature'), moved), [msg('ci'), msg('merge')]);
  for (const device of ['- [x] device: done', `- [x] device: head=${'2'.repeat(40)}`]) {
    assert.deepEqual(check(build('feature', { device })), ['pipeline: x.md: device needs the reviewed head']);
  }
  assert.deepEqual(check(build('feature', { device: '- [-] device: n/a' }), ev(noApp())), []);
});

test('fixes needs every open= to be 0', () => {
  assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 later open=3 head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0']);
});

test('checkMerge pins the reviewed head even with CI waived', () => {
  const waived = build('feature', { ci: '- [-] ci: waived: workflow unavailable', merge: '- [ ] merge: ', records: '- [ ] records: ' });
  const moved = ev({ prHead: () => '2'.repeat(40) });
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', waived)], moved), ['pipeline: x.md: PR head is not the reviewed head']);
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', waived)], ev()), []);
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
  assert.deepEqual(check(build('feature', { device: '- [-] device: n/a' }), ev({ prFiles: () => ['app-ios/project.yml'] })), ['pipeline: x.md: device needs a valid exemption or waiver']);
});

test('checkMerge needs the ledger through device and no separate approval file', () => {
  const pending = build('feature', { merge: '- [ ] merge: ', records: '- [ ] records: ' });
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', pending)], ev()), []);
  for (const id of ['fixes', 'merge']) {
    assert.ok(check(build('feature', { [id]: `- [-] ${id}: waived: skip` })).some((x) => x.includes(id)));
  }
  assert.deepEqual(checkMerge(123, [parseLedger('x.md', build('feature', { device: '- [ ] device: ' }) )], ev()), ['pipeline: x.md: device not done']);
  assert.deepEqual(checkMerge(124, [parseLedger('x.md', pending)], ev()), ['pipeline: PR #124 has no feature/bugfix ledger']);
});

test('release deploy/health/device may be n/a only when the release PRs prove it', () => {
  const na = build('release', { deploy: '- [-] deploy: n/a', health: '- [-] health: n/a', device: '- [-] device: n/a' });
  const r = parseLedger('x.md', na);
  const files: Record<number, string[]> = { 120: ['scripts/a.ts'], 121: ['server/a.ts'], 122: ['app-ios/a.swift'] };
  const e = ev({ prFiles: (n) => files[n] ?? [] });
  assert.deepEqual(checkLedger(r, e, 'tag', () => [120]), []);
  assert.deepEqual(checkLedger(r, e, 'tag', () => [120, 121]), ['pipeline: x.md: deploy needs a valid exemption or waiver', 'pipeline: x.md: health needs a valid exemption or waiver']);
  assert.deepEqual(checkLedger(r, e, 'tag', () => [122]), ['pipeline: x.md: device needs a valid exemption or waiver']);
  assert.equal(checkLedger(r, e, 'tag').length, 3);
});

test('shipped files match exactly, folders by prefix', () => {
  const na = parseLedger('x.md', build('release', { deploy: '- [-] deploy: n/a', health: '- [-] health: n/a' }));
  assert.deepEqual(checkLedger(na, ev({ prFiles: () => ['.nvmrc.example', 'package.json.md', 'docs-server/x'] }), 'tag', () => [120]), []);
  assert.equal(checkLedger(na, ev({ prFiles: () => ['server/x.ts'] }), 'tag', () => [120]).length, 2);
});

test('a release tagged on a stale main: the release\'s own PRs must be in the tagged range', () => {
  const f = parseLedger('f.md', build('feature', {}, ['release: 2.6.0', 'pr: 119']));
  const r = parseLedger('r.md', build('release', {}, ['release: 2.6.0', 'pr: 120']));
  assert.deepEqual(checkRelease('2.6.0', [f, r], ev(), [118]).filter((x) => /tagged range/.test(x)),
    ['pipeline: PR #119 of release 2.6.0 is not in the tagged range', 'pipeline: PR #120 of release 2.6.0 is not in the tagged range']);
});

test('checkRelease: a PR in the tagged range whose ledger names another release is refused', () => {
  const a = parseLedger('a/x.md', build('feature', {}, ['release: 2.6.0', 'pr: 120']));
  const r = parseLedger('r/x.md', build('release', {}, ['release: 2.6.0', 'pr: 120']));
  const b = parseLedger('b/x.md', build('feature', {}, ['release: 2.7.0', 'pr: 121']));
  assert.deepEqual(checkRelease('2.6.0', [a, r, b], ev(), [120, 121]),
    ['pipeline: PR #121 is in the tagged range but its ledger names release 2.7.0 (move its release: line)']);
});

test('release device n/a: project.yml is exempt only in the release\'s own PR', () => {
  const r = parseLedger('x.md', build('release', { device: '- [-] device: n/a' }, ['release: 2.6.0', 'pr: 130']));
  const e = ev({ prFiles: (n) => (n === 129 ? ['app-ios/project.yml'] : []) });
  assert.deepEqual(checkLedger(r, e, 'tag', () => [129, 130]), ['pipeline: x.md: device needs a valid exemption or waiver']);
});

test('checkRelease: a PR merged after the release PR is refused', () => {
  const r = parseLedger('r/x.md', build('release', {}, ['release: 2.6.0', 'pr: 120']));
  const a = parseLedger('a/x.md', build('feature', {}, ['release: 2.6.0', 'pr: 120']));
  const f = parseLedger('f/x.md', build('feature', {}, ['release: 2.6.0', 'pr: 121']));
  assert.deepEqual(checkRelease('2.6.0', [r, a], ev(), [120]), []);
  assert.deepEqual(checkRelease('2.6.0', [r, a, f], ev(), [121, 120]), ['pipeline: PR #121 merged after the release PR; bump and device-check again']);
});

test('fixes: a spaced open= count still counts', () => {
  assert.ok(check(build('feature', { fixes: `- [x] fixes: open=0 later open= 3 head=${HEAD}` })).includes('pipeline: x.md: fixes needs open=0'));
});

test('checkRelease: a release ledger needs pr: (the release-closing PR)', () => {
  const a = parseLedger('a/x.md', build('feature', {}, ['release: 2.6.0', 'pr: 120']));
  const f = parseLedger('f/x.md', build('feature', {}, ['release: 2.6.0', 'pr: 121']));
  for (const header of [['release: 2.6.0', 'pr: '], ['release: 2.6.0']]) {
    const r = parseLedger('r/x.md', build('release', {}, header));
    assert.deepEqual(checkRelease('2.6.0', [r, a, f], ev(), [121, 120]), ['pipeline: release ledger needs pr: (the release-closing PR)']);
  }
});

test('fixes: a decorated or capitalised later open= still counts', () => {
  for (const t of ['open=0 later open=**3**', 'open=0 later Open=3']) {
    assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0'], t);
  }
});

test('fixes: open=0 followed by punctuation, or 00, counts as 0; 0.5 does not', () => {
  for (const t of [`open=0, head=${HEAD}`, `(open=0) head=${HEAD}`, `open=0; head=${HEAD}`, `head=${HEAD} open=0.`, `open=00 head=${HEAD}`]) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t}` })), [], t);
  for (const t of ['open=**3**', 'Open=3', 'open=0.5']) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0'], t);
});

test('fixes: head= in backticks or bold parses to the sha; a malformed sha is refused', () => {
  for (const h of [`\`${HEAD}\``, `**${HEAD}**`]) {
    assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 head=${h}` }), ev(), 'ci'), [], h);
    assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 head=${h}` }), ev({ prHead: () => '2'.repeat(40) }), 'ci'), ['pipeline: x.md: ci PR head is not the reviewed head'], h);
  }
  for (const h of [`\`${HEAD.slice(1)}\``, `**${HEAD}x**`]) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: open=0 head=${h}` }), ev(), 'ci'), ['pipeline: x.md: fixes needs head=<sha>'], h);
});

test('fixes: open=0 in Markdown or before trailing marks counts as 0', () => {
  for (const t of ['`open=0`', '**open=0**', 'open=0: all fixed', 'open=0]', 'open=0"']) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), [], t);
  for (const t of ['open=**3**', '`open=3`', 'Open=3', 'open=0.5', 'open=']) assert.deepEqual(check(build('feature', { fixes: `- [x] fixes: ${t} head=${HEAD}` })), ['pipeline: x.md: fixes needs open=0'], t);
});

test('conflicting head declarations cannot certify a different build', () => {
  const later = '2'.repeat(40);
  for (const field of ['device', 'fixes']) {
    const l = parseLedger('x.md', build('bugfix', { [field]: `- [x] ${field}: open=0 head=${HEAD}, tested head=${later}` }));
    assert.ok(checkMerge(123, [l], ev()).some((p) => p.includes(field)));
    assert.ok(checkDeploy([123], [l], ev()).some((p) => p.includes(field)));
  }
});

test('an inapplicable device check must use the file-verified exemption', () => {
  const app = parseLedger('x.md', build('feature', { device: `- [x] device: n/a head=${HEAD}` }));
  assert.ok(checkMerge(123, [app], ev()).some((p) => p.includes('device')));
  const release = parseLedger('r.md', build('release', { device: '- [x] device: N/A' }));
  assert.ok(checkLedger(release, ev(), 'tag', () => [123]).some((p) => p.includes('device')));
});

test('a second reviewer list makes the waiver ambiguous', () => {
  const review = `- [-] review: seats=astra | astra=${hashes.astra} corrected seats=hydrogen`;
  assert.match(check(build('bugfix', { review }, ['release: 2.6.0', 'pr: 140']))[0] ?? '', /waiver must name seats/);
});

test('Markdown emphasis cannot hide conflicting metadata or an unverified exemption', () => {
  const other = '2'.repeat(40);
  for (const id of ['fixes', 'device']) {
    const line = `- [x] ${id}: open=0 head=${HEAD} tested _head=${other}_`;
    assert.ok(check(build('feature', { [id]: line })).some((p) => p.includes(id)));
  }
  for (const kind of ['feature', 'release'] as const) {
    const device = `- [x] device: _N/A_ head=${HEAD}`;
    assert.ok(check(build(kind, { device })).some((p) => p.includes('device')));
  }
  const review = `- [-] review: seats=astra | astra=${hashes.astra} corrected _seats=hydrogen_`;
  assert.match(check(build('feature', { review }))[0] ?? '', /waiver must name seats/);
});
