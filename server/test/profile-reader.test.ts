import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_AMOUNT_CENTS, ProfileDrafts, ProfileReadResult } from '@hermes/shared';
import { buildApp } from '../src/app.ts';
import { createClaude } from '../src/chat/anthropic.ts';
import { createAnthropicProfileReader, scrubIdentifiers } from '../src/profile-reader.ts';
import { ReaderError } from '../src/receipt-reader.ts';
import { stubRead } from './fake-reader.ts';
import { AUTH, makeTestDeps } from './helpers.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PAGE = JPEG.toString('base64');

function setup() {
  const t = makeTestDeps();
  const app = buildApp(t.deps);
  const read = (payload: unknown) => app.inject({ method: 'POST', url: '/v1/profile/read', headers: AUTH, payload: payload as object });
  return { ...t, read };
}

const counts = (db: ReturnType<typeof setup>['deps']['db']) => Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[])
  .map((t) => [t, db.prepare(`SELECT COUNT(*) FROM "${t}"`).pluck().get()]));

test('a read returns the draft with identifiers blanked and keeps only its pages', async () => {
  const { deps, read, profileReader } = setup();
  profileReader.next = { kind: 'tax_form', model: 'fake-model', uncertain: ['stateWithheldCents', 'not a field', '000-00-0000'],
    draft: ProfileDrafts.tax_form.parse({ year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER 00-0000000', amountCents: 6500000, state: 'XA' }) };
  const before = counts(deps.db);
  for (let i = 0; i < 2; i += 1) {
    const res = await read({ kind: 'tax_form', pages: [PAGE, PAGE] });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual([body.kind, body.draft.payer, body.draft.amountCents, body.draft.state, body.draft.ssWagesCents, body.uncertain],
      ['tax_form', null, 6500000, 'XA', null, ['stateWithheldCents']]);
    assert.equal(body.model, undefined);
  }
  assert.deepEqual(counts(deps.db), { ...before, documents: 2, document_pages: 4 });
  assert.equal(profileReader.calls.length, 2);
  assert.deepEqual(profileReader.calls[0], { kind: 'tax_form', pages: [JPEG, JPEG] });
});

test('the body is checked: kind, 1 to 24 JPEG pages, at most 8 MB', async () => {
  const { read, profileReader } = setup();
  for (const [payload, field] of [
    [{ kind: 'passport', pages: [PAGE] }, 'kind'],
    [{ kind: 'offer', pages: [] }, 'pages'],
    [{ kind: 'offer', pages: Array(25).fill(PAGE) }, 'pages'],
    [{ kind: 'offer', pages: [PAGE, Buffer.from('not a jpeg').toString('base64')] }, 'pages.1'],
    [{ kind: 'offer', pages: [PAGE], extra: 1 }, undefined],
  ] as const) {
    const res = await read(payload);
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assert.equal(res.json().field, field);
  }
  const big = await read({ kind: 'offer', pages: [Buffer.concat([JPEG, Buffer.alloc(6_400_000)]).toString('base64')] });
  assert.equal(big.statusCode, 413);
  const fits = await read({ kind: 'offer', pages: [Buffer.concat([JPEG, Buffer.alloc(5_900_000)]).toString('base64')] });
  assert.equal(fits.statusCode, 200);
  assert.equal((await read({ kind: 'offer', pages: Array(24).fill(PAGE) })).statusCode, 200);
  assert.equal(profileReader.calls.length, 2);
});

test('reader errors map to 503, 402, 422 and 502', async () => {
  const { deps, read, profileReader } = setup();
  for (const [error, status, code] of [
    [new ReaderError('AI_CREDITS_EXHAUSTED'), 402, 'AI_CREDITS_EXHAUSTED'],
    [new ReaderError('INVALID_OUTPUT'), 422, 'UNREADABLE'],
    [new ReaderError('TIMEOUT'), 502, 'READ_FAILED'],
    [new Error('boom'), 502, 'READ_FAILED'],
  ] as const) {
    profileReader.next = error;
    const res = await read({ kind: 'pay_stub', pages: [PAGE] });
    assert.deepEqual([res.statusCode, res.json().code], [status, code]);
  }
  (deps as { profileReader: unknown }).profileReader = null;
  const off = await read({ kind: 'pay_stub', pages: [PAGE] });
  assert.deepEqual([off.statusCode, off.json().code], [503, 'READER_NOT_CONFIGURED']);
});

test('one read at a time', async () => {
  const { read, profileReader } = setup();
  let release!: () => void;
  profileReader.hold = new Promise<void>((r) => { release = r; });
  const first = read({ kind: 'offer', pages: [PAGE] });
  await new Promise((r) => setImmediate(r));
  const second = await read({ kind: 'tax_return', pages: [PAGE] });
  assert.deepEqual([second.statusCode, second.json().code], [409, 'READ_IN_PROGRESS']);
  release();
  assert.equal((await first).statusCode, 200);
  profileReader.hold = undefined;
  profileReader.next = new ReaderError('TIMEOUT');
  assert.equal((await read({ kind: 'offer', pages: [PAGE] })).statusCode, 502);
  profileReader.next = { kind: 'offer', model: 'm', uncertain: [], draft: ProfileDrafts.offer.parse({}) };
  assert.equal((await read({ kind: 'offer', pages: [PAGE] })).statusCode, 200, 'a failed read frees the guard');
});

test('scrubIdentifiers blanks SSN, ITIN and EIN shaped strings anywhere and keeps the rest', () => {
  const draft = { payer: 'SYNTHETIC EMPLOYER', note: 'ssn 000-00-0000', itin: '900 70 0000', bare: '900700000', ein: '00-0000000', amountCents: 123456789,
    date: '2026-03-14', zip: '00000', phone: '(000) 000-0000', grants: [{ note: 'EIN 00-0000000', shares: 10 }], empty: null };
  assert.deepEqual(scrubIdentifiers(draft), { payer: 'SYNTHETIC EMPLOYER', note: null, itin: null, bare: null, ein: null, amountCents: 123456789,
    date: '2026-03-14', zip: '00000', phone: '(000) 000-0000', grants: [{ note: null, shares: 10 }], empty: null });
  for (const s of ['000\u201300\u20130000', '000\u201400\u20140000', '000.00.0000', '000  00   0000', '00\u20130000000', '00\u20140000000', '00.0000000', '00   0000000']) {
    assert.equal(scrubIdentifiers(s), null, s);
  }
  for (const s of ['$1,234.56', '000.000.0000', '000-000-0000', '2026.03.14', '00000-0000']) assert.equal(scrubIdentifiers(s), s, s);
});

test("scrubIdentifiers follows the app's rules: digits bound an identifier, and account or routing numbers go with their word", () => {
  for (const s of ['SSN000-00-0000', 'EIN00-0000000', 'ID000000000', 'x000-00-0000y', 'Account 00001234567', 'Routing 000000000', 'acct# 1234 5678 9012',
    'Acct 1234-5678-90', 'ABA:000000000', 'Direct deposit account 0000 1234 5678.', '0 0 0 0 0 0 0 0 0', 'SSN 00 00 00 00', 'EIN 0 0000 00']) {
    assert.equal(scrubIdentifiers(s), null, s);
  }
  for (const s of ['$000000000', '000000000.00', '$00-0000000', 'Account ending in 1234', 'Account opened 2026-04-15', '00001234567 transfers',
    'Account total $00001234567.00', 'Accounting 00001234567', 'Synthetic City, ST 00000-0000', 'Phone 1234 5678 9012', '0 0 0 0 0 0 0 0',
    'SSN ends 0000', 'SSN wages 48500.00', 'SSN 2026-04-15', '00 00 00 00']) assert.equal(scrubIdentifiers(s), s, s);
});

test('uncertain keeps only the draft\'s own field names', async () => {
  const { read, profileReader } = setup();
  profileReader.next = { kind: 'tax_form', model: 'm', uncertain: ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'payer'],
    draft: ProfileDrafts.tax_form.parse({ payer: 'SYNTHETIC EMPLOYER' }) };
  assert.deepEqual((await read({ kind: 'tax_form', pages: [PAGE] })).json().uncertain, ['payer']);
});

const makeReader = (fetchFn: typeof fetch) => {
  const { deps } = makeTestDeps();
  return { deps, reader: createAnthropicProfileReader(createClaude(deps, fetchFn)!, 'claude-sonnet-5-5') };
};
const reply = (content: unknown) => async () => new Response(JSON.stringify({ content, usage: { input_tokens: 10, output_tokens: 2 } }), { status: 200 });

test('an offer read leaves pay it does not state blank instead of zero, and asks for no worked-out salary', async () => {
  let text = '';
  const { reader } = makeReader(async (_url, init) => {
    text = (JSON.parse(String(init!.body)) as { messages: { content: { text?: string }[] }[] }).messages[0]!.content.at(-1)!.text!;
    return reply([{ type: 'tool_use', name: 'record_offer', input: { employer: 'SYNTHETIC EMPLOYER', baseCents: 0, monthlyCents: 0, hourlyCents: 3750, hoursPerWeek: 20, bonusTargetPct: 0, signingBonusCents: 0, relocationCents: 250000, grants: [] } }])();
  });
  const r = await reader.read('offer', [JPEG]);
  assert.ok(r.kind === 'offer');
  assert.deepEqual([r.draft.baseCents, r.draft.monthlyCents, r.draft.hourlyCents, r.draft.hoursPerWeek, r.draft.bonusTargetPct, r.draft.signingBonusCents, r.draft.relocationCents],
    [null, null, 3750, 20, null, null, 250000]);
  assert.match(text, /null for monthly or hourly pay.*never work one out.*monthlyCents: the monthly salary as stated.*hourlyCents: the hourly rate.*hoursPerWeek: the weekly hours/s);
});

test('the Anthropic reader sends every page and one tool per kind, without forcing it, and records profile usage', async () => {
  for (const kind of ['tax_return', 'tax_form', 'pay_stub', 'offer', 'w4', 'state_w4'] as const) {
    const sent: { model: string; tool_choice?: unknown; tools: { name: string; input_schema: { properties: Record<string, unknown> } }[];
      messages: { content: { type: string; text?: string; source?: { type: string; media_type: string; data: string } }[] }[] }[] = [];
    const input = { offer: { employer: 'SYNTHETIC EMPLOYER', baseCents: 12000000,
      grants: [{ kind: 'rsu', shares: 400, grantDate: '2026-01-15', vestMonths: 48 }, 'junk', ...Array.from({ length: 20 }, (_, i) => ({ shares: i + 1 }))] },
      pay_stub: { employer: 'SYNTHETIC EMPLOYER', payDate: '2026-03-13', grossCents: 420000, netCents: 'lots' },
      tax_form: { year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER' }, tax_return: { year: 2025, jurisdiction: 'federal', refundCents: -5000, capitalLossCarryoverShortCents: 1200, capitalLossCarryoverLongCents: 3400 },
      w4: { filingStatus: 'single', multipleJobs: true, extraWithholdingCents: 2500, exempt: 'no', grossCents: 1 },
      state_w4: { state: 'XA', filingStatus: 'married', allowances: 'two', additionalAllowances: 999, extraWithholdingCents: 1000 } }[kind];
    const { deps, reader } = makeReader(async (_url, init) => {
      sent.push(JSON.parse(String(init!.body)));
      const one = { ...input, uncertain: ['grossCents'], extra: 'dropped' };
      return reply([{ type: 'text', text: 'Reading.' }, { type: 'tool_use', name: `record_${kind}`, input: kind === 'pay_stub' ? { stubs: [one] } : one }])();
    });
    const r = await reader.read(kind, [JPEG, Buffer.from([0xff, 0xd8, 0xff, 9])]);
    assert.equal(sent.length, 1);
    const body = sent[0]!;
    assert.equal(body.model, 'claude-sonnet-5-5');
    assert.equal(body.tool_choice, undefined);
    assert.deepEqual(body.tools.map((t) => t.name), [`record_${kind}`]);
    assert.ok((kind === 'pay_stub' ? 'stubs' : 'uncertain') in body.tools[0]!.input_schema.properties);
    const schemaText = JSON.stringify(body.tools[0]!.input_schema);
    if (kind === 'pay_stub') assert.ok(['"kind":', '"paySchedule":'].every((k) => schemaText.includes(k)) && !schemaText.includes('"payDays":'));
    if (kind === 'offer') assert.ok(['"paySchedule":', '"payDays":'].every((k) => schemaText.includes(k)));
    if (kind === 'pay_stub') assert.ok(schemaText.includes('"reimbursementCents":'));
    if (kind === 'pay_stub') assert.ok(body.messages[0]!.content[2]!.text!.includes('otherPayCents: after-tax additions such as reimbursements. '
      + 'reimbursementCents: the part of otherPayCents that repays expenses the employee paid (expense reimbursement, mileage, travel); never null: 0 when the stub has no reimbursement line; '
      + 'a stipend or allowance is not one; never more than otherPayCents. Gross minus all deductions'));
    // who reimburses a job is the owner's to say, never read off a letter
    assert.ok(!schemaText.includes('reimburserPersonId'));
    const content = body.messages[0]!.content;
    assert.deepEqual(content.map((c) => c.type), ['image', 'image', 'text']);
    assert.deepEqual(content[0]!.source, { type: 'base64', media_type: 'image/jpeg', data: JPEG.toString('base64') });
    assert.match(content[2]!.text!, new RegExp(`Call record_${kind} once`));
    assert.match(content[2]!.text!, /Never return SSNs, ITINs, EINs or account numbers/);
    assert.deepEqual([r.kind, r.uncertain, r.model], [kind, ['grossCents'], 'claude-sonnet-5-5']);
    assert.equal((r.draft as Record<string, unknown>).extra, undefined);
    assert.deepEqual(deps.db.prepare('SELECT feature, model FROM ai_usage').all(), [{ feature: 'profile', model: 'claude-sonnet-5-5' }]);
    // a malformed grant is dropped, not the whole list, and the list stops at 20
    if (r.kind === 'offer') assert.deepEqual([r.draft.baseCents, r.draft.grants.length, r.draft.grants[0]!.shares, r.draft.grants[0]!.cliffMonths, r.draft.grants[19]!.shares],
      [12000000, 20, 400, null, 19]);
    // a value that doesn't fit becomes null for the owner to fill in
    if (r.kind === 'pay_stub') assert.deepEqual([r.draft.grossCents, r.draft.netCents, r.draft.employer], [420000, null, 'SYNTHETIC EMPLOYER']);
    // the stub balances only when every other deduction sums into one field
    if (kind === 'pay_stub') assert.match(content[2]!.text!, /otherDeductionsCents: the sum of every deduction and tax without its own field.*Gross minus all deductions plus otherPayCents must equal netCents/s);
    if (kind === 'pay_stub') assert.match(content[2]!.text!, /kind: 'bonus' when the stub pays only a bonus.*a payout of unused time off alone.*'final' only when the stub says final pay, termination or last check.*\(never 'regular'\)\. paySchedule: weekly, biweekly, semimonthly or monthly only when the stub says how often it pays \(never worked out/s);
    if (kind === 'offer') assert.match(content[2]!.text!, /paySchedule: weekly, biweekly \(every two weeks\), semimonthly \(twice a month\) or monthly only when the letter says how often it pays.*payDays:.*31 for the last day; else null\./s);
    if (r.kind === 'tax_return') assert.deepEqual([r.draft.refundCents, r.draft.agiCents, r.draft.capitalLossCarryoverShortCents, r.draft.capitalLossCarryoverLongCents], [-5000, null, 1200, 3400]);
    if (kind === 'tax_return') assert.match(content[2]!.text!, /capitalLossCarryoverShortCents and capitalLossCarryoverLongCents.*carryover worksheet/s);
    if (kind === 'state_w4') assert.match(content[2]!.text!, /not the worksheets.*regular allowances worksheet.*only a total.*estimated deductions worksheet/s);
    if (r.kind === 'state_w4') assert.deepEqual([r.draft.state, r.draft.filingStatus, r.draft.allowances, r.draft.additionalAllowances], ['XA', 'married', null, 999]);
    if (r.kind === 'w4') assert.deepEqual([r.draft.filingStatus, r.draft.multipleJobs, r.draft.extraWithholdingCents, r.draft.exempt], ['single', true, 2500, null]);
    if (kind === 'w4') assert.match(content[2]!.text!, /multipleJobs: true when step 2\(c\) is checked.*extraWithholdingCents: steps 4\(a\), 4\(b\) and 4\(c\)/s);
  }
});

test('a pay stub read returns every stub in the pages, each scrubbed with its own uncertain fields', async () => {
  const { read, profileReader } = setup();
  const first = stubRead([{ employer: 'SYNTHETIC EMPLOYER', payDate: '2026-06-12', grossCents: 200000, netCents: 160000 }], ['netCents', 'nope']).stubs[0]!;
  const second = stubRead([{ employer: 'SYNTHETIC EMPLOYER 00-0000000', payDate: '2026-06-26', grossCents: 210000, netCents: 168000 }], ['payDate']).stubs[0]!;
  profileReader.next = { kind: 'pay_stub', ...first, stubs: [first, second], model: 'fake-model' };
  const body = (await read({ kind: 'pay_stub', pages: [PAGE, PAGE] })).json();
  assert.deepEqual(body.stubs.map((s: { draft: { payDate: string; employer: string | null }; uncertain: string[] }) => [s.draft.payDate, s.draft.employer, s.uncertain]),
    [['2026-06-12', 'SYNTHETIC EMPLOYER', ['netCents']], ['2026-06-26', null, ['payDate']]]);
  assert.deepEqual([body.draft.payDate, body.uncertain, body.saved], ['2026-06-12', ['netCents'], undefined], 'the first stub is also where older apps look');
  assert.deepEqual(body.stubs.map((s: { saved: boolean }) => s.saved), [false, false]);
  assert.ok(ProfileReadResult.parse(body));
});

test('a pay stub read never says regular, and carries a schedule only when the page states one, never from its printed period', async () => {
  const { read, profileReader } = setup();
  const stub = (payDate: string, more: object) => ({ payDate, grossCents: 200000, netCents: 160000, periodStart: '2026-03-02', periodEnd: '2026-03-15', ...more });
  const next = stubRead([stub('2026-03-20', { kind: 'regular' }), stub('2026-03-21', { kind: 'bonus' }), stub('2026-03-22', { paySchedule: 'monthly' }),
    stub('2026-03-23', { kind: 'final', paySchedule: 'weekly' }), stub('2026-03-24', { periodStart: '2026-03-05', periodEnd: '2026-03-19' })]);
  next.stubs[1]!.uncertain = ['kind'];
  profileReader.next = next;
  const body = (await read({ kind: 'pay_stub', pages: [PAGE] })).json();
  const stubs = body.stubs as { draft: { kind: string | null; paySchedule: string | null }; uncertain: string[] }[];
  assert.deepEqual(stubs.map((s) => [s.draft.kind, s.draft.paySchedule]), [[null, null], ['bonus', null], [null, 'monthly'], ['final', 'weekly'], [null, null]]);
  assert.deepEqual(stubs[1]!.uncertain, ['kind']);
  assert.deepEqual([body.draft.kind, body.draft.paySchedule], [null, null], 'the first stub, as older apps read it');
  assert.ok(ProfileReadResult.parse(body));
});

test('a pay stub read carries the reimbursement it read, zero included, and drops one above other pay', async () => {
  const { read, profileReader } = setup();
  const stub = (payDate: string, more: object) => ({ payDate, grossCents: 200000, netCents: 160000, ...more });
  const next = stubRead([stub('2026-03-20', { otherPayCents: 6000, reimbursementCents: 6000 }), stub('2026-03-21', { otherPayCents: 6000, reimbursementCents: 0 }),
    stub('2026-03-22', { otherPayCents: 2500, reimbursementCents: 6000 }), stub('2026-03-23', { reimbursementCents: 1 }), stub('2026-03-24', { otherPayCents: 6000 }),
    stub('2026-03-25', { reimbursementCents: 0 })], ['netCents']);
  next.stubs[3]!.uncertain = ['reimbursementCents'];
  profileReader.next = next;
  const body = (await read({ kind: 'pay_stub', pages: [PAGE] })).json();
  assert.deepEqual(body.stubs.map((s: { draft: { otherPayCents: number | null; reimbursementCents: number | null } }) => [s.draft.otherPayCents, s.draft.reimbursementCents]),
    [[6000, 6000], [6000, 0], [2500, null], [null, null], [6000, null], [null, 0]]);
  // a reimbursement dropped for being above other pay is flagged for the owner to fill in
  assert.deepEqual(body.stubs.map((s: { uncertain: string[] }) => s.uncertain), [['netCents'], ['netCents'], ['netCents', 'reimbursementCents'], ['reimbursementCents'], ['netCents'], ['netCents']]);
  assert.equal(body.draft.reimbursementCents, 6000, 'the first stub, as older apps read it');
  assert.ok(ProfileReadResult.parse(body));
});

test('an offer read keeps pay days only when they fit the schedule it read', async () => {
  const { read, profileReader } = setup();
  const days = async (more: object) => {
    profileReader.next = { kind: 'offer', model: 'm', uncertain: [], draft: ProfileDrafts.offer.parse({ employer: 'SYNTHETIC EMPLOYER', ...more }) };
    return (await read({ kind: 'offer', pages: [PAGE] })).json().draft.payDays;
  };
  assert.deepEqual([await days({ paySchedule: 'semimonthly', payDays: [15, 31] }), await days({ paySchedule: 'monthly', payDays: [31] })], [[15, 31], [31]]);
  assert.deepEqual([await days({ paySchedule: 'monthly', payDays: [15, 31] }), await days({ paySchedule: 'biweekly', payDays: [15] }), await days({ payDays: [15, 31] }), await days({ paySchedule: 'semimonthly', payDays: [15, 15] })],
    [null, null, null, null]);
});

test('the state total for older apps respects the draft limit without losing printed lines', async () => {
  const stubs = [0, 1].map((withheldCents) => ({ state: 'XB', stateCents: 2,
    states: [{ state: 'XA', withheldCents: MAX_AMOUNT_CENTS }, { state: 'XB', withheldCents }] }));
  const { reader } = makeReader(reply([{ type: 'tool_use', name: 'record_pay_stub', input: { stubs } }]));
  const r = await reader.read('pay_stub', [JPEG]);
  assert.ok(r.kind === 'pay_stub');
  assert.deepEqual(r.stubs.map(({ draft: d }) => [d.state, d.stateCents, d.states?.length]), [['XA', MAX_AMOUNT_CENTS, 2], ['XA', null, 2]]);
});

test('the Anthropic reader carries the kind and the pay schedule the model read', async () => {
  const stub = (payDate: string, more: object) => ({ employer: 'SYNTHETIC EMPLOYER', payDate, grossCents: 200000, netCents: 160000, uncertain: [], ...more });
  const { reader } = makeReader(reply([{ type: 'tool_use', name: 'record_pay_stub', input: { stubs: [stub('2026-06-12', { kind: 'bonus', paySchedule: 'biweekly' }),
    stub('2026-06-26', { kind: 'weird', paySchedule: 'fortnightly' }), stub('2026-07-10', {})] } }]));
  const r = await reader.read('pay_stub', [JPEG]);
  assert.ok(r.kind === 'pay_stub');
  assert.deepEqual(r.stubs.map((s) => [s.draft.kind, s.draft.paySchedule]), [['bonus', 'biweekly'], [null, null], [null, null]]);
  const offer = await makeReader(reply([{ type: 'tool_use', name: 'record_offer', input: { employer: 'SYNTHETIC EMPLOYER', paySchedule: 'semimonthly', payDays: [15, 31], grants: [] } }])).reader.read('offer', [JPEG]);
  assert.ok(offer.kind === 'offer');
  assert.deepEqual([offer.draft.paySchedule, offer.draft.payDays], ['semimonthly', [15, 31]]);
});

test('a pay stub read marks the stubs already saved, by pay date, gross and net, whatever the job', async () => {
  const { read, profileReader, deps } = setup();
  const app = buildApp(deps);
  await app.inject({ method: 'POST', url: '/v1/pay-stubs', headers: { ...AUTH, 'idempotency-key': 'saved' }, payload: { payDate: '2026-06-26', grossCents: 210000, federalCents: 42000, netCents: 168000 } });
  profileReader.next = stubRead([{ payDate: '2026-06-12', grossCents: 200000, netCents: 160000 }, { payDate: '2026-06-26', grossCents: 210000, netCents: 168000 },
    { payDate: '2026-06-26', grossCents: 210000, netCents: 167999 }]);
  assert.deepEqual((await read({ kind: 'pay_stub', pages: [PAGE] })).json().stubs.map((s: { saved: boolean }) => s.saved), [false, true, false]);
});

test('the Anthropic reader keeps every pay stub in order, drops a malformed one, and asks for each stub once', async () => {
  let text = '';
  const stub = (payDate: string) => ({ employer: 'SYNTHETIC EMPLOYER', payDate, grossCents: 200000, netCents: 160000, uncertain: [] });
  const { reader } = makeReader(async (_url, init) => {
    text = (JSON.parse(String(init!.body)) as { messages: { content: { text?: string }[] }[] }).messages[0]!.content.at(-1)!.text!;
    return reply([{ type: 'tool_use', name: 'record_pay_stub', input: { stubs: [stub('2026-06-12'), 'junk', stub('2026-06-26'), stub('2026-07-10')] } }])();
  });
  const r = await reader.read('pay_stub', [JPEG, JPEG, JPEG]);
  assert.ok(r.kind === 'pay_stub');
  assert.deepEqual(r.stubs.map((s) => s.draft.payDate), ['2026-06-12', '2026-06-26', '2026-07-10']);
  assert.equal(r.draft.payDate, '2026-06-12');
  assert.match(text, /several pay stubs: put each in stubs, in page order, once each \(a stub over two pages is one entry\)/);
  const none = makeReader(reply([{ type: 'tool_use', name: 'record_pay_stub', input: { stubs: ['junk'] } }])).reader;
  await assert.rejects(none.read('pay_stub', [JPEG]), (e) => (e as ReaderError).code === 'INVALID_OUTPUT');
});

test('a null content block does not hide a valid tool call or turn unreadable pages into a transport error', async () => {
  const offer = { type: 'tool_use', name: 'record_offer', input: { employer: 'Synthetic Quill' } };
  const result = await makeReader(reply([null, offer])).reader.read('offer', [JPEG]);
  assert.ok(result.kind === 'offer' && result.draft.employer === 'Synthetic Quill');
  await assert.rejects(makeReader(reply([null])).reader.read('offer', [JPEG]), { code: 'INVALID_OUTPUT' });
});

test('no tool call, the wrong tool or a non-object input is INVALID_OUTPUT; credit errors keep their code', async () => {
  const code = async (f: typeof fetch) => { try { await makeReader(f).reader.read('pay_stub', [JPEG]); } catch (e) { return (e as ReaderError).code; } };
  assert.equal(await code(reply([{ type: 'text', text: 'no' }])), 'INVALID_OUTPUT');
  assert.equal(await code(reply([{ type: 'tool_use', name: 'record_offer', input: {} }])), 'INVALID_OUTPUT');
  assert.equal(await code(reply([{ type: 'tool_use', name: 'record_pay_stub', input: 'x' }])), 'INVALID_OUTPUT');
  // an answer that isn't JSON is a transport fault (502), not an unreadable document (422)
  assert.equal(await code(async () => new Response('<html>', { status: 200 })), 'BAD_REPLY');
  assert.equal(await code(async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400 })), 'AI_CREDITS_EXHAUSTED');
});
