import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp } from '../src/app.ts';
import type { Db } from '../src/db.ts';
import { getJob } from '../src/profile.ts';
import { futurePaychecks, suggestFinalStub } from '../src/tax/paychecks.ts';
import { federalFigures } from '../src/tax/figures.ts';
import { openYears, project, whatIf } from '../src/tax/projection.ts';
import type { ReturnResult } from '../src/tax/types.ts';
import { AUTH, makeTestDeps, seedAccount, seedTxn } from './helpers.ts';

const TODAY = '2026-03-15';
const $ = (dollars: number) => Math.round(dollars * 100);

// Synthetic figures for 2026 only (2027 falls back). XA: flat 4%, exemption 5,000. XB: 2% to 20,000 then 5%, SD 5,000.
const STATE_FILE = {
  2026: {
    XA: { model: 'flat', rate: 0.04, exemptionCents: $(5_000), dependentExemptionCents: $(1_000), source: 'synthetic XA' },
    XB: { model: 'progressive_ratio', brackets: [[$(20_000), 0.02], [null, 0.05]], standardDeductionCents: $(5_000), exemptionCreditCents: 0,
      movingExpenses: true, supplementalRate: 0.05, source: 'synthetic XB' },
  },
};

async function setup() {
  const { deps } = makeTestDeps();
  const file = join(tmpdir(), `hermes-state-${process.pid}-${Math.random()}.json`);
  writeFileSync(file, JSON.stringify(STATE_FILE));
  deps.config.stateTaxFile = file;
  const app = buildApp(deps);
  let n = 0;
  const send = async (method: 'POST' | 'PUT' | 'PATCH', url: string, payload: object) => {
    const r = await app.inject({ method, url, headers: { ...AUTH, 'idempotency-key': `k${(n += 1)}` }, payload });
    assert.ok(r.statusCode < 300, `${url} ${r.body}`);
    return r.json();
  };
  await send('PUT', '/v1/profile', { state: 'XA', filingStatus: 'single', claimedAsDependent: false, fullTimeStudent: false });
  return { deps, db: deps.db, send };
}

/** A current job paid $2,000 every two weeks (10% federal, 4% state withheld) through 2026-06-26, with five 2026 stubs to date. */
async function currentJob(send: Awaited<ReturnType<typeof setup>>['send'], state: string | null = 'XA') {
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', startDate: '2025-01-01', endDate: '2026-06-26' });
  for (const payDate of ['2026-01-09', '2026-01-23', '2026-02-06', '2026-02-20', '2026-03-06']) {
    await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate, grossCents: $(2_000), federalCents: $(200), stateCents: $(80), netCents: $(1_720), state });
  }
  return job.id as string;
}

const ret = (p: { returns: ReturnResult[] }, j: string) => p.returns.find((r) => r.jurisdiction === j)!;
const line = (r: ReturnResult, key: string) => r.lines.find((l) => l.key === key)?.cents;

let seq = 0;
function security(db: Db, id: string, ticker: string) {
  db.prepare("INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES (?, ?, ?, 'etf', 0, 'x')").run(id, `Synthetic ${id}`, ticker);
}
function buy(db: Db, account: string, sec: string, date: string, quantity: number, costCents: number) {
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, ?, ?, ?, 'buy', 'buy', ?, ?, 'x')")
    .run(`b${(seq += 1)}`, account, sec, date, quantity, costCents);
}
// the subtype word is on the personal-data denylist
const PAYOUT = 'dividend';
function payout(db: Db, account: string, sec: string, date: string, cents: number) {
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, ?, ?, ?, 'cash', ?, 0, ?, 'x')")
    .run(`d${(seq += 1)}`, account, sec, date, PAYOUT, -cents);
}
function holding(db: Db, account: string, sec: string, quantity: number, priceCents: number, basisCents: number) {
  db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price_cents, value_cents, cost_basis_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'x')")
    .run(account, sec, quantity, priceCents, Math.round(quantity * priceCents), basisCents);
}

test("this year = stubs to date + future paychecks through each job's end", async () => {
  const { deps, db, send } = await setup();
  const jobId = await currentJob(send);
  // a 5,000 carryover on the prior return, total only: 3,000 used this year, 2,000 left
  await send('PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal', capitalLossCarryoverCents: $(5_000), totalTaxCents: $(500), agiCents: $(20_000) });

  const job = getJob(db, jobId, TODAY)!;
  const pay = futurePaychecks(job, job.stubs, 2026, TODAY, {
    figures: federalFigures(2026).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null,
  });
  // every 14 days after the last stub (03-06) through the job's end (06-26), at the latest gross and the recent withholding rates
  assert.deepEqual(pay.map((p) => p.date), ['2026-03-20', '2026-04-03', '2026-04-17', '2026-05-01', '2026-05-15', '2026-05-29', '2026-06-12', '2026-06-26']);
  assert.ok(pay.every((p) => p.grossCents === $(2_000) && p.federalCents === $(200) && p.states[0]!.withheldCents === $(80) && p.states[0]!.state === 'XA' && p.estimated));

  const p = project(deps, 2026, TODAY);
  assert.deepEqual([p.year, p.asOf, p.openYears, p.figures], [2026, TODAY, [2025, 2026, 2027], { federalYear: 2026, fallback: false }]);
  assert.deepEqual(p.returns.map((r) => r.jurisdiction), ['federal', 'XA']);
  const fed = ret(p, 'federal');
  // 13 checks × 2,000 = 26,000 wages − 3,000 loss = 23,000 AGI − 16,100 = 6,900 × 10% = 690; withheld 13 × 200 = 2,600
  assert.equal(line(fed, 'wages'), $(26_000));
  assert.equal(line(fed, 'longTermNet'), -$(5_000));
  assert.equal(line(fed, 'capitalGain'), -$(3_000));
  assert.equal(fed.taxCents, $(690));
  assert.equal(fed.withheldCents, $(2_600));
  assert.equal(fed.balanceCents, $(1_910));
  // under 1,000 of tax can't be penalized, whatever the prior return's 500 says
  assert.equal(line(fed, 'safeHarbor'), 0);
  // XA: 26,000 − 3,000 − 5,000 exemption = 18,000 × 4% = 720; withheld 13 × 80 = 1,040
  const xa = ret(p, 'XA');
  assert.equal(line(xa, 'stateIncome'), $(23_000));
  assert.equal(xa.taxCents, $(720));
  assert.equal(xa.balanceCents, $(320));
  for (const a of ['Prior-year carryover total treated as long-term', 'No tuition entered: education credit not counted', 'No student loan interest entered',
    `Bank interest: what the bank feed marks as interest through ${TODAY}`, 'No 401(k) contributions entered for 2026']) assert.ok(p.assumptions.includes(a), a);
  assert.ok(p.assumptions.some((a) => a.startsWith('SYNTHETIC EMPLOYER: paid every two weeks; future checks at the usual pay of the last 3 regular stubs, for work through 2026-06-26')), p.assumptions.join('\n'));
  assert.deepEqual([p.waysToSave.map((a) => a.kind), p.headsUp], [['roth_room', 'education_credit'], []]);
  // estimated lines say so on the line
  const wages = fed.lines.find((l) => l.key === 'wages')!;
  assert.deepEqual([wages.source, wages.assumption], ['pay stubs and projected paychecks', 'Includes pay on 8 projected paychecks (estimated)']);
  assert.equal(fed.lines.find((l) => l.key === 'withheld')!.assumption, 'Includes withholding on 8 projected paychecks (estimated)');
  const xaWithheld = xa.lines.find((l) => l.key === 'withheld')!;
  assert.deepEqual([xaWithheld.source, xaWithheld.assumption], ['pay stubs and projected paychecks', 'Includes withholding on projected paychecks (estimated)']);
});

test('combined balance sums the returns', async () => {
  const { deps, send } = await setup();
  await currentJob(send);
  const p = project(deps, 2026, TODAY);
  assert.equal(p.returns.length, 2);
  assert.equal(p.combinedBalanceCents, p.returns.reduce((s, r) => s + r.balanceCents, 0));
  assert.equal(p.combinedBalanceCents, $(1_610 + 200));
});

test('next year uses the scenario (move date splits residency; relocation overrides the job\'s; bonus; 401k lowers federal wages; roth room)', async () => {
  const { deps, send } = await setup();
  await currentJob(send);
  await send('PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal', capitalLossCarryoverCents: $(5_000) });
  await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'accepted', startDate: '2027-03-01', baseCents: $(26_000), relocationCents: $(5_000), bonusTargetPct: 10 });
  await send('PUT', '/v1/tax/scenario/2027', { moveDate: '2027-03-01', moveTo: 'XB', relocationCents: $(3_000), bonusCents: $(2_000), k401Cents: $(1_000), rothCents: $(7_000) });

  const p = project(deps, 2027, TODAY);
  assert.deepEqual(p.returns.map((r) => r.jurisdiction), ['federal', 'XA', 'XB']);
  assert.deepEqual(p.figures, { federalYear: 2027, fallback: false });
  const fed = ret(p, 'federal');
  // 21 checks of 26,000 / 26 = 1,000 from 03-15 every 14 days through 12-20, + 3,000 relocation + 2,000 bonus = 26,000; − 1,000 401(k)
  assert.equal(line(fed, 'wages'), $(25_000));
  // the relocation and bonus are withheld at 22% federal and XB's 5% supplemental rate
  const job = getJob(deps.db, deps.db.prepare("SELECT id FROM jobs WHERE status = 'accepted'").pluck().get() as string, TODAY)!;
  const pay = futurePaychecks(job, [], 2027, TODAY, {
    figures: federalFigures(2027).figures, scenario: { year: 2027, moveDate: '2027-03-01', moveTo: 'XB', relocationCents: $(3_000), bonusCents: $(2_000), k401Cents: null, rothCents: null, updatedAt: null },
    stateOn: (d) => (d < '2027-03-01' ? 'XA' : 'XB'), stateTax: () => 0, stateSupplementalRate: (c) => (c === 'XB' ? 0.05 : null),
  });
  assert.equal(pay.filter((c) => c.grossCents === $(1_000)).length, 21);
  assert.deepEqual(pay.filter((c) => c.grossCents !== $(1_000)).map((c) => [c.date, c.grossCents, c.federalCents, c.states[0]!.withheldCents, c.states[0]!.state]),
    [['2027-03-01', $(3_000), $(660), $(150), 'XB'], ['2027-12-15', $(2_000), $(440), $(100), 'XB']]);
  // all pay came after the move: XA taxes nothing, XB everything; carryover is what the 2026 projection left (5,000 − 3,000)
  assert.equal(line(ret(p, 'XA'), 'stateIncome'), 0);
  assert.equal(line(ret(p, 'XB'), 'stateIncome'), line(ret(p, 'XB'), 'totalIncome'));
  assert.equal(line(fed, 'longTermNet'), -$(2_000));
  for (const a of ['Scenario: moving to XB on 2027-03-01', 'State follows the federal adjustments (401(k), student loan interest)', '2026 XA figures used for 2027 until published', '2026 XB figures used for 2027 until published',
    'Capital loss carryover from the 2026 projection (its assumptions apply)', 'Safe harbor uses the 2026 projected tax until its return is filed', 'Student and dependent status: assumes the same as this year']) assert.ok(p.assumptions.includes(a), a);
  assert.ok(p.assumptions.some((a) => a.includes('Estimated withholding')), p.assumptions.join('\n'));
  // Roth contributions don't change the tax
  assert.equal(project(deps, 2027, TODAY, { scenario: { rothCents: 0 } }).combinedBalanceCents, p.combinedBalanceCents);
  // without the 401(k), wages are 1,000 higher
  assert.equal(line(ret(project(deps, 2027, TODAY, { scenario: { k401Cents: 0 } }), 'federal'), 'wages'), $(26_000));
});

test('jurisdictions come from stub states, profile state and the scenario', async () => {
  const { deps, send } = await setup();
  const jobId = await currentJob(send, 'XC');
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-07', grossCents: $(100), netCents: $(100), state: null });
  await send('PUT', '/v1/tax/scenario/2027', { moveDate: '2027-06-01', moveTo: 'XB' });
  const now = project(deps, 2026, TODAY);
  assert.deepEqual(now.returns.map((r) => r.jurisdiction), ['federal', 'XA', 'XC']);
  // a state the file lacks is "not supported", never a silent 0
  assert.deepEqual([ret(now, 'XC').supported, ret(now, 'XC').lines.map((l) => l.key)], [false, ['unsupported']]);
  assert.ok(now.assumptions.includes('Pay stub state not recorded; counted as XA'));
  // this year ignores next year's scenario; its own move counts, its pay inputs don't (and it says so)
  assert.ok(!now.returns.some((r) => r.jurisdiction === 'XB'));
  const moved = project(deps, 2026, TODAY, { scenario: { moveTo: 'XB', moveDate: '2026-06-01', bonusCents: $(1_000) } });
  assert.ok(moved.returns.some((r) => r.jurisdiction === 'XB'));
  assert.ok(moved.assumptions.includes('Scenario pay and contribution inputs apply to next year only: ignored for 2026'));
  assert.deepEqual(project(deps, 2027, TODAY).returns.map((r) => r.jurisdiction), ['federal', 'XA', 'XB']);
});

test('what-if sale shows short/long split and delta', async () => {
  const { deps, db, send } = await setup();
  await currentJob(send);
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  seedAccount(db, { id: 'roth', type: 'investment', subtype: 'roth' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-01-02', 10, $(1_000));
  buy(db, 'brk', 'sx', '2025-12-01', 10, $(1_500));
  holding(db, 'brk', 'sx', 20, $(200), $(2_500));
  payout(db, 'brk', 'sx', '2026-02-01', $(100));
  payout(db, 'roth', 'sx', '2026-02-01', $(999));

  const r = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 15 }] });
  assert.equal(r.blocked, null);
  // FIFO: all 10 of the first lot (long), 5 of the second (short), at today's 200
  assert.deepEqual(r.sales.map((s) => [s.date, s.quantity, s.proceedsCents, s.costCents, s.term, s.washDisallowedCents, s.taxable]),
    [[TODAY, 10, $(2_000), $(1_000), 'long', 0, true], [TODAY, 5, $(1_000), $(750), 'short', 0, true]]);
  const before = ret(r.before, 'federal'), after = ret(r.after, 'federal');
  // only the taxable account's payout counts
  assert.equal(line(before, 'ordinaryDividends'), $(100));
  assert.ok(r.before.assumptions.includes('Dividends counted as ordinary unless the broker marks them qualified'));
  assert.ok(r.before.assumptions.includes(`Dividends after ${TODAY} not projected`));
  const repeated = ret(project(deps, 2027, TODAY), 'federal').lines.find((l) => l.key === 'ordinaryDividends')!;
  assert.deepEqual([repeated.cents, repeated.assumption], [$(100), `Next year's dividends = this year's so far ($100.00 through ${TODAY})`]);
  assert.deepEqual([line(after, 'shortTermNet'), line(after, 'longTermNet')], [$(250), $(1_000)]);
  // federal: 250 short at 10% = 25 (the long 1,000 falls in the 0% band); XA: 1,250 × 4% = 50
  assert.equal(after.taxCents - before.taxCents, $(25));
  assert.equal(ret(r.after, 'XA').taxCents - ret(r.before, 'XA').taxCents, $(50));
  assert.equal(r.deltaCents, -$(75));
  assert.equal(r.after.combinedBalanceCents - r.before.combinedBalanceCents, r.deltaCents);
  // extra withholding moves the balance by the same amount
  const extra = whatIf(deps, 2026, TODAY, { extraWithholdingCents: $(300) });
  assert.equal(extra.deltaCents, $(300));
  assert.match(ret(extra.after, 'federal').lines.find((l) => l.key === 'withheld')!.assumption ?? '', /Includes \$300\.00 extra withholding \(what-if\)/);
});

test('a proposed sale rounds proceeds once across fractional lots', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  for (const day of ['2024-02-29', '2025-03-15']) buy(db, 'brk', 'sx', day, 0.5, 40);
  holding(db, 'brk', 'sx', 1, 101, 80);
  const part = { accountId: 'brk', securityId: 'sx', quantity: 0.5 };
  for (const sell of [[{ ...part, quantity: 1 }], [part, part]]) {
    const { sales } = whatIf(deps, 2026, TODAY, { sell });
    assert.deepEqual(sales.map((s) => [s.term, s.proceedsCents]), [['long', 51], ['short', 50]]);
  }
});

test('a proposed sale of 0.30 and 0.35 shares rounds the half-cent on 0.65 shares up', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNQ');
  buy(db, 'brk', 'sx', '2024-03-01', 0.3, 3000);
  buy(db, 'brk', 'sx', '2025-03-01', 0.35, 3500);
  holding(db, 'brk', 'sx', 0.65, 10010, 6500);
  const sell = (quantity: number) => ({ accountId: 'brk', securityId: 'sx', quantity });
  for (const order of [[sell(0.65)], [sell(0.3), sell(0.35)]]) {
    const { sales } = whatIf(deps, 2026, TODAY, { sell: order });
    assert.deepEqual(sales.map((s) => s.proceedsCents), [3003, 3504]);
  }
});

test('splitting a proposed sale of one lot keeps its cumulative cost and gain', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNQ');
  buy(db, 'brk', 'sx', '2025-03-01', 1, 10001);
  holding(db, 'brk', 'sx', 1, 10001, 10001);
  const part = { accountId: 'brk', securityId: 'sx', quantity: 0.25 };
  for (const sell of [[{ ...part, quantity: 0.5 }], [part, part]]) {
    const { sales } = whatIf(deps, 2026, TODAY, { sell });
    assert.equal(sales.reduce((n, s) => n + s.costCents, 0), 5001);
    assert.ok(sales.every((s) => s.proceedsCents === s.costCents));
  }
});

test('splitting a proposed sale cannot spend replacement shares on a rounding loss', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNQ');
  buy(db, 'brk', 'sx', '2025-06-01', 1, 10001);
  buy(db, 'brk', 'sx', '2025-07-01', 1, 15000);
  buy(db, 'brk', 'sx', '2026-03-01', 0.5, 5000);
  holding(db, 'brk', 'sx', 2.5, 10002, 30001);
  for (const quantities of [[2], [0.25, 0.25, 1.5]]) {
    const sell = quantities.map((quantity) => ({ accountId: 'brk', securityId: 'sx', quantity }));
    const { after, sales, blocked } = whatIf(deps, 2026, TODAY, { sell });
    assert.equal(blocked, null);
    assert.equal(line(ret(after, 'federal'), 'shortTermNet'), -2498);
    assert.deepEqual(sales.filter((s) => s.washDisallowedCents).map((s) => [s.acquiredOn, s.washDisallowedCents]), [['2025-07-01', 2499]]);
  }
});

test('a proposed sale rounds the disallowed loss across all parts of a losing lot', async () => {
  for (const [quantity, cost, price, replacement, expected] of [
    [1, 15002, 10001, 0.5, 2501],
    [2 / 3, 10003, 15000, 1 / 3, 2],
    [2 / 3, 10002, 15000, 0.5, 2],
  ] as const) {
    const { deps, db } = await setup();
    seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
    security(db, 'sx', 'SYNQ');
    buy(db, 'brk', 'sx', '2025-06-01', quantity, cost);
    buy(db, 'brk', 'sx', '2026-03-01', replacement, 5000);
    holding(db, 'brk', 'sx', quantity + replacement, price, cost + 5000);
    const half = { accountId: 'brk', securityId: 'sx', quantity: quantity / 2 };
    const { sales } = whatIf(deps, 2026, TODAY, { sell: [half, half] });
    assert.equal(sales.length, 2);
    assert.equal(sales.reduce((n, s) => n + s.washDisallowedCents, 0), expected);
    assert.ok(sales.every((s) => s.washDisallowedCents <= s.costCents - s.proceedsCents));
  }
});

test('a proposed sale in two parts rounds a half-cent wash loss up', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNQ');
  buy(db, 'brk', 'sx', '2025-06-01', 0.8, 9204);
  buy(db, 'brk', 'sx', '2026-03-01', 0.3, 3000);
  holding(db, 'brk', 'sx', 1.1, 10000, 12204);
  const sell = [0.3, 0.5].map((quantity) => ({ accountId: 'brk', securityId: 'sx', quantity }));
  const { sales } = whatIf(deps, 2026, TODAY, { sell });
  // 3/8 of the 1,204-cent loss is 451.5 cents.
  assert.equal(sales.reduce((n, s) => n + s.washDisallowedCents, 0), 452);
});

test('selling half a fractional lot at its purchase price rounds cost and proceeds to the same cent', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNQ');
  buy(db, 'brk', 'sx', '2025-03-01', 340.003, 1700015);
  holding(db, 'brk', 'sx', 340.003, 5000, 1700015);
  const { sales } = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 170.0015 }] });
  assert.deepEqual(sales.map((s) => [s.costCents, s.proceedsCents]), [[850008, 850008]]);
});

test('proposed proceeds just below a half-cent stay below it after scaling', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNQ');
  buy(db, 'brk', 'sx', '2025-03-01', 10000.475004999, 50012375);
  holding(db, 'brk', 'sx', 10000.475004999, 5001, 50012375);
  const { sales } = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 10000.475004999 }] });
  assert.deepEqual(sales.map((s) => s.proceedsCents), [50012375]);
});

test('what-if over an unverified lot is blocked', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-12-01', 10, $(1_500));
  // 20 held but only 10 bought in the history: 10 shares before it, date and cost unknown
  holding(db, 'brk', 'sx', 20, $(200), $(2_500));
  const r = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 5 }] });
  assert.match(r.blocked ?? '', /before the transaction history/);
  assert.deepEqual([r.after, r.deltaCents, r.sales], [r.before, 0, []]);
});

test('open years switch on Apr 15', () => {
  assert.deepEqual(openYears('2026-01-01'), [2025, 2026, 2027]);
  assert.deepEqual(openYears('2026-04-15'), [2025, 2026, 2027]);
  assert.deepEqual(openYears('2026-04-16'), [2026, 2027]);
  assert.deepEqual(openYears('2026-12-31'), [2026, 2027]);
  // 2028-04-15 is a Saturday and the 17th the observed holiday: 2027 stays open through Tuesday the 18th
  assert.deepEqual([openYears('2028-04-18'), openYears('2028-04-19')], [[2027, 2028, 2029], [2028, 2029]]);
});

test('empty year', () => {
  const { deps } = makeTestDeps();
  assert.throws(() => project(deps, 2028, TODAY), /year: at most next year/);
  const p = project(deps, 2030, '2029-03-15');
  assert.deepEqual(p.returns.map((r) => [r.jurisdiction, r.taxCents, r.withheldCents, r.balanceCents]), [['federal', 0, 0, 0]]);
  assert.equal(p.combinedBalanceCents, 0);
  assert.deepEqual(p.figures, { federalYear: 2027, fallback: true });
  for (const a of ['No pay stubs or jobs paying in 2030: no wages counted', 'No home state in the profile: no resident state return; pay is taxed only where it was earned',
    'No filing status in the profile: single assumed', '2027 federal figures used for 2030 until published']) assert.ok(p.assumptions.includes(a), a);
});

test("another state's tax on resident pay earned there is credited", async () => {
  const { deps, send } = await setup();
  await currentJob(send, 'XB');
  const p = project(deps, 2026, TODAY);
  // XB taxes the 26,000 earned there: 21,000 after SD → 2% of 20,000 + 5% of 1,000 = 450
  assert.equal(ret(p, 'XB').taxCents, $(450));
  // XA taxes it too as the home state (21,000 × 4% = 840) and credits XB's 450 on it
  assert.equal(line(ret(p, 'XA'), 'otherStateCredit'), $(450));
  assert.equal(ret(p, 'XA').taxCents, $(390));
});

test('a proposed loss sale is washed by a buy in the 30 days before, in any account', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  seedAccount(db, { id: 'roth', type: 'investment', subtype: 'roth' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-06-01', 10, $(1_500));
  buy(db, 'roth', 'sx', '2026-03-01', 5, $(500));
  holding(db, 'brk', 'sx', 10, $(100), $(1_500));
  holding(db, 'roth', 'sx', 5, $(100), $(500));
  const r = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 10 }] });
  // a 500 loss on 10 shares; the 5 bought in the Roth replace half of them
  assert.deepEqual(r.sales.map((s) => [s.proceedsCents, s.costCents, s.term, s.washDisallowedCents]), [[$(1_000), $(1_500), 'short', $(250)]]);
  assert.equal(line(ret(r.after, 'federal'), 'shortTermNet'), -$(250));
});

test('a bonus stub sets neither the schedule nor the usual pay', async () => {
  const { db, send } = await setup();
  const jobId = await currentJob(send);
  // a bonus run 3 days after the last regular stub
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-09', grossCents: $(5_000), federalCents: $(1_100), stateCents: $(200), netCents: $(3_700), state: 'XA', kind: 'bonus' });
  const job = getJob(db, jobId, TODAY)!;
  const pay = futurePaychecks(job, job.stubs, 2026, TODAY, {
    figures: federalFigures(2026).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null,
  });
  // still every 14 days from 03-06, at the usual pay of the regular stubs
  assert.deepEqual(pay.map((p) => p.date), ['2026-03-20', '2026-04-03', '2026-04-17', '2026-05-01', '2026-05-15', '2026-05-29', '2026-06-12', '2026-06-26']);
  assert.ok(pay.every((p) => p.grossCents === $(2_000)));
});

test('a loss limit in a move year stays on the sale date: the new state taxes no phantom income', async () => {
  const { deps, db, send } = await setup();
  await send('PUT', '/v1/tax/scenario/2027', { moveDate: '2027-03-01', moveTo: 'XB' });
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-06-01', 100, $(15_000));
  holding(db, 'brk', 'sx', 100, $(50), $(15_000));
  // sold Jan 1 2027 while in XA: a 10,000 loss, 3,000 of it allowed
  const r = whatIf(deps, 2027, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 100 }] });
  assert.equal(line(ret(r.after, 'federal'), 'capitalGain'), -$(3_000));
  assert.equal(line(ret(r.after, 'XA'), 'stateIncome'), -$(3_000));
  assert.equal(line(ret(r.after, 'XB'), 'stateIncome'), 0);
  assert.ok(r.after.assumptions.includes('Sale counted on Jan 1 of 2027 for the holding period'));
});

function sellRow(db: Db, account: string, sec: string, date: string, quantity: number, proceedsCents: number) {
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, ?, ?, ?, 'sell', 'sell', ?, ?, 'x')")
    .run(`s${(seq += 1)}`, account, sec, date, -quantity, -proceedsCents);
}
function cashRow(db: Db, account: string, subtype: string, date: string, cents: number) {
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, ?, NULL, ?, 'cash', ?, 0, ?, 'x')")
    .run(`c${(seq += 1)}`, account, date, subtype, -cents);
}
const finite = (p: { combinedBalanceCents: number; returns: ReturnResult[] }) =>
  Number.isFinite(p.combinedBalanceCents) && p.returns.every((r) => [r.taxCents, r.balanceCents, ...r.lines.map((l) => l.cents)].every(Number.isFinite));

test('a break-even sale after the last gain never turns the state tax into NaN', async () => {
  const { deps, db, send } = await setup();
  await currentJob(send);
  await send('PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal', capitalLossCarryoverLongCents: $(500) });
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-01-02', 10, $(1_000));
  sellRow(db, 'brk', 'sx', '2026-02-01', 10, $(2_000));
  // 5 more sold than the history bought: cost unknown, no gain, after the gain
  sellRow(db, 'brk', 'sx', '2026-02-10', 5, $(700));
  const p = project(deps, 2026, TODAY);
  assert.ok(finite(p), JSON.stringify(p.returns));
  assert.doesNotMatch(JSON.stringify(p), /"(cents|taxCents|balanceCents|combinedBalanceCents)":null/);
});

test("this year's stored move counts once the year has started", async () => {
  const { deps, send } = await setup();
  await currentJob(send);
  await send('PUT', '/v1/tax/scenario/2027', { moveDate: '2027-07-01', moveTo: 'XB', bonusCents: $(1_000) });
  const inYear = project(deps, 2027, '2027-03-15');
  assert.deepEqual(inYear.returns.map((r) => r.jurisdiction), ['federal', 'XA', 'XB']);
  assert.ok(inYear.assumptions.includes('Scenario: moving to XB on 2027-07-01'));
  assert.ok(inYear.assumptions.includes('Scenario pay and contribution inputs apply to next year only: ignored for 2027'));
  // and stays while the year is still open
  assert.ok(project(deps, 2027, '2028-02-01').returns.some((r) => r.jurisdiction === 'XB'));
});

test('a state with no figures is left out of the total and marks the projection incomplete', async () => {
  const { deps, send } = await setup();
  await currentJob(send, 'XC');
  const p = project(deps, 2026, TODAY);
  const xc = ret(p, 'XC');
  assert.deepEqual([xc.supported, xc.balanceCents, xc.withheldCents > 0, p.complete], [false, 0, true, false]);
  assert.equal(p.combinedBalanceCents, ret(p, 'federal').balanceCents + ret(p, 'XA').balanceCents);
  assert.ok(p.assumptions.includes("XC not supported: its tax isn't in the total"));
  assert.equal(project(deps, 2026, TODAY).complete, false);
  await send('PUT', '/v1/profile', { state: 'XA' });
  const ok = await setup();
  await currentJob(ok.send);
  assert.equal(project(ok.deps, 2026, TODAY).complete, true);
});

test('state income follows the federal adjustments: student loan interest too', async () => {
  const { deps, send } = await setup();
  await currentJob(send);
  await send('PUT', '/v1/tax/inputs/2026', { studentLoanInterestCents: $(2_500) });
  const p = project(deps, 2026, TODAY);
  // 26,000 wages − 2,500 = 23,500 federal AGI and XA income
  assert.equal(line(ret(p, 'federal'), 'agi'), $(23_500));
  assert.equal(line(ret(p, 'XA'), 'stateIncome'), $(23_500));
  assert.ok(p.assumptions.includes('State follows the federal adjustments (401(k), student loan interest)'));
});

test('pre-tax 401(k) lowers estimated withholding; the 401(k) saving is the drop in tax, not in the balance', async () => {
  const { deps, send } = await setup();
  await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'accepted', startDate: '2027-01-01', baseCents: $(104_000) });
  const withheld = (k401Cents: number) => ret(project(deps, 2027, TODAY, { scenario: { k401Cents } }), 'federal').withheldCents;
  assert.ok(withheld($(24_500)) < withheld(0), `${withheld($(24_500))} ${withheld(0)}`);
  await send('PUT', '/v1/tax/scenario/2027', { k401Cents: $(1_000) });
  const p = project(deps, 2027, TODAY);
  const k = p.waysToSave.find((a) => a.kind === 'k401_room')!;
  const full = project(deps, 2027, TODAY, { scenario: { k401Cents: federalFigures(2027).figures.k401Limit } });
  const tax = (x: { returns: ReturnResult[] }) => x.returns.reduce((a, r) => a + r.withheldCents - r.balanceCents, 0);
  assert.equal(k.savingsCents, tax(p) - tax(full));
});

test('proposed sales are planned as one set: a partly sold recent lot, split entries, bought-and-sold buys, holdingKey, longTermOn', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  seedAccount(db, { id: 'other', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-06-01', 10, $(1_500));
  buy(db, 'brk', 'sx', '2026-03-05', 10, $(1_000));
  holding(db, 'brk', 'sx', 20, $(100), $(2_500));
  // FIFO 15: all of the $150 lot (a $500 loss), 5 of the recent one; its other 5 shares, still held, replace 5 of the 10
  const one = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 15 }] });
  assert.deepEqual(one.sales.map((s) => [s.quantity, s.costCents, s.washDisallowedCents, s.term, s.longTermOn]),
    [[10, $(1_500), $(250), 'short', '2026-06-02'], [5, $(500), 0, 'short', '2027-03-06']]);
  // the same 15 as two entries: the same sales
  const two = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 10 }, { accountId: 'brk', securityId: 'sx', quantity: 5 }] });
  assert.deepEqual(two.sales, one.sales);
  assert.equal(two.deltaCents, one.deltaCents);
  // all 20: nothing left to replace them
  assert.deepEqual(whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 20 }] }).sales.map((s) => s.washDisallowedCents), [0, 0]);
  // a buy of the same ticker (another security id, lower case) in another account, already sold, still washes 3 shares
  security(db, 'sy', 'syna');
  buy(db, 'other', 'sy', '2026-03-01', 3, $(300));
  sellRow(db, 'other', 'sy', '2026-03-10', 3, $(300));
  const all = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 20 }] });
  assert.deepEqual(all.sales.map((s) => s.washDisallowedCents), [$(150), 0]);
  assert.ok(all.after.assumptions.some((a) => a.startsWith('Shares bought in the 30 days before and already sold count as wash-sale replacements')));
  assert.ok(all.after.assumptions.some((a) => a.includes('at the last synced price')));
});

test('a past wash replacement is not counted again for a proposed sale', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-01-02', 4, $(800));
  sellRow(db, 'brk', 'sx', '2026-02-25', 4, $(400));
  // bought back 4 days later: these 4 already carry that loss
  buy(db, 'brk', 'sx', '2026-03-01', 4, $(400));
  buy(db, 'brk', 'sx', '2025-02-01', 6, $(1_200));
  holding(db, 'brk', 'sx', 10, $(100), $(2_000));
  await setupLotMethod(db, 'brk', 'specific');
  const lots = (await import('../src/tax/lots.ts')).buildLots(db, TODAY).lots;
  const old = lots.find((l) => l.boughtOn === '2025-02-01')!;
  const r = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 6, lotIds: [old.id] }] });
  assert.deepEqual(r.sales.map((s) => [s.quantity, s.washDisallowedCents]), [[6, 0]]);
});

async function setupLotMethod(db: Db, account: string, method: string) {
  db.prepare('UPDATE accounts SET lot_method = ? WHERE id = ?').run(method, account);
}

test('phantom shares, a lot chosen twice and lots chosen on a FIFO account', async () => {
  const { deps, db } = await setup();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-06-01', 2, $(300));
  holding(db, 'brk', 'sx', 1, $(100), $(150));
  const p = project(deps, 2026, TODAY);
  assert.ok(p.assumptions.includes('SYNA: the trade history adds up to more shares than are held, so its lots are unverified'));
  assert.ok(!p.waysToSave.some((a) => a.kind === 'harvest_loss'));
  assert.match(whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 1 }] }).blocked ?? '', /before the transaction history/);

  db.prepare('DELETE FROM holdings').run();
  holding(db, 'brk', 'sx', 2, $(100), $(300));
  const id = db.prepare("SELECT id FROM investment_transactions WHERE type = 'buy'").pluck().get() as string;
  const fifo = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 1, lotIds: [id] }] });
  assert.ok(fifo.after.assumptions.includes('Lots chosen ignored: account matches by FIFO'));
  await setupLotMethod(db, 'brk', 'specific');
  assert.match(whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 2, lotIds: [id, id] }] }).blocked ?? '', /more than once/);
});

test('brokerage interest and capital gain distributions count', async () => {
  const { deps, db, send } = await setup();
  await currentJob(send);
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  seedAccount(db, { id: 'roth', type: 'investment', subtype: 'roth' });
  cashRow(db, 'brk', 'interest', '2026-02-01', $(50));
  cashRow(db, 'brk', 'long-term capital gain', '2026-02-15', $(300));
  cashRow(db, 'brk', 'short-term capital gain', '2026-02-15', $(200));
  cashRow(db, 'roth', 'interest', '2026-02-01', $(999));
  const fed = ret(project(deps, 2026, TODAY), 'federal');
  assert.deepEqual([line(fed, 'interest'), line(fed, 'capitalGainDistributions'), line(fed, 'longTermNet'), line(fed, 'ordinaryDividends')],
    [$(50), $(300), $(300), $(200)]);
  const p = project(deps, 2026, TODAY);
  assert.ok(p.assumptions.includes('Capital gain distributions: long-term counted as long-term gains, short-term as ordinary dividends'));
  // XA taxes all of it: 26,000 + 550
  assert.equal(line(ret(p, 'XA'), 'stateIncome'), $(26_550));
});

test('unassigned stubs, unaccepted offers and earlier pay a stub\'s year-to-date shows', async () => {
  const { deps, send } = await setup();
  await send('POST', '/v1/pay-stubs', { jobId: null, payDate: '2026-02-01', grossCents: $(1_000), netCents: $(1_000), state: 'XA' });
  await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'offered', startDate: '2026-05-01', baseCents: $(104_000) });
  // an ended job with only its final stub: 2,000 this check, 40,000 for the year
  const ended = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'past', startDate: '2025-01-01', endDate: '2026-02-27' });
  await send('POST', '/v1/pay-stubs', { jobId: ended.id, payDate: '2026-02-27', grossCents: $(2_000), federalCents: $(200), netCents: $(1_800), ytdGrossCents: $(40_000), state: 'XA' });
  const p = project(deps, 2026, TODAY);
  assert.equal(line(ret(p, 'federal'), 'wages'), $(40_000));
  assert.equal(ret(p, 'federal').withheldCents, $(200));
  for (const a of ['1 pay stub not assigned to a job: not counted', 'Offers not accepted are not counted: SYNTHETIC EMPLOYER',
    "SYNTHETIC EMPLOYER: $38,000.00 earlier pay not in Hermes (from the stub's year-to-date); its withholding isn't counted"]) assert.ok(p.assumptions.includes(a), a);
});

test('next year: the safe harbor uses this year\'s projected tax after refundable credits without a return', async () => {
  const { deps, send } = await setup();
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', startDate: '2025-01-01' });
  for (const payDate of ['2026-01-09', '2026-01-23', '2026-02-06', '2026-02-20', '2026-03-06']) {
    await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate, grossCents: $(2_000), federalCents: $(200), stateCents: $(80), netCents: $(1_720), state: 'XA' });
  }
  const now = project(deps, 2026, TODAY);
  const next = project(deps, 2027, TODAY);
  const sh = ret(next, 'federal').lines.find((l) => l.key === 'safeHarbor')!;
  const tax = ret(next, 'federal').taxCents;
  assert.ok(tax > $(1_000));
  assert.equal(sh.cents, Math.min(Math.round(0.9 * tax), tax - $(999.99), ret(now, 'federal').taxCents));
  assert.ok(next.assumptions.includes('Safe harbor uses the 2026 projected tax until its return is filed'));
  // this year's refundable education credit comes off the tax next year has to match
  await send('PUT', '/v1/tax/inputs/2026', { tuitionCents: $(4_000), scholarshipsCents: 0 });
  const credited = ret(project(deps, 2026, TODAY), 'federal');
  const after = ret(project(deps, 2027, TODAY), 'federal').lines.find((l) => l.key === 'safeHarbor')!;
  assert.deepEqual([line(credited, 'refundableCredits'), after.cents, after.source], [$(1_000), credited.taxCents - $(1_000), '2026 projection']);
  assert.ok(now.assumptions.includes('Other pre-tax deductions (health insurance, HSA) are not taken off wages'));
});

test('notes: no home state with a move, a scholarship above tuition, a job with no start or stubs, a past-year sale', async () => {
  const { deps, send } = await setup();
  await send('PUT', '/v1/profile', { state: null });
  await send('PUT', '/v1/tax/scenario/2027', { moveDate: '2027-06-01', moveTo: 'XB' });
  assert.ok(project(deps, 2027, TODAY).assumptions.includes('No home state in the profile: no resident state return before the move'));
  await send('PUT', '/v1/profile', { state: 'XA' });
  await send('PUT', '/v1/tax/inputs/2026', { tuitionCents: $(1_000), scholarshipsCents: $(3_000) });
  await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', baseCents: $(26_000) });
  const p = project(deps, 2026, TODAY);
  assert.ok(p.assumptions.includes('Taxable scholarships not included in state income'));
  assert.ok(p.assumptions.some((a) => a.includes(`SYNTHETIC EMPLOYER: no start date or pay stubs, so pay before ${TODAY} isn't counted`)), p.assumptions.join('\n'));
  const past = whatIf(deps, 2025, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 1 }] });
  assert.deepEqual([past.blocked, past.deltaCents], ['2025 is over: a sale now counts in 2026', 0]);
});

test('a move year: income before the move stays with the old state; a partial-overlap credit', async () => {
  const { deps, send } = await setup();
  // XB pay all year while living in XA until Jul 1, then in XB
  await currentJob(send, 'XB');
  await send('PUT', '/v1/tax/scenario/2026', { moveDate: '2026-04-01', moveTo: 'XB' });
  const p = project(deps, 2026, TODAY);
  const xa = ret(p, 'XA'), xb = ret(p, 'XB');
  // the 6 checks through 03-20 were paid while in XA; XA credits XB's tax on that pay only
  assert.equal(line(xa, 'stateIncome'), $(12_000));
  assert.equal(line(xb, 'stateIncome'), $(26_000));
  const credit = line(xa, 'otherStateCredit')!;
  assert.ok(credit > 0 && credit < ret(p, 'XB').taxCents, `${credit}`);
});

test('two resident states share the source state credit down to the last cent', async () => {
  const { deps, send } = await setup();
  const flat = (rate: number) => ({ ...STATE_FILE[2026].XA, rate, exemptionCents: 0 });
  writeFileSync(deps.config.stateTaxFile!, JSON.stringify({ 2026: { XA: flat(0.05), XB: flat(0.05), XC: flat(0.03) } }));
  const jobId = await stubbed(send, { employer: 'Synthetic Wren', status: 'past' }, []);
  for (const payDate of ['2026-01-09', '2026-02-06']) {
    await send('POST', '/v1/pay-stubs', { jobId, payDate, grossCents: 100010, netCents: 100010, state: 'XC' });
  }
  await send('PUT', '/v1/tax/scenario/2026', { moveDate: '2026-02-01', moveTo: 'XB' });
  const p = project(deps, 2026, TODAY);
  assert.equal(ret(p, 'XC').taxCents, 6001);
  assert.deepEqual(['XA', 'XB'].map((code) => line(ret(p, code), 'otherStateCredit')), [3001, 3000]);
});

test('a loss after a move cannot raise the credit above the other state tax', async () => {
  const { deps, db, send } = await setup();
  const jobId = await stubbed(send, { employer: 'Synthetic Moss', status: 'past' }, []);
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-01-09', grossCents: 1820000, netCents: 1820000, state: 'XB' });
  await send('PUT', '/v1/tax/scenario/2026', { moveDate: '2026-02-01', moveTo: 'XB' });
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2025-01-09', 17, 315000);
  sellRow(db, 'brk', 'sx', '2026-02-10', 17, 115000);
  const p = project(deps, 2026, TODAY);
  assert.equal(ret(p, 'XB').taxCents, 22400);
  assert.equal(line(ret(p, 'XA'), 'otherStateCredit'), 22400);
});

test('semi-monthly pay steps on its two days of the month, on the Friday before a weekend', async () => {
  const { db, send } = await setup();
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', startDate: '2025-01-01', endDate: '2026-05-31' });
  for (const payDate of ['2026-01-15', '2026-01-31', '2026-02-15', '2026-02-28', '2026-03-15']) {
    await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate, grossCents: $(2_000), federalCents: $(200), netCents: $(1_800), state: 'XA' });
  }
  const j = getJob(db, job.id, TODAY)!;
  const pay = futurePaychecks(j, j.stubs, 2026, TODAY, { figures: federalFigures(2026).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null });
  // 05-31 is a Sunday
  assert.deepEqual(pay.map((p) => p.date), ['2026-03-31', '2026-04-15', '2026-04-30', '2026-05-15', '2026-05-29']);
});

test('a bonus stub just before a regular one is not the anchor, and its withholding rate is left out', async () => {
  const { db, send } = await setup();
  const jobId = await currentJob(send);
  // a bonus run 3 days before the next regular stub, withheld at 22%
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-17', grossCents: $(5_000), federalCents: $(1_100), stateCents: $(200), netCents: $(3_700), state: 'XA', kind: 'bonus' });
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-20', grossCents: $(2_000), federalCents: $(200), stateCents: $(80), netCents: $(1_720), state: 'XA' });
  const job = getJob(db, jobId, '2026-03-21')!;
  const pay = futurePaychecks(job, job.stubs, 2026, '2026-03-21', {
    figures: federalFigures(2026).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null,
  });
  assert.equal(pay[0]!.date, '2026-04-03');
  assert.ok(pay.every((p) => p.grossCents === $(2_000) && p.federalCents === $(200)), JSON.stringify(pay[0]));
});

test('a pay stub withholding for two states: each return gets its own withholding, wages and future lines', async () => {
  const { deps, send } = await setup();
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', startDate: '2025-01-01', endDate: '2026-03-20' });
  const states = [{ state: 'XA', withheldCents: $(50), wagesCents: null }, { state: 'XB', withheldCents: $(30), wagesCents: $(1_000) }];
  for (const payDate of ['2026-01-09', '2026-01-23', '2026-02-06', '2026-02-20', '2026-03-06']) {
    await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate, grossCents: $(2_000), federalCents: $(200), stateCents: $(80), netCents: $(1_720), states });
  }
  const pay = futurePaychecks(getJob(deps.db, job.id, TODAY)!, getJob(deps.db, job.id, TODAY)!.stubs, 2026, TODAY, {
    figures: federalFigures(2026).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null,
  });
  assert.deepEqual(pay.map((c) => [c.date, c.states]), [['2026-03-20', states]]);
  const p = project(deps, 2026, TODAY);
  assert.deepEqual([ret(p, 'XA').withheldCents, ret(p, 'XB').withheldCents], [$(300), $(180)]);
  // XB taxes its printed wages; XA, the home state, all of them less a credit for XB's tax on the same pay
  assert.deepEqual([line(ret(p, 'XB'), 'stateIncome'), line(ret(p, 'XA'), 'stateIncome'), line(ret(p, 'XA'), 'totalIncome')], [$(6_000), $(12_000), $(12_000)]);
  assert.ok(line(ret(p, 'XA'), 'otherStateCredit')! > 0);
  assert.equal(line(ret(p, 'federal'), 'wages'), $(12_000));
});

test('printed state wages are already net of the 401(k); only wages taken from the gross get it taken off', async () => {
  const { deps, send } = await setup();
  await send('PUT', '/v1/tax/inputs/2026', { k401Cents: $(1_200) });
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'past', startDate: '2025-01-01', endDate: '2026-02-20' });
  for (const payDate of ['2026-01-09', '2026-01-23', '2026-02-06', '2026-02-20']) {
    await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate, grossCents: $(3_000), federalCents: $(300), stateCents: $(80), netCents: $(2_620),
      states: [{ state: 'XA', withheldCents: $(50) }, { state: 'XB', withheldCents: $(30), wagesCents: $(1_000) }] });
  }
  const p = project(deps, 2026, TODAY);
  assert.deepEqual([line(ret(p, 'XB'), 'stateIncome'), line(ret(p, 'XA'), 'stateIncome'), line(ret(p, 'federal'), 'wages')], [$(4_000), $(10_800), $(10_800)]);
});

test('two nonresident state lines without wages both tax the whole pay, and the projection says no credit is counted', async () => {
  const { deps, send } = await setup();
  await send('PUT', '/v1/profile', { state: null });
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'past', startDate: '2025-01-01', endDate: '2026-01-09' });
  await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate: '2026-01-09', grossCents: $(2_000), federalCents: $(200), stateCents: $(80), netCents: $(1_720),
    states: [{ state: 'XA', withheldCents: $(40) }, { state: 'XB', withheldCents: $(40) }] });
  const p = project(deps, 2026, TODAY);
  assert.deepEqual([line(ret(p, 'XA'), 'stateIncome'), line(ret(p, 'XB'), 'stateIncome')], [$(2_000), $(2_000)]);
  assert.ok(p.assumptions.includes('XA and XB both tax the same pay (no XB wages on the stub); no credit between two nonresident returns is counted'));
});

test('a job worked in another state with no stubs yet: its pay is projected there, on its own return', async () => {
  const { deps, send } = await setup();
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'accepted', startDate: '2026-04-03', endDate: '2026-05-31', baseCents: $(52_000), state: 'XB' });
  assert.equal(job.state, 'XB');
  const p = project(deps, 2026, TODAY);
  assert.deepEqual(p.returns.map((r) => r.jurisdiction), ['federal', 'XA', 'XB']);
  const wages = line(ret(p, 'federal'), 'wages')!;
  assert.ok(wages > 0);
  assert.deepEqual([line(ret(p, 'XB'), 'stateIncome'), line(ret(p, 'XA'), 'stateIncome')], [wages, wages]);
  assert.ok(ret(p, 'XB').withheldCents > 0 && line(ret(p, 'XA'), 'otherStateCredit')! > 0);
});

test('each assumption says whether an entry would clear it; the plain list carries the same text for older apps', async () => {
  const { deps, send } = await setup();
  await send('PUT', '/v1/profile', { filingStatus: null });
  await currentJob(send, null);
  const p = project(deps, 2026, TODAY);
  assert.deepEqual(p.assumptions, p.notes.map((n) => n.text));
  const needs = (text: string) => p.notes.find((n) => n.text === text)?.needsInput;
  assert.deepEqual([needs('No filing status in the profile: single assumed'), needs('No tuition entered: education credit not counted'),
    needs('Pay stub state not recorded; counted as XA'), needs(`Bank interest: what the bank feed marks as interest through ${TODAY}`)], [true, true, true, false]);
});

test("a removed brokerage's sale this year stays in the projection; its holding is not offered for sale", async () => {
  const { deps, db } = await setup();
  db.prepare("INSERT INTO items (id, plaid_item_id, institution_name, access_token_enc, removed_at) VALUES ('it', 'pit', 'Synthetic Bank', 'x', 'x')").run();
  seedAccount(db, { id: 'brk', itemId: 'it', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  buy(db, 'brk', 'sx', '2024-03-01', 2, $(1_000));
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES ('s1', 'brk', 'sx', '2026-02-02', 'sell', 'sell', -1, ?, 'x')")
    .run(-$(1_500));
  holding(db, 'brk', 'sx', 1, $(2_000), $(500));
  assert.equal(line(ret(project(deps, 2026, TODAY), 'federal'), 'capitalGain'), $(1_000));
  const w = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sx', quantity: 1 }] });
  assert.equal(w.blocked, 'No current holding to sell');
});

test('a check pays a period ending before it: the last one is counted past the job\'s end, and a period the job ends in pays its days worked', async () => {
  const { deps, send } = await setup();
  // paid 5 days after each two-week period; the job ends 04-08, three days into the period 04-06 to 04-19
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', startDate: '2025-01-01', endDate: '2026-04-08' });
  for (const [periodEnd, payDate] of [['2026-02-08', '2026-02-13'], ['2026-02-22', '2026-02-27'], ['2026-03-08', '2026-03-13']]) {
    await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate, periodEnd, grossCents: $(1_400), federalCents: $(140), stateCents: 0, netCents: $(1_260), state: 'XA' });
  }
  const pay = futurePaychecks(getJob(deps.db, job.id, TODAY)!, getJob(deps.db, job.id, TODAY)!.stubs, 2026, TODAY, {
    figures: federalFigures(2026).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null,
  });
  const checks = [['2026-03-27', $(1_400), $(140)], ['2026-04-10', $(1_400), $(140)], ['2026-04-24', $(300), $(30)]];
  assert.deepEqual(pay.map((c) => [c.date, c.grossCents, c.federalCents]), checks);
  // marked past once it's over: the same last checks
  deps.db.prepare("UPDATE jobs SET status = 'past' WHERE id = ?").run(job.id);
  const over = getJob(deps.db, job.id, '2026-04-09')!;
  assert.deepEqual(futurePaychecks(over, over.stubs, 2026, '2026-04-09', {
    figures: federalFigures(2026).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null,
  }).map((c) => [c.date, c.grossCents, c.federalCents]), checks);
  // a job with no stub yet is paid from its first day, each check for the 14 days before it: 06-01 to 06-19 is the first check and 5 of 14 of the second
  const fresh = async (job: object) => upcoming(deps.db, (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER TWO', status: 'accepted', startDate: '2026-06-01', ...job })).id);
  assert.deepEqual(await fresh({ endDate: '2026-06-19', baseCents: $(36_400) }), [['2026-06-15', $(1_400)], ['2026-06-29', $(500)]]);
  assert.deepEqual(await fresh({ endDate: '2026-06-14', baseCents: $(36_400) }), [['2026-06-15', $(1_400)]]);
  assert.deepEqual(await fresh({ endDate: '2026-06-30', monthlyCents: $(3_000) }), [['2026-07-01', $(3_000)]]);
});

/** A job's projected checks as [date, gross]. */
function upcoming(db: Db, jobId: string, year = 2026, today = TODAY) {
  const j = getJob(db, jobId, today)!;
  return futurePaychecks(j, j.stubs, year, today, { figures: federalFigures(year).figures, scenario: null, stateOn: () => 'XA', stateTax: () => null, stateSupplementalRate: () => null })
    .map((c) => [c.date, c.grossCents]);
}
/** A job (it may state paySchedule and payDays) with stubs given as [payDate, gross, periodEnd?, kind?]. */
async function stubbed(send: Awaited<ReturnType<typeof setup>>['send'], job: object, stubs: [string, number, string?, string?][]) {
  const j = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', startDate: '2025-01-01', ...job });
  for (const [payDate, gross, periodEnd, kind] of stubs) await send('POST', '/v1/pay-stubs', { jobId: j.id, payDate, periodEnd, kind, grossCents: $(gross), netCents: $(gross), state: 'XA' });
  return j.id as string;
}

test('pay already on a stub is not projected again: a final check, with or without its period', async () => {
  const { db, send } = await setup();
  // the final check (10 of 14 days) came 3 days after the last regular one, through the job's last day
  const one: Parameters<typeof stubbed>[2] = [['2026-07-10', 2_000, '2026-07-03'], ['2026-07-24', 2_000, '2026-07-17'], ['2026-08-07', 2_000, '2026-07-31']];
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-08-10' }, [...one, ['2026-08-10', 1_428.57, '2026-08-10', 'final']])), []);
  // not marked final, it is a regular stub that paid through the end: the next period starts after it
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-08-10', paySchedule: 'biweekly' }, [...one, ['2026-08-10', 1_428.57, '2026-08-10']])), []);
  // no periods printed: the final check on 11-24, two days after the end on 11-22
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-11-22' }, [['2026-11-06', 4_000], ['2026-11-20', 4_000], ['2026-11-24', 1_500, undefined, 'final']])), []);
  // not marked final: once the job is over, stubs that print no period get no further check
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-11-22' }, [['2026-11-06', 4_000], ['2026-11-20', 4_000], ['2026-11-24', 1_500]]), 2026, '2026-11-25'), []);
  // two days before the end, the regular stubs paying a week behind
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-08-12' }, [['2026-07-24', 2_000, '2026-07-17'], ['2026-08-07', 2_000, '2026-07-31'], ['2026-08-10', 1_714.29, undefined, 'final']])), []);
});

test('a bonus stub pays for no days; a partial check of regular pay is a regular stub the schedule counts on from', async () => {
  const { db, send } = await setup();
  // a bonus stub printed for the year (its period ends after its own date) pays for no days: 12-04 and 12-18 are whole
  assert.deepEqual(upcoming(db, await stubbed(send, {}, [['2026-11-06', 4_000, '2026-10-30'], ['2026-11-20', 4_000, '2026-11-13'], ['2026-11-24', 10_000, '2026-12-31', 'bonus']])),
    [['2026-12-04', $(4_000)], ['2026-12-18', $(4_000)]]);
  // weekly, paid 5 days behind: a bonus on 11-24 leaves the 11-27 check (11-16 to 11-22) whole
  assert.deepEqual(upcoming(db, await stubbed(send, {}, [['2026-11-06', 1_000, '2026-11-01'], ['2026-11-13', 1_000, '2026-11-08'], ['2026-11-20', 1_000, '2026-11-15'], ['2026-11-24', 5_000, undefined, 'bonus']]))[0],
    ['2026-11-27', $(1_000)]);
  // every two weeks, paid 10 days behind: the same for 12-04 (11-11 to 11-24)
  assert.deepEqual(upcoming(db, await stubbed(send, {}, [['2026-11-06', 4_000, '2026-10-27'], ['2026-11-20', 4_000, '2026-11-10'], ['2026-11-25', 5_000, undefined, 'bonus']])),
    [['2026-12-04', $(4_000)], ['2026-12-18', $(4_000)]]);
  // a short regular check through 08-10: the next, two weeks after it on 08-24 (08-11 to 08-24), pays the 4 days to the end on 08-14
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-08-14', paySchedule: 'biweekly' }, [['2026-07-24', 2_000, '2026-07-17'], ['2026-08-07', 2_000, '2026-07-31'], ['2026-08-10', 1_428.57, '2026-08-10']])),
    [['2026-08-24', $(571.43)]]);
  // a short regular stub paid 08-08 to 08-10: 08-31 (08-11 to 08-24) pays to the end on 08-20, 10 of 14 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-08-20', paySchedule: 'biweekly' },
    [['2026-07-17', 2_000, '2026-07-10'], ['2026-07-31', 2_000, '2026-07-24'], ['2026-08-14', 2_000, '2026-08-07'], ['2026-08-17', 428.57, '2026-08-10']])), [['2026-08-31', $(1_428.57)]]);
});

test('the pay lag comes from the latest stub that prints its period', async () => {
  const { db, send } = await setup();
  // paid 7 days after each period; the 08-14 stub (no period) paid through 08-07, so 08-28 pays 08-08 to 08-14: 7 of 14 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-08-14' }, [['2026-07-17', 2_000, '2026-07-10'], ['2026-07-31', 2_000, '2026-07-24'], ['2026-08-14', 2_000]])),
    [['2026-08-28', $(1_000)]]);
});

test('a past job whose stubs print no period gets no further check', async () => {
  const { deps, send } = await setup();
  const id = await stubbed(send, { status: 'past', endDate: '2026-02-28' }, [['2026-01-30', 2_000], ['2026-02-13', 2_000], ['2026-02-27', 2_000]]);
  assert.deepEqual(upcoming(deps.db, id), []);
  assert.equal(line(ret(project(deps, 2026, TODAY), 'federal'), 'wages'), $(6_000));
  // the same for a job still marked current once its end date has passed
  assert.deepEqual(upcoming(deps.db, await stubbed(send, { endDate: '2026-02-28', bonusTargetPct: 10 }, [['2026-01-30', 2_000], ['2026-02-13', 2_000], ['2026-02-27', 2_000]])), []);
  // and it has no bonus still to come
  assert.ok(!project(deps, 2026, TODAY).assumptions.includes('Bonuses not paid yet this year are not projected'));
});

test('a bonus a week or more from a regular stub changes neither the usual pay nor the schedule', async () => {
  const { db, send } = await setup();
  const dates = async (job: object, stubs: Parameters<typeof stubbed>[2]) => upcoming(db, await stubbed(send, job, stubs)).map(([date, gross]) => { assert.equal(gross, $(stubs[0]![1])); return date; });
  // every two weeks from 02-06: 24 checks to 12-25, not 47 weekly ones
  const biweekly = await dates({}, [['2026-01-09', 2_000], ['2026-01-23', 2_000], ['2026-01-30', 10_000, undefined, 'bonus']]);
  assert.deepEqual([biweekly.length, biweekly[0], biweekly[1], biweekly.at(-1)], [24, '2026-02-06', '2026-02-20', '2026-12-25']);
  // monthly on the 25th, March to December; 04-25 is a Saturday
  const monthly = await dates({}, [['2026-01-25', 6_000], ['2026-02-25', 6_000], ['2026-03-10', 10_000, undefined, 'bonus']]);
  assert.deepEqual([monthly.length, monthly[0], monthly[1], monthly.at(-1)], [10, '2026-03-25', '2026-04-24', '2026-12-25']);
  // the 15th and the last day
  assert.deepEqual(await dates({}, [['2026-10-15', 2_000], ['2026-10-31', 2_000], ['2026-11-15', 2_000], ['2026-11-22', 10_000, undefined, 'bonus']]), ['2026-11-30', '2026-12-15', '2026-12-31']);
  assert.deepEqual(await dates({}, [['2026-11-06', 2_000], ['2026-11-20', 2_000], ['2026-11-27', 10_000, undefined, 'bonus']]), ['2026-12-04', '2026-12-18']);
});

test('monthly and semi-monthly periods keep to the month, by the calendar', async () => {
  const { db, send } = await setup();
  // paid the 25th for the calendar month (04-25 is a Saturday); the job ends 04-10: 10 of April's 30 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-04-10' }, [['2026-01-25', 6_000, '2026-01-31'], ['2026-02-25', 6_000, '2026-02-28']])),
    [['2026-03-25', $(6_000)], ['2026-04-24', $(2_000)]]);
  // the undated 02-25 stub paid February, so 03-25 pays March: the job ends 03-01, 1 of 31 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-03-01' }, [['2026-01-25', 6_000, '2026-01-31'], ['2026-02-25', 6_000]])), [['2026-03-25', $(193.55)]]);
  // ending 03-02: 2 of 31 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-03-02' }, [['2026-01-25', 6_000, '2026-01-31'], ['2026-02-25', 6_000]])), [['2026-03-25', $(387.10)]]);
  // paid 01-02 for December, then on Friday 01-30 (undated) for January: one check, on the Friday before 02-28, for 02-01 to the end on 02-10, 10 of 28 days
  const lastDay = { paySchedule: 'monthly', payDays: [31] };
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-02-10', ...lastDay }, [['2026-01-02', 6_000, '2025-12-31'], ['2026-01-30', 6_000]])), [['2026-02-27', $(2_142.86)]]);
  // paid on the last day, once late on 03-02 for February: 03-31 pays 03-01 to the end on 03-15, 15 of 31 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-03-15', ...lastDay }, [['2026-01-30', 6_000, '2026-01-31'], ['2026-03-02', 6_000]])), [['2026-03-31', $(2_903.23)]]);
  // and 04-01 paid March: 04-30 pays 04-01 to 04-20, 20 of 30 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-04-20', ...lastDay }, [['2026-01-30', 6_000, '2026-01-31'], ['2026-02-27', 6_000], ['2026-04-01', 6_000]]), 2026, '2026-04-02'),
    [['2026-04-30', $(4_000)]]);
  // periods from the 31st to the 30th: February's 02-28 doesn't shorten them, so 05-05 pays 03-31 to 04-30; the job ends 04-10, 11 of 31 days (04-05 is a Sunday)
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-04-10' }, [['2026-02-05', 6_000, '2026-01-30'], ['2026-03-05', 6_000, '2026-02-28']])),
    [['2026-04-03', $(6_000)], ['2026-05-05', $(2_129.03)]]);
  // periods from the 29th to the 28th: February's 28th is no month end, so 05-01 pays 03-29 to 04-28; the job ends 04-10, 13 of 31 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-04-10' }, [['2026-02-01', 6_000, '2026-01-28'], ['2026-03-01', 6_000, '2026-02-28']])),
    [['2026-04-01', $(6_000)], ['2026-05-01', $(2_516.13)]]);
  // paid the 15th and the last day, 5 days after each period; the job ends 04-02: 04-15 pays 03-27 to 04-10, 7 of 15 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-04-02' }, [['2026-01-15', 2_000, '2026-01-10'], ['2026-01-31', 2_000, '2026-01-26'],
    ['2026-02-15', 2_000, '2026-02-10'], ['2026-02-28', 2_000, '2026-02-23'], ['2026-03-15', 2_000, '2026-03-10']])), [['2026-03-31', $(2_000)], ['2026-04-15', $(933.33)]]);
});

test('the four limits left on PR #109 cannot occur once the facts are stated', async () => {
  const { db, send } = await setup();
  // 1. one regular stub and a smaller bonus: the bonus is not the usual pay
  const one = upcoming(db, await stubbed(send, {}, [['2026-03-06', 2_000], ['2026-03-09', 500, undefined, 'bonus']]));
  assert.deepEqual([one.length, one[0], one[1], one.every(([, g]) => g === $(2_000))], [21, ['2026-03-20', $(2_000)], ['2026-04-03', $(2_000)], true]);
  // 2. twice a month moved earlier for weekends: neither every two weeks nor an extra check
  const semi = { endDate: '2026-05-31', paySchedule: 'semimonthly', payDays: [15, 31] };
  assert.deepEqual(upcoming(db, await stubbed(send, semi, [['2026-02-13', 2_000], ['2026-02-27', 2_000], ['2026-03-13', 2_000]])).map(([d]) => d),
    ['2026-03-31', '2026-04-15', '2026-04-30', '2026-05-15', '2026-05-29']);
  // 3. month-end monthly pay with no printed periods never drifts to the 28th
  assert.deepEqual(upcoming(db, await stubbed(send, { paySchedule: 'monthly', payDays: [31] }, [['2026-01-30', 6_000], ['2026-02-27', 6_000]])).map(([d]) => d),
    ['2026-03-31', '2026-04-30', '2026-05-29', '2026-06-30', '2026-07-31', '2026-08-31', '2026-09-30', '2026-10-30', '2026-11-30', '2026-12-31']);
  // 4. a bonus stub that prints the open period hides no check
  assert.deepEqual(upcoming(db, await stubbed(send, {}, [['2026-11-06', 4_000, '2026-10-30'], ['2026-11-20', 4_000, '2026-11-13'],
    ['2026-11-28', 10_000, '2026-11-27', 'bonus']]), 2026, '2026-11-29'), [['2026-12-04', $(4_000)], ['2026-12-18', $(4_000)]]);
});

test('a final stub ends the projection: no check, vest or bonus after it', async () => {
  const { deps, db, send } = await setup();
  const jobId = await stubbed(send, { baseCents: $(52_000), bonusTargetPct: 10 }, [['2026-02-20', 2_000], ['2026-03-06', 2_000]]);
  await send('POST', `/v1/jobs/${jobId}/grants`, { kind: 'rsu', grantDate: '2025-06-01', valueCents: $(4_000), cliffMonths: 12, vestMonths: 12, vestEveryMonths: 12 });
  // a vest with no value is a note on 07-01
  await send('POST', `/v1/jobs/${jobId}/grants`, { kind: 'rsu', grantDate: '2025-07-01', shares: 100, cliffMonths: 12, vestMonths: 12, vestEveryMonths: 12 });
  assert.ok(upcoming(db, jobId).some(([d, g]) => d === '2026-07-01' && g === 0));
  assert.deepEqual(upcoming(db, jobId).slice(5, 7), [['2026-05-29', $(2_000)], ['2026-06-01', $(4_000)]], 'checks and the vest on 06-01');
  assert.ok(project(deps, 2026, TODAY).assumptions.includes('Bonuses not paid yet this year are not projected'));
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-13', grossCents: $(2_000), netCents: $(2_000), state: 'XA', kind: 'final' });
  assert.deepEqual(upcoming(db, jobId), []);
  assert.ok(!project(deps, 2026, TODAY).assumptions.includes('Bonuses not paid yet this year are not projected'));
  // a regular stub dated after the final one changes nothing
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-14', grossCents: $(2_000), netCents: $(2_000), state: 'XA' });
  assert.deepEqual(upcoming(db, jobId), []);
  assert.equal(line(ret(project(deps, 2026, TODAY), 'federal'), 'wages'), $(8_000));
  // a final check two days before the end date, the regular stubs paying a week behind: not marked, it is a regular stub and 08-24 (08-01 to 08-14)
  // pays 12 of 14 days to the end on 08-12; marked final, nothing
  const early = await stubbed(send, { endDate: '2026-08-12' }, [['2026-07-24', 2_000, '2026-07-17'], ['2026-08-07', 2_000, '2026-07-31'], ['2026-08-10', 1_714.29]]);
  assert.deepEqual(upcoming(db, early), [['2026-08-24', $(1_714.29)]]);
  await send('PATCH', `/v1/pay-stubs/${getJob(db, early, TODAY)!.stubs[0]!.id}`, { kind: 'final' });
  assert.deepEqual(upcoming(db, early), []);
});

test('an unconfirmed schedule asks to be confirmed; a stored one does not', async () => {
  const { deps, send } = await setup();
  const jobId = await currentJob(send);
  const confirm = { text: 'Confirm how often SYNTHETIC EMPLOYER pays', needsInput: true };
  const p = project(deps, 2026, TODAY);
  assert.deepEqual(p.notes.find((n) => n.text === confirm.text), confirm);
  assert.ok(p.assumptions.some((a) => a.includes('SYNTHETIC EMPLOYER: no stub prints its pay period, so each check is taken to pay through its payday')));
  // the note is not a paycheck
  assert.equal(line(ret(p, 'federal'), 'wages'), $(26_000));
  assert.equal(ret(p, 'federal').lines.find((l) => l.key === 'wages')!.assumption, 'Includes pay on 8 projected paychecks (estimated)');
  await send('PATCH', `/v1/jobs/${jobId}`, { paySchedule: 'biweekly' });
  const stored = project(deps, 2026, TODAY);
  assert.deepEqual([stored.notes.some((n) => n.text === confirm.text), line(ret(stored, 'federal'), 'wages')], [false, $(26_000)]);
  // a job that's over with nothing projected has nothing to confirm; one whose stubs print a period does not get the payday note
  await send('PATCH', `/v1/jobs/${jobId}`, { paySchedule: null, status: 'past', endDate: '2026-03-06' });
  assert.ok(!project(deps, 2026, TODAY).notes.some((n) => n.text === confirm.text));
  await stubbed(send, { employer: 'SYNTHETIC EMPLOYER TWO' }, [['2026-02-27', 2_000, '2026-02-20'], ['2026-03-13', 2_000, '2026-03-06']]);
  const two = project(deps, 2026, TODAY).assumptions;
  assert.deepEqual([two.includes('Confirm how often SYNTHETIC EMPLOYER TWO pays'), two.some((a) => a.includes('SYNTHETIC EMPLOYER TWO: no stub prints'))], [true, false]);
});

test('a job with no regular stub is paid from its start date at the pay on the job, scaled to its schedule', async () => {
  const { db, send } = await setup();
  const fresh = async (job: object) => upcoming(db, (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER TWO', status: 'accepted', startDate: '2026-06-01', ...job })).id);
  // 36,400 a year is 700 a week: 06-22 pays 06-15 to the end on 06-19, 5 of 7 days
  assert.deepEqual(await fresh({ endDate: '2026-06-19', baseCents: $(36_400), paySchedule: 'weekly' }), [['2026-06-08', $(700)], ['2026-06-15', $(700)], ['2026-06-22', $(500)]]);
  // 36,000 a year is 1,500 twice a month, on the 15th and the last day: 07-15 pays 06-30 to 07-14, 1 of 15 days
  assert.deepEqual(await fresh({ endDate: '2026-06-30', baseCents: $(36_000), paySchedule: 'semimonthly' }), [['2026-06-15', $(1_400)], ['2026-06-30', $(1_500)], ['2026-07-15', $(100)]]);
  // monthly on the last day, 06-15 to 06-29: 15 of the 30 days from 05-31 to 06-29
  assert.deepEqual(await fresh({ startDate: '2026-06-15', endDate: '2026-06-29', monthlyCents: $(3_000), paySchedule: 'monthly', payDays: [31] }), [['2026-06-30', $(1_500)]]);
  // the 1st and the 16th from Saturday 01-31: the 02-01 payday falls on Friday 01-30, before the start, so 02-16 also pays 01-31: 16 days at 1,500 for 15
  assert.deepEqual(await fresh({ startDate: '2026-01-31', endDate: '2026-02-28', baseCents: $(36_000), paySchedule: 'semimonthly', payDays: [1, 16] }), [['2026-02-16', $(1_600)], ['2026-02-27', $(1_500)]]);
  // monthly on the 1st from Friday 01-30: the next check, on Friday 02-27 for February, also pays 01-30 and 01-31: 30 days at 3,000 for 28
  assert.deepEqual(await fresh({ startDate: '2026-01-30', endDate: '2026-02-28', monthlyCents: $(3_000), paySchedule: 'monthly', payDays: [1] }), [['2026-02-27', $(3_214.29)]]);
  // 25 an hour, 40 hours, 52 weeks over 12 checks
  assert.deepEqual(await fresh({ endDate: '2026-06-30', hourlyCents: $(25), hoursPerWeek: 40, paySchedule: 'monthly', payDays: [1] }), [['2026-07-01', $(4_333.33)]]);
  // 3,000 a month is 36,000 a year over 26 checks
  assert.deepEqual(await fresh({ endDate: '2026-06-14', monthlyCents: $(3_000), paySchedule: 'biweekly' }), [['2026-06-15', $(1_384.62)]]);
  // a new job whose only stub is its signing bonus: the bonus is neither the usual pay nor where the schedule counts from
  const bonusOnly = upcoming(db, await stubbed(send, { startDate: '2026-03-02', baseCents: $(52_000) }, [['2026-03-06', 5_000, undefined, 'bonus']]));
  assert.deepEqual([bonusOnly[0], bonusOnly[1], bonusOnly.every(([, g]) => g === $(2_000))], [['2026-03-16', $(2_000)], ['2026-03-30', $(2_000)], true]);
});

test('a skipped weekend payday still pays a job ending before the next period', async () => {
  const { db, send } = await setup();
  const id = await stubbed(send, { employer: 'Synthetic Quill', startDate: '2026-01-30', endDate: '2026-01-31',
    paySchedule: 'monthly', payDays: [1], monthlyCents: 280000 }, []);
  assert.deepEqual(upcoming(db, id), [['2026-02-27', 20000]]);
});

test('an ended job without a start date cannot project negative pay', async () => {
  const { db, send } = await setup();
  const id = await stubbed(send, { employer: 'Synthetic Quill', startDate: null, endDate: '2026-03-10',
    paySchedule: 'monthly', payDays: [1], monthlyCents: 310000 }, []);
  assert.deepEqual(upcoming(db, id), []);
});

test('a final payday excludes same-day vests with or without a value', async () => {
  const { db, send } = await setup();
  const id = await stubbed(send, { employer: 'Synthetic Wren' }, [['2026-05-22', 1240], ['2026-06-01', 730, undefined, 'final']]);
  for (const grant of [{ valueCents: 12345 }, { shares: 3 }]) {
    await send('POST', `/v1/jobs/${id}/grants`, { kind: 'rsu', grantDate: '2025-06-01', cliffMonths: 12, vestMonths: 12, vestEveryMonths: 12, ...grant });
  }
  assert.deepEqual(upcoming(db, id), []);
});

test('a final stub YTD counts missing regular checks only once', async () => {
  const { deps, db, send } = await setup();
  const jobId = await stubbed(send, { employer: 'Synthetic Moss', status: 'past', endDate: '2026-02-20', paySchedule: 'biweekly' },
    [['2026-01-23', 1230, '2026-01-18']]);
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-27', grossCents: 50000, netCents: 50000, state: 'XA', kind: 'final', ytdGrossCents: 542000 });
  assert.deepEqual(upcoming(db, jobId), [['2026-02-06', 123000], ['2026-02-20', 123000]]);
  const p = project(deps, 2026, TODAY);
  assert.equal(line(ret(p, 'federal'), 'wages'), 542000);
  assert.equal(line(ret(p, 'XA'), 'stateIncome'), 542000);
});

test('a smaller final YTD caps estimated pay, state wages and withholding even after a 401(k) recalculation', async () => {
  const { deps, send } = await setup();
  const jobId = await stubbed(send, { employer: 'Synthetic Moss', status: 'past', endDate: '2026-02-20', paySchedule: 'biweekly' }, []);
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-01-23', periodEnd: '2026-01-18', grossCents: 123000,
    federalCents: 12300, stateCents: 6150, netCents: 104550, states: [{ state: 'XB', withheldCents: 6150, wagesCents: 61500 }] });
  const final = await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-27', grossCents: 50000, netCents: 50000, state: 'XA', kind: 'final' });
  for (const [ytdGrossCents, k401Cents] of [[296000, 0], [400000, 10000], [173000, 0]] as const) {
    await send('PATCH', `/v1/pay-stubs/${final.id}`, { ytdGrossCents });
    await send('PUT', '/v1/tax/inputs/2026', { k401Cents });
    const p = project(deps, 2026, TODAY);
    const fed = ret(p, 'federal'), xb = ret(p, 'XB');
    const regular = ytdGrossCents - 50000;
    assert.deepEqual([line(fed, 'wages'), fed.withheldCents, line(xb, 'stateIncome'), xb.withheldCents],
      [ytdGrossCents - k401Cents, regular / 10, regular / 2, regular / 20]);
  }
});

test('the highest YTD on the latest payday wins in either upload order', async () => {
  for (const bonusFirst of [true, false]) {
    const { deps, send } = await setup();
    const jobId = await stubbed(send, { employer: 'Synthetic Quill', status: 'past' }, []);
    const pay = { jobId, state: 'XA', payDate: '2026-02-20' };
    const bonus = { ...pay, kind: 'bonus', grossCents: 50000, netCents: 50000, ytdGrossCents: 419000 };
    const regular = { ...pay, grossCents: 123000, netCents: 123000, ytdGrossCents: 369000 };
    await send('POST', '/v1/pay-stubs', bonusFirst ? bonus : regular);
    deps.now = () => new Date('2026-03-15T12:01:00Z');
    await send('POST', '/v1/pay-stubs', bonusFirst ? regular : bonus);
    const wages = () => line(ret(project(deps, 2026, TODAY), 'federal'), 'wages');
    assert.equal(wages(), 419000);
    await send('POST', '/v1/pay-stubs', { ...regular, payDate: '2026-01-23', grossCents: 246000, netCents: 246000, ytdGrossCents: 246000 });
    assert.ok(!project(deps, 2026, TODAY).assumptions.some((a) => a.includes('saved twice')));
  }
});

test('earlier pay precedes fallback figures from a new job in both note lists', async () => {
  const { deps, send } = await setup();
  writeFileSync(deps.config.stateTaxFile!, JSON.stringify({ 2025: STATE_FILE[2026] }));
  const jobId = await stubbed(send, { employer: 'Synthetic Fern', status: 'past' }, []);
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-20', grossCents: 200000, netCents: 200000, state: 'XA', ytdGrossCents: 800000 });
  await stubbed(send, { employer: 'Synthetic Wren', startDate: '2026-03-01', state: 'XB', baseCents: 5200000 }, []);
  const p = project(deps, 2026, TODAY);
  assert.deepEqual(p.notes.map((n) => n.text), p.assumptions);
  const earlier = p.assumptions.findIndex((a) => a.includes('$6,000.00 earlier pay'));
  assert.ok(earlier >= 0 && earlier < p.assumptions.indexOf('2025 XB figures used for 2026 until published'));
});

test('a partial what-if keeps stored pay and move fields without saving changes', async () => {
  const { deps, send } = await setup();
  await stubbed(send, { employer: 'Synthetic Quill · Δ', status: 'accepted', startDate: '2027-01-01',
    monthlyCents: 237000, paySchedule: 'monthly', payDays: [1] }, []);
  await send('PUT', '/v1/tax/scenario/2027', { moveTo: 'XB', moveDate: '2027-04-01', bonusCents: 17200 });
  const { before, after } = whatIf(deps, 2027, TODAY, { scenario: { k401Cents: 3300 } });
  assert.equal(line(ret(after, 'federal'), 'wages'), 2857900);
  assert.deepEqual(after.returns.map((r) => r.jurisdiction), ['federal', 'XA', 'XB']);
  assert.deepEqual(after.assumptions, after.notes.map((n) => n.text));
  assert.deepEqual(whatIf(deps, 2027, TODAY, {}).before, before);
});

test('a later stub without YTD keeps earlier pay from the last printed total', async () => {
  const { deps, send } = await setup();
  const jobId = await stubbed(send, { employer: 'Synthetic Fern', status: 'past' }, []);
  const pay = { jobId, state: 'XA', grossCents: 131000, netCents: 131000 };
  await send('POST', '/v1/pay-stubs', { ...pay, payDate: '2026-02-06', ytdGrossCents: 393000 });
  await send('POST', '/v1/pay-stubs', { ...pay, payDate: '2026-02-20' });
  assert.equal(line(ret(project(deps, 2026, TODAY), 'federal'), 'wages'), 524000);
});

test('a changed schedule applies from the latest regular stub; saved stubs are untouched', async () => {
  const { db, send } = await setup();
  const jobId = await currentJob(send);
  await send('PATCH', `/v1/jobs/${jobId}`, { paySchedule: 'weekly' });
  assert.deepEqual(upcoming(db, jobId).slice(0, 2), [['2026-03-13', $(2_000)], ['2026-03-20', $(2_000)]]);
  assert.equal(getJob(db, jobId, TODAY)!.stubs.length, 5);
  // paid on the 1st: 2028-01-01 is a Saturday, so that check is paid 2027-12-31 and is 2027 wages; 2028 starts with the one on 02-01
  const newYear = await stubbed(send, { paySchedule: 'monthly', payDays: [1] }, []);
  // the route bounds dates to a year from today
  db.prepare(`INSERT INTO pay_stubs (id, job_id, pay_date, gross_cents, federal_cents, state_cents, social_security_cents, medicare_cents, retirement_cents,
    other_deductions_cents, other_pay_cents, net_cents, created_at) VALUES ('ny', ?, '2027-12-01', ?, 0, 0, 0, 0, 0, 0, 0, ?, 'x')`).run(newYear, $(6_000), $(6_000));
  assert.deepEqual(upcoming(db, newYear, 2027, '2027-12-02'), [['2027-12-31', $(6_000)]]);
  assert.equal(upcoming(db, newYear, 2028, '2027-12-02')[0]![0], '2028-02-01');
});

test("a past job's last check that lands in the next year is in that year's wages", async () => {
  const { deps, send } = await setup();
  await stubbed(send, { status: 'past', endDate: '2026-12-24', bonusTargetPct: 10 }, [['2026-11-20', 2_000, '2026-11-13'], ['2026-12-04', 2_000, '2026-11-27'], ['2026-12-18', 2_000, '2026-12-11']]);
  // 2027-01-01 pays 12-12 to 12-25; worked through 12-24: 13 of 14 days of 2,000 = 1,857.14
  assert.equal(line(ret(project(deps, 2027, '2026-12-26'), 'federal'), 'wages'), $(1_857.14));
  const next = project(deps, 2027, '2027-01-02');
  assert.equal(line(ret(next, 'federal'), 'wages'), $(1_857.14));
  // a job that's over has no bonus still to come
  assert.ok(!next.assumptions.includes('Bonuses not paid yet this year are not projected'));
  assert.equal(line(ret(project(deps, 2026, '2026-12-26'), 'federal'), 'wages'), $(6_000));
});

test('bank interest and broker-marked qualified dividends are counted; a later job\'s bonus and a doubled stub are said plainly', async () => {
  const { deps, db, send } = await setup();
  const jobId = await currentJob(send);
  seedAccount(db, { id: 'chk' });
  seedTxn(db, { id: 'i1', accountId: 'chk', date: '2026-01-31', amountCents: $(40), plaidCategory: 'INCOME_INTEREST_EARNED' });
  seedTxn(db, { id: 'i2', accountId: 'chk', date: '2026-02-28', amountCents: $(60), plaidCategory: 'INCOME_INTEREST_EARNED', pending: true });
  seedTxn(db, { id: 'i3', accountId: 'chk', date: '2026-02-28', amountCents: $(70), plaidCategory: 'INCOME_WAGES' });
  seedTxn(db, { id: 'i4', accountId: 'chk', date: '2026-02-28', amountCents: -$(5), plaidCategory: 'INCOME_INTEREST_EARNED' });
  seedTxn(db, { id: 'i5', accountId: 'chk', date: '2026-02-28', amountCents: $(6), plaidCategory: 'INCOME_INTEREST_EARNED', removedAt: 'x' });
  seedAccount(db, { id: 'hsa', subtype: 'hsa' });
  // a hidden account's interest is still taxable
  seedAccount(db, { id: 'gone', hidden: true });
  seedAccount(db, { id: 'card', type: 'credit' });
  for (const accountId of ['hsa', 'gone', 'card']) seedTxn(db, { id: `i-${accountId}`, accountId, date: '2026-02-28', amountCents: $(7), plaidCategory: 'INCOME_INTEREST_EARNED' });
  // the bank posted it on 12-31; the owner moved its date into the next year
  seedTxn(db, { id: 'i6', accountId: 'chk', date: '2027-01-01', amountCents: $(9), plaidCategory: 'INCOME_INTEREST_EARNED' });
  db.prepare("UPDATE transactions SET bank_date = '2026-12-31' WHERE id = 'i6'").run();
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  security(db, 'sx', 'SYNA');
  payout(db, 'brk', 'sx', '2026-02-01', $(100));
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES ('q1', 'brk', 'sx', '2026-02-02', 'cash', ?, 0, ?, 'x')")
    .run(`qualified ${PAYOUT}`, -$(300));
  await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER TWO', status: 'accepted', startDate: '2027-02-01', baseCents: $(52_000), bonusTargetPct: 10 });
  const p = project(deps, 2026, TODAY);
  const fed = ret(p, 'federal');
  assert.deepEqual([line(fed, 'interest'), line(fed, 'ordinaryDividends'), line(fed, 'qualifiedDividends')], [$(56), $(400), $(300)]);
  assert.equal(fed.lines.find((l) => l.key === 'interest')!.source, 'investment income and bank interest');
  // XA taxes the interest too: 26,000 + 56 + 400
  assert.equal(line(ret(p, 'XA'), 'stateIncome'), $(26_456));
  assert.ok(!p.assumptions.includes('Bonuses not paid yet this year are not projected'));
  // next year repeats this year's; once it has started it counts its own, and the row the bank dated 12-31 is not one
  assert.equal(line(ret(project(deps, 2027, TODAY), 'federal'), 'interest'), $(56));
  assert.equal(line(ret(project(deps, 2027, '2027-03-15'), 'federal'), 'interest'), undefined);
  assert.ok(!p.assumptions.some((a) => a.includes('saved twice')));
  // the latest stub's year-to-date is under what the stubs add up to (12,000): by half a stub or less is no doubled stub
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-13', grossCents: $(2_000), federalCents: $(200), stateCents: $(80), netCents: $(1_720), state: 'XA', ytdGrossCents: $(11_000) });
  assert.ok(!project(deps, 2026, TODAY).assumptions.some((a) => a.includes('saved twice')));
  db.prepare("UPDATE pay_stubs SET ytd_gross_cents = ? WHERE pay_date = '2026-03-13'").run($(10_999.99));
  const twice = project(deps, 2026, TODAY).notes.find((n) => n.text.includes('saved twice'));
  assert.deepEqual(twice, { text: "SYNTHETIC EMPLOYER: its pay stubs add up to more than the latest stub's year-to-date; one may be saved twice", needsInput: true });
});

test('a stub that paid nothing does not make a one-cent year-to-date gap a doubled stub', async () => {
  const { deps, send } = await setup();
  const j = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'past', startDate: '2025-01-01', endDate: '2026-02-06' });
  for (const [payDate, gross, ytd] of [['2026-01-09', 2_000, null], ['2026-01-23', 0, null], ['2026-02-06', 2_000, 3_999.99]] as const) {
    await send('POST', '/v1/pay-stubs', { jobId: j.id, payDate, grossCents: $(gross), netCents: $(gross), state: 'XA', ytdGrossCents: ytd && $(ytd) });
  }
  assert.ok(!project(deps, 2026, TODAY).assumptions.some((a) => a.includes('saved twice')));
});

test('a further state line never taxes more than the check\'s wages', async () => {
  const { deps, send } = await setup();
  await send('PUT', '/v1/tax/inputs/2026', { k401Cents: $(4_000) });
  const job = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'past', startDate: '2025-01-01', endDate: '2026-02-20' });
  for (const payDate of ['2026-01-09', '2026-01-23', '2026-02-06', '2026-02-20']) {
    await send('POST', '/v1/pay-stubs', { jobId: job.id, payDate, grossCents: $(3_000), federalCents: $(300), stateCents: $(80), netCents: $(2_620),
      states: [{ state: 'XA', withheldCents: $(50) }, { state: 'XB', withheldCents: $(30), wagesCents: $(3_000) }] });
  }
  // 12,000 less the 4,000 401(k): XB's printed 3,000 a check is capped at the 2,000 left
  assert.equal(line(ret(project(deps, 2026, TODAY), 'XB'), 'stateIncome'), $(8_000));
});

test('a final stub stops only pay dated on or after it: unrecorded checks before it are still projected', async () => {
  const { db, send } = await setup();
  // every two weeks, paid 5 days behind; the job ended 06-07 and the stubs between 03-13 and the final one were never saved
  const id = await stubbed(send, { status: 'past', endDate: '2026-06-07', paySchedule: 'biweekly' }, [['2026-01-02', 1_000, '2025-12-28'], ['2026-03-13', 1_000, '2026-03-08']]);
  const six = ['2026-03-27', '2026-04-10', '2026-04-24', '2026-05-08', '2026-05-22', '2026-06-05'].map((d) => [d, $(1_000)]);
  // 06-19 pays 06-01 to 06-14: 7 of 14 days to the end
  assert.deepEqual(upcoming(db, id, 2026, '2026-06-15'), [...six, ['2026-06-19', $(500)]]);
  await send('POST', '/v1/pay-stubs', { jobId: id, payDate: '2026-06-12', grossCents: $(500), netCents: $(500), state: 'XA', kind: 'final' });
  assert.deepEqual(upcoming(db, id, 2026, '2026-06-15'), six);
  assert.equal(suggestFinalStub(getJob(db, id, '2026-06-15')!, '2026-06-15'), undefined, 'a final stub is marked: nothing to ask');
  // two stubs marked final: the earliest is the cutoff, as on the job screen
  await send('POST', '/v1/pay-stubs', { jobId: id, payDate: '2026-05-01', grossCents: $(500), netCents: $(500), state: 'XA', kind: 'final' });
  assert.deepEqual(upcoming(db, id, 2026, '2026-06-15'), six.slice(0, 3));
});

test('twice a month with a printed calendar half: the other half is the calendar one', async () => {
  const { db, send } = await setup();
  // the 03-13 stub paid 02-16 to 02-28, so 03-31 pays 03-01 to 03-15; the job ended 03-10: 10 of 15 days
  assert.deepEqual(upcoming(db, await stubbed(send, { endDate: '2026-03-10', paySchedule: 'semimonthly', payDays: [15, 31] }, [['2026-03-13', 3_000, '2026-02-28']])), [['2026-03-31', $(2_000)]]);
});

test('the final-stub prompt looks at every open year, and only at regular pay', async () => {
  const { db, send } = await setup();
  const ask = (id: string, today: string) => suggestFinalStub(getJob(db, id, today)!, today);
  const newest = (id: string) => getJob(db, id, TODAY)!.stubs[0]!.id;
  // ended 2026-12-20 with stubs through 12-06: the 12-25 check (12-07 to 12-20) is 2026 pay, still open on 2027-01-10
  const prior = await stubbed(send, { status: 'past', endDate: '2026-12-20' }, [['2026-11-27', 2_000, '2026-11-22'], ['2026-12-11', 2_000, '2026-12-06']]);
  assert.deepEqual([ask(prior, '2027-01-10'), ask(prior, '2027-05-01')], [newest(prior), undefined]);
  // ended 12-24: the last check is paid 2027-01-01, next year's pay on 2026-12-26
  const next = await stubbed(send, { status: 'past', endDate: '2026-12-24' }, [['2026-11-20', 2_000, '2026-11-13'], ['2026-12-04', 2_000, '2026-11-27'], ['2026-12-18', 2_000, '2026-12-11']]);
  assert.equal(ask(next, '2026-12-26'), newest(next));
  // a vest still to come is not a check: the job's only regular stub paid nothing, so no regular pay is projected
  const vest = await stubbed(send, { status: 'past', endDate: '2026-12-31' }, [['2026-03-06', 0, '2026-02-27']]);
  await send('POST', `/v1/jobs/${vest}/grants`, { kind: 'rsu', grantDate: '2025-06-01', valueCents: $(4_000), cliffMonths: 12, vestMonths: 12, vestEveryMonths: 12 });
  assert.deepEqual([upcoming(db, vest), ask(vest, TODAY)], [[['2026-06-01', $(4_000)]], undefined]);
});

test('a stated twice-a-month or monthly schedule with no pay days asks for them', async () => {
  const { deps, send } = await setup();
  const days = { text: 'Confirm which days SYNTHETIC EMPLOYER pays', needsInput: true };
  // 13th and month end: no pay days can be proposed, so the 15th and the last day are assumed
  const id = await stubbed(send, { paySchedule: 'semimonthly' }, [['2026-02-13', 2_000], ['2026-02-27', 2_000], ['2026-03-13', 2_000]]);
  const p = project(deps, 2026, TODAY);
  assert.deepEqual([p.notes.find((n) => n.text === days.text), p.notes.some((n) => n.text.startsWith('Confirm how often'))], [days, false]);
  await send('PATCH', `/v1/jobs/${id}`, { payDays: [15, 31] });
  assert.ok(!project(deps, 2026, TODAY).notes.some((n) => n.text === days.text));
  await send('PATCH', `/v1/jobs/${id}`, { paySchedule: 'biweekly' });
  assert.ok(!project(deps, 2026, TODAY).notes.some((n) => n.text.startsWith('Confirm')));
  // a schedule only a printed period shows is a proposal: the schedule is asked for
  await send('PATCH', `/v1/jobs/${id}`, { status: 'declined' });
  const printed = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', startDate: '2025-01-01' });
  await send('POST', '/v1/pay-stubs', { jobId: printed.id, payDate: '2026-03-06', periodStart: '2026-02-16', periodEnd: '2026-02-28', grossCents: $(2_000), netCents: $(2_000), state: 'XA' });
  const q = project(deps, 2026, TODAY);
  assert.ok(q.assumptions.some((a) => a.startsWith('SYNTHETIC EMPLOYER: paid twice a month')) && q.assumptions.includes('Confirm how often SYNTHETIC EMPLOYER pays'), q.assumptions.join('\n'));
});
