import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OWNER_STAGES, STAGES, checkDeploy, checkLedger, checkRelease, parseLedger, SEATS, type Evidence, type Kind } from '../pipeline.ts';

const H = (c: string) => c.repeat(64);
const hashes: Record<string, string> = { mythos: H('a'), opus: H('b'), fable: H('c'), astra: H('d'), hydrogen: H('e') };
const ev = (o: Partial<Evidence> = {}): Evidence => ({
  seatHash: (_p, seat) => hashes[seat] ?? null,
  prMerged: () => true,
  prChecksGreen: () => true,
  prTouchesApp: () => true,
  ...o,
});
const seatsText = SEATS.map((s) => `${s}=${hashes[s]}`).join(' ');
const at = '2026-12-12T18:00:00.000Z';

function build(kind: Kind, over: Record<string, string> = {}, extra: string[] = [], header = ['release: 2.6.0', 'pr: 123']) {
  const lines = [`kind: ${kind}`, ...header];
  for (const id of STAGES[kind]) lines.push(over[id] ?? `- [x] ${id}: ${id === 'review' ? seatsText : 'done'}`);
  for (const id of STAGES[kind]) if (OWNER_STAGES.has(id) && !(over[id] ?? '').includes('[ ]')) lines.push(`owner-ok ${id} ${at} "ok"`);
  return [...lines, ...extra].join('\n');
}
const check = (text: string, e = ev(), through?: string) => checkLedger(parseLedger('x.md', text), e, through);

test('parseLedger reads header, stages and owner lines', () => {
  const l = parseLedger('x.md', ['kind: feature', 'release: 2.6.0', 'pr: 123', 'free text', '- [x] design: spec.md', '- [ ] plan: ', '- [-] device: n/a', `owner-ok design ${at} "approved"`].join('\n'));
  assert.equal(l.kind, 'feature');
  assert.equal(l.release, '2.6.0');
  assert.equal(l.pr, 123);
  assert.deepEqual(l.stages, [
    { id: 'design', mark: 'x', text: 'spec.md' },
    { id: 'plan', mark: ' ', text: '' },
    { id: 'device', mark: '-', text: 'n/a' },
  ]);
  assert.deepEqual(l.owner, [{ stage: 'design', at, note: 'approved' }]);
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
  assert.deepEqual(check(t + `\nowner-ok waive-gates ${at} "why"`), []);
});

test('review hash mismatch reported', () => {
  const e = ev({ seatHash: (_p, s) => (s === 'opus' ? H('f') : hashes[s] ?? null) });
  assert.deepEqual(check(build('feature'), e), ['pipeline: x.md: review opus hash mismatch']);
  const missing = build('feature', { review: `- [x] review: ${seatsText.replace(/ hydrogen=\w+/, '')}` });
  assert.deepEqual(check(missing), ['pipeline: x.md: review missing hydrogen']);
});

test('waived review checks only listed seats', () => {
  const t = build('feature', { review: `- [-] review: astra=${hashes.astra}` }, [`owner-ok waive-review ${at} "seats=astra tiny app fix"`]);
  assert.deepEqual(check(t), []);
  const e = ev({ seatHash: () => H('0') });
  assert.deepEqual(check(t, e), ['pipeline: x.md: review astra hash mismatch']);
  const none = build('feature', { review: '- [-] review: n/a' }, [`owner-ok waive-review ${at} "seats=astra x"`]);
  assert.deepEqual(check(none), ['pipeline: x.md: review missing astra']);
});

test('device n/a allowed only when PR has no app-ios files', () => {
  const t = build('feature', { device: '- [-] device: n/a' });
  assert.deepEqual(check(t, ev({ prTouchesApp: () => false })), []);
  assert.deepEqual(check(t, ev({ prTouchesApp: () => true })), ['pipeline: x.md: device waived without owner-ok waive-device']);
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
  const f = parseLedger('f.md', build('feature', { records: '- [ ] records: ' }));
  const r = parseLedger('r.md', build('release'));
  assert.deepEqual(checkRelease('2.6.0', [f, r], ev()), []);
  assert.deepEqual(checkRelease('2.6.0', [f], ev()), ['pipeline: release 2.6.0 has no release ledger']);
  assert.deepEqual(checkRelease('2.6.0', [f, r, r], ev()), ['pipeline: release 2.6.0 has 2 release ledgers']);
  assert.deepEqual(checkRelease('2.7.0', [f, r], ev()), ['pipeline: release 2.7.0 has no release ledger']);
});

test('checkDeploy needs a ledger for each PR above 117', () => {
  const f = parseLedger('f.md', build('feature'));
  assert.deepEqual(checkDeploy([117, 123], [f], ev()), []);
  assert.deepEqual(checkDeploy([118], [f], ev()), ['pipeline: PR #118 has no ledger']);
  assert.deepEqual(checkDeploy([123], [f], ev({ prMerged: () => false })), ['pipeline: f.md: merge PR not merged']);
});

test('checkDeploy checks every ledger sharing a PR', () => {
  const f = parseLedger('f.md', build('feature', { plan: '- [ ] plan: ' }));
  const r = parseLedger('r.md', build('release'));
  assert.deepEqual(checkDeploy([123], [r, f], ev()), ['pipeline: f.md: plan not done']);
});

test('CRLF ledgers parse', () => {
  assert.deepEqual(check(build('feature').replace(/\n/g, '\r\n')), []);
});

test('device exemption needs the text n/a exactly', () => {
  const e = ev({ prTouchesApp: () => false });
  assert.deepEqual(check(build('feature', { device: '- [-] device: skipped' }), e), ['pipeline: x.md: device waived without owner-ok waive-device']);
  assert.deepEqual(check(build('feature', { device: '- [-] device: n/a' }, [], ['release: 2.6.0']), e), ['pipeline: x.md: ci needs pr', 'pipeline: x.md: device waived without owner-ok waive-device', 'pipeline: x.md: merge needs pr']);
});

test('review waiver must name valid seats', () => {
  const msg = ['pipeline: x.md: review waiver must name seats from the seat list (seats=a,b)'];
  for (const note of ['no seats', 'seats= nothing', 'seats=astra,gpt']) {
    const t = build('feature', { review: `- [-] review: astra=${hashes.astra}` }, [`owner-ok waive-review ${at} "${note}"`]);
    assert.deepEqual(check(t), msg);
  }
});

test('header lines: duplicates and malformed pr throw', () => {
  for (const h of ['kind: feature\nkind: bugfix\nrelease: 1', 'kind: feature\nrelease: 1\nrelease: 2', 'kind: feature\nrelease: 1\npr: 1\npr: 2', 'kind: feature\nrelease: 1\npr: 12x', 'kind: feature\nrelease: 1\npr:']) {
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
  const text = build('feature', { review: '- [-] review: waived' }, [`owner-ok waive-review ${at} "seats=opus"`, `owner-ok waive-review ${at} "seats=opus,fable"`]);
  assert.ok(check(text).some((p) => p.includes('review missing fable')));
});
