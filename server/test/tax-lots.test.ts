import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { importBrokerHistory, parseBrokerCsv } from '../src/broker-import.ts';
import { addDays, localDay } from '../src/days.ts';
import type { Db } from '../src/db.ts';
import { TaxLots } from '@hermes/shared';
import { buildLots, lotsView, planSale, type Lot } from '../src/tax/lots.ts';
import { AUTH, makeTestDeps, seedAccount } from './helpers.ts';

const AS_OF = '2026-03-15';

function setup() {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  const db = deps.db;
  let n = 0;
  const get = async (url: string) => app.inject({ method: 'GET', url, headers: AUTH });
  const send = (method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: { ...AUTH, 'idempotency-key': `k${(n += 1)}` }, ...(payload ? { payload } : {}) });
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'brokerage' });
  seedAccount(db, { id: 'roth', type: 'investment', subtype: 'roth' });
  security(db, 'sx', 'SYNA');
  return { db, get, send, today: localDay(deps.now()) };
}

function security(db: Db, id: string, ticker: string | null, isCash = false) {
  db.prepare("INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES (?, ?, ?, ?, ?, 'x')")
    .run(id, `Synthetic ${id}`, ticker, isCash ? 'cash' : 'etf', isCash ? 1 : 0);
}

/** Plaid's sign convention, as stored: a buy has quantity > 0 and amount > 0 (cash leaves the account); a sell has quantity < 0 and
 *  amount < 0 (cash comes in). Callers pass shares and dollars-in-cents as positive numbers. */
let seq = 0;
function buy(db: Db, account: string, sec: string, date: string, quantity: number, costCents: number, subtype = 'buy') {
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, ?, ?, ?, 'buy', ?, ?, ?, 'x')")
    .run(`b${(seq += 1)}`, account, sec, date, subtype, quantity, costCents);
  return `b${seq}`;
}
function sell(db: Db, account: string, sec: string, date: string, quantity: number, proceedsCents: number) {
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, ?, ?, ?, 'sell', 'sell', ?, ?, 'x')")
    .run(`s${(seq += 1)}`, account, sec, date, -quantity, -proceedsCents);
}
function holding(db: Db, account: string, sec: string, quantity: number, basisCents: number | null) {
  db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price_cents, value_cents, cost_basis_cents, updated_at) VALUES (?, ?, ?, 1, 1, ?, 'x')")
    .run(account, sec, quantity, basisCents);
}

/** 10 shares at $100, then 10 at $120; 12 sold. FIFO leaves 8 of the $120 lot ($960), HIFO 8 of the $100 lot ($800). */
function twoLotsOneSale(db: Db, basisCents: number) {
  buy(db, 'brk', 'sx', '2024-03-01', 10, 100000);
  buy(db, 'brk', 'sx', '2024-06-01', 10, 120000);
  sell(db, 'brk', 'sx', '2025-03-02', 12, 180000);
  holding(db, 'brk', 'sx', 8, basisCents);
}
const brief = (s: { date: string; quantity: number; proceedsCents: number; costCents: number; acquiredOn: string | null; term: string }) =>
  [s.date, s.quantity, s.proceedsCents, s.costCents, s.acquiredOn, s.term];

test('FIFO matches the oldest lots; term is long after one year and a day', () => {
  const { db } = setup();
  twoLotsOneSale(db, 96000);
  // sold exactly one year after: still short-term
  security(db, 'sy', 'SYNB');
  buy(db, 'brk', 'sy', '2024-03-01', 1, 5000);
  sell(db, 'brk', 'sy', '2025-03-01', 1, 6000);
  const r = buildLots(db, AS_OF);
  assert.equal(r.methods.brk, 'fifo');
  assert.equal(r.inferred.brk, true);
  assert.deepEqual(r.sales.filter((s) => s.securityId === 'sx').map(brief), [
    ['2025-03-02', 10, 150000, 100000, '2024-03-01', 'long'],
    ['2025-03-02', 2, 30000, 24000, '2024-06-01', 'short'],
  ]);
  assert.deepEqual(r.sales.filter((s) => s.securityId === 'sy').map(brief), [['2025-03-01', 1, 6000, 5000, '2024-03-01', 'short']]);
  assert.ok(r.sales.every((s) => s.taxable && s.washDisallowedCents === 0 && s.accountId === 'brk'));
  assert.deepEqual(r.lots.map((l) => [l.securityId, l.ticker, l.acquiredOn, l.quantity, l.costCents, l.status]), [['sx', 'SYNA', '2024-06-01', 8, 96000, 'known']]);
});

test("HIFO is inferred when it reproduces the holding's cost basis and FIFO doesn't", () => {
  const { db } = setup();
  twoLotsOneSale(db, 80000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual([r.methods.brk, r.inferred.brk], ['hifo', true]);
  assert.deepEqual(r.sales.map(brief), [
    ['2025-03-02', 10, 150000, 120000, '2024-06-01', 'short'],
    ['2025-03-02', 2, 30000, 20000, '2024-03-01', 'long'],
  ]);
  assert.deepEqual(r.lots.map((l) => [l.acquiredOn, l.quantity, l.costCents]), [['2024-03-01', 8, 80000]]);
});

test('inference adds each holding\'s miss, so misses in opposite directions do not cancel', () => {
  const { db } = setup();
  twoLotsOneSale(db, 80000);
  // a HIFO loss sale in another account washes into this account's SYNY lot: HIFO leaves $1,160 there, FIFO $1,000 (−$160 against
  // the basis), cancelling FIFO's +$160 on SYNA
  seedAccount(db, { id: 'brk2', type: 'investment', subtype: 'brokerage' });
  db.prepare("UPDATE accounts SET lot_method = 'hifo' WHERE id = 'brk2'").run();
  security(db, 'sy', 'SYNY');
  buy(db, 'brk2', 'sy', '2025-01-02', 10, 50000);
  buy(db, 'brk2', 'sy', '2025-05-20', 10, 120000);
  sell(db, 'brk2', 'sy', '2025-06-01', 10, 104000);
  buy(db, 'brk', 'sy', '2025-06-10', 10, 100000);
  holding(db, 'brk', 'sy', 10, 116000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual([r.methods.brk, r.inferred.brk], ['hifo', true]);
  assert.deepEqual(r.lots.filter((l) => l.accountId === 'brk').map((l) => [l.securityId, l.quantity, l.costCents]), [['sx', 8, 80000], ['sy', 10, 116000]]);
});

test('lot rounding tolerance cannot create shares when none are left', async () => {
  const { db, send } = setup();
  const lot = { accountId: 'brk', securityId: 'sx', acquiredOn: '2024-02-29', quantity: 0.000001, costCents: 1 };
  holding(db, 'brk', 'sx', lot.quantity, 1);
  assert.equal((await send('POST', '/v1/tax/lots', lot)).statusCode, 201);
  assert.equal((await send('POST', '/v1/tax/lots', lot)).json().field, 'quantity');
  assert.equal((await send('POST', '/v1/tax/lots', { ...lot, receivedId: 'missing' })).json().field, 'quantity');
  assert.equal(db.prepare('SELECT count(*) FROM lot_entries').pluck().get(), 1);
});

test('fractional lots exhaust held and received shares without losing the last millionth', async () => {
  for (const [held, first, last, receivedId] of [[0.8, 0.1, 0.7, undefined], [1, 0.7, 0.3, 'quill'], [10, 9.999999, 0.000001, undefined]] as const) {
    const { db, send } = setup();
    holding(db, 'brk', 'sx', held, null);
    if (receivedId) db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, quantity, amount_cents, source, updated_at)
      VALUES (?, 'brk', 'sx', '2025-01-01', 'transfer', ?, 0, 'broker', 'x')`).run(receivedId, held);
    const enter = (quantity: number, acquiredOn: string) => send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sx', receivedId, acquiredOn, quantity, costCents: 1 });
    assert.equal((await enter(first, '2024-01-01')).statusCode, 201);
    assert.equal((await enter(last, '2024-02-01')).statusCode, 201);
    const extra = await enter(0.000001, '2024-03-01');
    assert.deepEqual([extra.statusCode, extra.json().field], [400, 'quantity'], `${held} - ${first} - ${last}`);
    assert.equal(db.prepare('SELECT count(*) FROM lot_entries').pluck().get(), 2);
  }
});

test('a lot too small to appear in the list cannot consume shares or hide its cost', async () => {
  const { db, send, get } = setup();
  holding(db, 'brk', 'sx', 1, null);
  const url = '/v1/tax/lots';
  const before = (await get(url)).json().lots;
  const res = await send('POST', url, { accountId: 'brk', securityId: 'sx', acquiredOn: '2024-01-01', quantity: 0.0000005, costCents: 1 });
  assert.deepEqual([res.statusCode, res.json().field], [400, 'quantity']);
  assert.deepEqual((await get(url)).json().lots, before);
});

test('inference respects another account’s FIFO sales when checking for wash replacements', async () => {
  const { db, send } = setup();
  seedAccount(db, { id: 'brk2', type: 'investment', subtype: 'brokerage' });
  buy(db, 'brk', 'sx', '2024-03-01', 1, 5000);
  buy(db, 'brk', 'sx', '2024-06-01', 1, 15000);
  sell(db, 'brk', 'sx', '2025-06-01', 1, 10000);
  holding(db, 'brk', 'sx', 1, 15000);
  buy(db, 'brk2', 'sx', '2025-06-11', 1, 10000);
  buy(db, 'brk2', 'sx', '2025-08-01', 1, 20000);
  sell(db, 'brk2', 'sx', '2025-09-01', 1, 25000);
  holding(db, 'brk2', 'sx', 1, 10000);
  for (const method of ['fifo', null]) {
    assert.equal((await send('PATCH', '/v1/accounts/brk/lot-method', { method })).statusCode, 200);
    const r = buildLots(db, AS_OF);
    assert.deepEqual([r.methods.brk, r.methods.brk2, r.basisMatched.brk2], ['fifo', 'hifo', true]);
    assert.deepEqual(r.sales.map((s) => s.proceedsCents - s.costCents), [5000, 5000]);
  }
  db.prepare("UPDATE holdings SET cost_basis_cents = 15000 WHERE account_id = 'brk2'").run();
  const mixed = buildLots(db, AS_OF);
  assert.deepEqual([mixed.methods.brk2, mixed.basisMatched.brk2], ['fifo', false]);
});

test('inference revisits a FIFO match when another account’s HIFO loss changes its basis', () => {
  const { db } = setup();
  seedAccount(db, { id: 'brk2', type: 'investment', subtype: 'brokerage' });
  buy(db, 'brk', 'sx', '2024-03-01', 2, 18000);
  buy(db, 'brk', 'sx', '2024-06-01', 2, 22000);
  sell(db, 'brk', 'sx', '2025-06-01', 2, 20000);
  holding(db, 'brk', 'sx', 2, 18000);
  buy(db, 'brk2', 'sx', '2025-06-05', 1, 10000);
  buy(db, 'brk2', 'sx', '2025-06-11', 1, 11000);
  sell(db, 'brk2', 'sx', '2025-09-01', 1, 13000);
  holding(db, 'brk2', 'sx', 1, 11000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual(r.sales.map((s) => s.proceedsCents - s.costCents + s.washDisallowedCents), [0, 1000]);
  assert.deepEqual([r.methods.brk, r.methods.brk2, r.basisMatched.brk, r.basisMatched.brk2], ['hifo', 'hifo', true, true]);
});

test('inference retries accounts whose HIFO losses wash into each other', () => {
  const { db } = setup();
  seedAccount(db, { id: 'brk2', type: 'investment', subtype: 'brokerage' });
  buy(db, 'brk', 'sx', '2024-03-01', 1, 5000);
  buy(db, 'brk', 'sx', '2024-06-01', 1, 15000);
  sell(db, 'brk', 'sx', '2025-06-01', 1, 10000);
  buy(db, 'brk2', 'sx', '2025-06-11', 1, 10000);
  buy(db, 'brk2', 'sx', '2025-08-01', 1, 20000);
  sell(db, 'brk2', 'sx', '2025-09-01', 1, 17500);
  buy(db, 'brk', 'sx', '2025-09-11', 1, 12500);
  holding(db, 'brk', 'sx', 2, 30000);
  holding(db, 'brk2', 'sx', 1, 10000);
  const r = buildLots(db, AS_OF);
  assert.equal(r.sales.reduce((gain, s) => gain + s.proceedsCents - s.costCents + s.washDisallowedCents, 0), 5000);
  assert.deepEqual([r.methods.brk, r.methods.brk2, r.basisMatched.brk, r.basisMatched.brk2], ['fifo', 'hifo', true, true]);
  assert.deepEqual(r.sales.map((s) => s.washDisallowedCents), [0, 2500]);
});

test('an owner-set method wins over inference', async () => {
  const { db, get, send } = setup();
  twoLotsOneSale(db, 80000);
  const set = await send('PATCH', '/v1/accounts/brk/lot-method', { method: 'fifo' });
  assert.deepEqual([set.statusCode, set.json()], [200, { accountId: 'brk', method: 'fifo' }]);
  const r = (await get('/v1/tax/lots')).json();
  assert.deepEqual([r.methods.brk, r.inferred.brk], ['fifo', false]);
  assert.deepEqual(r.lots.map((l: Lot) => [l.acquiredOn, l.quantity, l.costCents]), [['2024-06-01', 8, 96000]]);
  // clearing it goes back to the inferred method
  await send('PATCH', '/v1/accounts/brk/lot-method', { method: null });
  assert.deepEqual([buildLots(db, AS_OF).methods.brk, buildLots(db, AS_OF).inferred.brk], ['hifo', true]);
  assert.equal((await send('PATCH', '/v1/accounts/brk/lot-method', { method: 'lifo' })).statusCode, 400);
  assert.equal((await send('PATCH', '/v1/accounts/nope/lot-method', { method: 'fifo' })).statusCode, 404);
  seedAccount(db, { id: 'chk', type: 'depository', subtype: 'checking' });
  assert.equal((await send('PATCH', '/v1/accounts/chk/lot-method', { method: 'fifo' })).statusCode, 404);
});

test('holdings before the history become one unverified lot (quantity and cost = holding minus known lots)', () => {
  const { db } = setup();
  holding(db, 'brk', 'sx', 15, 200000);
  buy(db, 'brk', 'sx', '2025-01-10', 5, 50000);
  // 2 of the shares held before the history were sold: their date and cost are unknown, so no gain is counted for them
  sell(db, 'brk', 'sx', '2025-02-01', 2, 30000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual(r.sales.map(brief), [['2025-02-01', 2, 30000, 30000, null, 'unknown']]);
  assert.deepEqual(r.lots.map((l) => [l.status, l.acquiredOn, l.quantity, l.costCents]), [['unverified', null, 10, 150000], ['known', '2025-01-10', 5, 50000]]);
});

test('an entered lot replaces the unverified remainder', async () => {
  const { db, get, send, today } = setup();
  holding(db, 'brk', 'sx', 15, 200000);
  const b = buy(db, 'brk', 'sx', '2025-01-10', 5, 50000);
  const whole = await send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sx', acquiredOn: '2020-05-01', quantity: 10, costCents: 140000 });
  assert.equal(whole.statusCode, 201);
  assert.deepEqual((await get('/v1/tax/lots')).json().lots.map((l: Lot) => [l.id, l.status, l.acquiredOn, l.quantity, l.costCents]),
    [[whole.json().id, 'entered', '2020-05-01', 10, 140000], [b, 'known', '2025-01-10', 5, 50000]]);
  assert.equal((await send('DELETE', `/v1/tax/lots/${whole.json().id}`)).statusCode, 200);
  assert.equal((await send('DELETE', `/v1/tax/lots/${whole.json().id}`)).statusCode, 404);
  await send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sx', acquiredOn: '2020-05-01', quantity: 4, costCents: 60000 });
  assert.deepEqual(buildLots(db, AS_OF).lots.map((l) => [l.status, l.quantity, l.costCents]), [['unverified', 6, 90000], ['entered', 4, 60000], ['known', 5, 50000]]);
  // more shares than the holding leaves without a lot is refused; a lot the holding no longer covers turns unverified and blocks sales
  const over = await send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sx', acquiredOn: '2020-05-01', quantity: 6.5, costCents: 1 });
  assert.deepEqual([over.statusCode, over.json().field], [400, 'quantity']);
  db.prepare("UPDATE holdings SET quantity = 8, cost_basis_cents = 110000 WHERE account_id = 'brk'").run();
  const shrunk = buildLots(db, AS_OF).lots;
  assert.deepEqual(shrunk.map((l) => [l.status, l.quantity, l.costCents]), [['unverified', 4, 60000], ['known', 5, 50000]]);
  // only the owner's entry carries the id DELETE takes, even unverified
  assert.deepEqual((await get('/v1/tax/lots')).json().lots.map((l: { entryId?: string }) => l.entryId === shrunk[0]!.id), [true, false]);
  assert.notEqual(planSale(shrunk, 'specific', 'brk', 'sx', 1, [shrunk[0]!.id]).blocked, null);
  // pre-history shares a history sale took still count: 10 before the history, 5 of them sold, 5 held
  security(db, 'sp', 'SYNP');
  holding(db, 'brk', 'sp', 5, 50000);
  sell(db, 'brk', 'sp', '2025-02-01', 5, 60000);
  const lotOf = (quantity: number) => send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sp', acquiredOn: '2020-05-01', quantity, costCents: quantity * 10000 });
  const extra = await lotOf(11);
  assert.deepEqual([extra.statusCode, extra.json().field, extra.json().message], [400, 'quantity', 'quantity: only 10 shares held before the history have no lot']);
  assert.equal((await lotOf(10)).statusCode, 201);
  assert.equal((await lotOf(1)).statusCode, 400);
  assert.deepEqual(buildLots(db, AS_OF).lots.filter((l) => l.securityId === 'sp').map((l) => [l.status, l.quantity, l.costCents]), [['entered', 5, 50000]]);
  const bad = async (body: object) => (await send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sx', acquiredOn: '2020-05-01', quantity: 1, costCents: 1, ...body })).json().field;
  assert.equal(await bad({ accountId: 'nope' }), 'accountId');
  assert.equal(await bad({ securityId: 'nope' }), 'securityId');
  assert.equal(await bad({ quantity: 0 }), 'quantity');
  // any past date the contract takes; never after today
  assert.equal(await bad({ acquiredOn: '1999-12-31' }), 'quantity');
  assert.equal(await bad({ acquiredOn: today }), 'quantity');
  assert.equal(await bad({ acquiredOn: addDays(today, 1) }), 'acquiredOn');
});

test('a loss sale with a buy of the same security within 30 days before or after has its loss disallowed and added to the replacement lot', () => {
  const { db } = setup();
  // after: 4 of the 10 shares sold at a $300 loss are bought back 19 days later
  buy(db, 'brk', 'sx', '2025-01-02', 10, 100000);
  buy(db, 'brk', 'sx', '2025-04-30', 1, 7000);
  sell(db, 'brk', 'sx', '2025-06-01', 10, 70000);
  buy(db, 'brk', 'sx', '2025-06-20', 4, 28000);
  buy(db, 'brk', 'sx', '2025-07-02', 1, 7000);
  // before: 3 shares bought 12 days ahead of a loss sale of an older lot
  security(db, 'sz', 'SYNZ');
  buy(db, 'brk', 'sz', '2025-01-02', 10, 100000);
  buy(db, 'brk', 'sz', '2025-05-20', 3, 21000);
  sell(db, 'brk', 'sz', '2025-06-01', 10, 70000);
  // a bigger buy splits: only the 2 replacement shares carry the loss and the holding period
  security(db, 'sw', 'SYNW');
  buy(db, 'brk', 'sw', '2025-01-02', 2, 20000);
  sell(db, 'brk', 'sw', '2025-06-01', 2, 14000);
  buy(db, 'brk', 'sw', '2025-06-05', 5, 35000);
  // the 5 shares of a newer lot the same sale didn't take still replace 5 of the older lot's loss shares
  security(db, 'sv', 'SYNV');
  buy(db, 'brk', 'sv', '2025-01-02', 10, 100000);
  buy(db, 'brk', 'sv', '2025-05-20', 10, 90000);
  sell(db, 'brk', 'sv', '2025-06-01', 15, 105000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual(r.sales.map((s) => [s.securityId, s.costCents, s.proceedsCents, s.washDisallowedCents]).sort(),
    [['sv', 100000, 70000, 15000], ['sv', 45000, 35000, 0], ['sw', 20000, 14000, 6000], ['sx', 100000, 70000, 12000], ['sz', 100000, 70000, 9000]]);
  // the replacement carries the disallowed loss and the sold shares' 150-day holding period; buys 31+ days away are untouched
  assert.deepEqual(r.lots.map((l) => [l.securityId, l.acquiredOn, l.quantity, l.costCents]), [
    ['sv', '2024-12-21', 5, 60000],
    ['sw', '2025-01-06', 2, 20000],
    ['sw', '2025-06-05', 3, 21000],
    ['sx', '2025-01-21', 4, 40000],
    ['sx', '2025-04-30', 1, 7000],
    ['sx', '2025-07-02', 1, 7000],
    ['sz', '2024-12-21', 3, 30000],
  ]);
});

test('roth buy washes a taxable loss; roth sale is not realized', () => {
  const { db } = setup();
  security(db, 'sx2', 'syna');
  buy(db, 'brk', 'sx', '2025-01-02', 10, 100000);
  sell(db, 'brk', 'sx', '2025-06-01', 10, 70000);
  buy(db, 'roth', 'sx2', '2025-06-10', 5, 35000);
  sell(db, 'roth', 'sx2', '2025-08-01', 2, 12000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual(r.sales.map((s) => [s.accountId, s.taxable, s.washDisallowedCents]), [['brk', true, 15000], ['roth', false, 0]]);
  // the loss is lost for good: an IRA's basis doesn't move
  assert.deepEqual(r.lots.map((l) => [l.accountId, l.quantity, l.costCents]), [['roth', 3, 21000]]);
});

test('cash rows make no lots', () => {
  const { db } = setup();
  security(db, 'mm', null, true);
  const row = db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, 'brk', ?, '2025-02-01', ?, ?, ?, ?, 'x')");
  row.run('c1', null, 'cash', 'deposit', 0, -500000);
  row.run('c2', null, 'fee', 'management fee', 0, 1200);
  row.run('c3', null, 'transfer', 'transfer', 0, -10000);
  row.run('c4', 'sx', 'cash', 'synthetic payout', 0, -2500);
  row.run('c5', 'mm', 'buy', 'buy', 100, 10000);
  row.run('c6', 'mm', 'sell', 'sell', -40, -4000);
  holding(db, 'brk', 'mm', 60, 6000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual([r.lots, r.sales], [[], []]);
});

test('partial sales of fractional lots leave no dust', () => {
  const { db } = setup();
  const costs = [[0.1, 1009], [0.2, 2011], [0.0217, 131, 'synthetic reinvestment'], [1.0217, 10141], [0.3333, 3347]] as const;
  costs.forEach(([q, c, sub], i) => buy(db, 'brk', 'sx', `2025-01-0${i + 1}`, q, c, sub));
  sell(db, 'brk', 'sx', '2025-02-01', 0.3, 9001);
  sell(db, 'brk', 'sx', '2025-02-02', 0.5217, 10001);
  sell(db, 'brk', 'sx', '2025-02-03', 0.5217, 10003);
  holding(db, 'brk', 'sx', 0.3333, null);
  const r = buildLots(db, AS_OF);
  assert.ok(r.lots.every((l) => l.quantity >= 1e-6), JSON.stringify(r.lots));
  assert.ok(r.lots.every((l) => l.status === 'known'));
  assert.equal(r.sales.reduce((a, s) => a + s.costCents, 0) + r.lots.reduce((a, l) => a + l.costCents, 0), costs.reduce((a, [, c]) => a + c, 0));
  assert.equal(r.sales.reduce((a, s) => a + s.proceedsCents, 0), 9001 + 10001 + 10003);
  assert.ok(Math.abs(r.lots.reduce((a, l) => a + l.quantity, 0) - 0.3333) < 1e-9);
  assert.ok(r.sales.every((s) => s.term === 'short' && s.quantity >= 1e-6));
});

test('lot replies keep sale terms and hide wash bookkeeping', () => {
  const { db } = setup();
  buy(db, 'brk', 'sx', '2024-02-29', 3, 9300);
  sell(db, 'brk', 'sx', '2025-03-01', 1, 2700);
  buy(db, 'brk', 'sx', '2025-03-31', 2, 6100);
  holding(db, 'brk', 'sx', 4, 12700);
  const view = lotsView(buildLots(db, AS_OF));
  assert.deepEqual(view, TaxLots.parse(view));
  assert.deepEqual(view.sales.map((s) => [s.term, s.washDisallowedCents]), [['long', 400]]);
  assert.deepEqual(view.lots.map((l) => l.costCents), [6200, 3450, 3050]);
});

test('fractional lots never leave negative sale proceeds on the last lot', () => {
  const { db } = setup();
  for (const q of [0.125, 0.125, 0.125, 0.0001]) buy(db, 'brk', 'sx', '2025-01-03', q, 10);
  sell(db, 'brk', 'sx', '2026-01-05', 0.3751, 38);
  const { sales } = buildLots(db, AS_OF);
  assert.equal(sales.reduce((n, s) => n + s.proceedsCents, 0), 38);
  assert.ok(sales.every((s) => s.proceedsCents >= 0));
});

test('realized proceeds are proportional across holding periods and include the last fractional lot', () => {
  const { db } = setup();
  for (let i = 0; i < 8; i++) buy(db, 'brk', 'sx', i < 4 ? '2024-01-02' : '2025-09-02', 0.125, 1000);
  buy(db, 'brk', 'sx', '2025-10-02', 0.0001, 1);
  sell(db, 'brk', 'sx', '2026-01-05', 1.0001, 10006);
  const { sales } = buildLots(db, AS_OF);
  assert.equal(sales.filter((s) => s.term === 'long').reduce((n, s) => n + s.proceedsCents, 0), 5002);
  assert.equal(sales.at(-1)!.proceedsCents, 1);
  assert.equal(sales.reduce((n, s) => n + s.proceedsCents, 0), 10006);
});

test('equal fractional lots give the long-term lot the first half-cent of realized proceeds', () => {
  const { db } = setup();
  buy(db, 'brk', 'sx', '2024-01-02', 170.0015, 800000);
  buy(db, 'brk', 'sx', '2025-09-02', 170.0015, 800000);
  sell(db, 'brk', 'sx', '2026-01-05', 340.003, 1700015);
  assert.deepEqual(buildLots(db, AS_OF).sales.map((s) => [s.term, s.proceedsCents]), [['long', 850008], ['short', 850007]]);
});

test('an imported sale with fees above the proceeds spreads the charge over both lots', () => {
  const { db } = setup();
  const file = parseBrokerCsv(`Activity Date,Process Date,Settle Date,Instrument,Description,Trans Code,Quantity,Price,Amount
01/05/2026,,,SYNQ,Synthetic Quill,Sell,1,,($0.10)
09/02/2025,,,SYNQ,Synthetic Quill,Buy,0.5,,($1.00)
01/02/2024,,,SYNQ,Synthetic Quill,Buy,0.5,,($1.00)`, AS_OF);
  importBrokerHistory(db, 'brk', file, AS_OF, AS_OF, false);
  assert.deepEqual(buildLots(db, AS_OF).sales.map((s) => [s.term, s.proceedsCents]), [['long', -5], ['short', -5]]);
});

test('a received lot matched within broker precision leaves no unverified sliver', () => {
  const { db } = setup();
  holding(db, 'brk', 'sx', 1.00006, 12100);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source)
    VALUES ('rec', 'brk', 'sx', '2025-01-03', 'transfer', 'receive', 1.0001, 0, 'x', 'broker')`).run();
  db.prepare(`INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents)
    VALUES ('entry', 'brk', 'sx', '2024-12-05', 1.00006, 12100)`).run();
  const { lots } = buildLots(db, AS_OF);
  assert.deepEqual(lots.map((l) => [l.status, l.quantity]), [['entered', 1.00006]]);
  assert.equal(planSale(lots, 'fifo', 'brk', 'sx', 1.00006).blocked, null);
});

test('a received lot matched within broker precision can sell the full holding', async () => {
  const { db, send } = setup();
  holding(db, 'brk', 'sx', 1.0001, 12100);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source)
    VALUES ('rec', 'brk', 'sx', '2025-01-03', 'transfer', 'receive', 1.0001, 0, 'x', 'broker')`).run();
  const entry = { accountId: 'brk', securityId: 'sx', acquiredOn: '2024-12-05', quantity: 1.00006, costCents: 12100, receivedId: 'rec' };
  assert.equal((await send('POST', '/v1/tax/lots', entry)).statusCode, 201);
  const { lots } = buildLots(db, AS_OF);
  assert.equal(planSale(lots, 'fifo', 'brk', 'sx', 1.0001).blocked, null);
  assert.deepEqual(lots.map((l) => [l.status, l.quantity, l.costCents]), [['entered', 1.0001, 12100]]);
});

test('a rounded receipt leaves the full share of another receipt available by lot ID', async () => {
  const { db, send } = setup();
  holding(db, 'brk', 'sx', 2.00006, 20000);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source)
    VALUES ('first', 'brk', 'sx', '2025-01-03', 'transfer', 'receive', 1, 0, 'x', 'broker'),
           ('second', 'brk', 'sx', '2025-01-04', 'transfer', 'receive', 1.0001, 0, 'x', 'broker')`).run();
  const entry = { accountId: 'brk', securityId: 'sx', costCents: 10000 };
  const first = await send('POST', '/v1/tax/lots', { ...entry, acquiredOn: '2024-12-01', quantity: 1, receivedId: 'first' });
  const second = await send('POST', '/v1/tax/lots', { ...entry, acquiredOn: '2024-12-02', quantity: 1.00006, receivedId: 'second' });
  assert.deepEqual([first.statusCode, second.statusCode], [201, 201]);
  const { lots } = buildLots(db, AS_OF);
  assert.equal(planSale(lots, 'specific', 'brk', 'sx', 1, [first.json().id]).blocked, null);
  assert.deepEqual(lots.map((l) => l.quantity), [1, 1.00006]);
  db.prepare('UPDATE holdings SET quantity = 2.00008').run();
  assert.deepEqual(buildLots(db, AS_OF).lots.map((l) => l.quantity), [1, 1.00008]);
  sell(db, 'brk', 'sx', '2025-09-01', 2.00008, 22000);
  db.prepare('DELETE FROM holdings').run();
  assert.deepEqual(buildLots(db, AS_OF).sales.map((s) => s.quantity), [1, 1.00008]);
});

test('opposite rounding on two receipts keeps the entered lots when their sum matches', () => {
  const { db } = setup();
  holding(db, 'brk', 'sx', 3.0001, 30000);
  db.prepare(`INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents)
    VALUES ('one', 'brk', 'sx', '2024-12-01', 1.00004, 10000), ('two', 'brk', 'sx', '2024-12-02', 2.00006, 20000)`).run();
  const file = parseBrokerCsv(`Activity Date,Process Date,Settle Date,Instrument,Description,Trans Code,Quantity,Price,Amount
01/04/2025,,,SYNA,Synthetic,REC,2.0001,,
01/03/2025,,,SYNA,Synthetic,REC,1,,`, AS_OF);
  importBrokerHistory(db, 'brk', file, AS_OF, AS_OF, false);
  assert.deepEqual(buildLots(db, AS_OF).lots.map((l) => l.quantity), [1.00004, 2.00006]);
});

test('individually rounded receipts that add up to the holding allow a full sale', () => {
  const { db } = setup();
  holding(db, 'brk', 'sx', 6.00018, 60000);
  db.prepare(`INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents)
    VALUES ('one', 'brk', 'sx', '2024-12-01', 1.00006, 10000), ('two', 'brk', 'sx', '2024-12-02', 2.00006, 20000),
           ('three', 'brk', 'sx', '2024-12-03', 3.00006, 30000)`).run();
  const file = parseBrokerCsv(`Activity Date,Process Date,Settle Date,Instrument,Description,Trans Code,Quantity,Price,Amount
01/05/2025,,,SYNA,Synthetic,REC,3.0001,,
01/04/2025,,,SYNA,Synthetic,REC,2.0001,,
01/03/2025,,,SYNA,Synthetic,REC,1.0001,,`, AS_OF);
  const result = importBrokerHistory(db, 'brk', file, AS_OF, AS_OF, false);
  const { lots, mismatched } = buildLots(db, AS_OF);
  assert.equal(planSale(lots, 'fifo', 'brk', 'sx', 6.00018).blocked, null);
  assert.deepEqual(lots.map((l) => l.quantity), [1.00006, 2.00006, 3.00006]);
  assert.deepEqual(mismatched, []);
  assert.equal(result.securities[0]!.status, 'verified');
  db.prepare('UPDATE holdings SET quantity = 6.00008').run();
  assert.equal(buildLots(db, AS_OF).mismatched.length, 1);
});

test('a rounded receipt reconciles to the full holding after a two-for-one split', async () => {
  const { db, send } = setup();
  holding(db, 'brk', 'sx', 2.00016, 12100);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source)
    VALUES ('rec', 'brk', 'sx', '2025-01-03', 'transfer', 'receive', 1.0001, 0, 'x', 'broker'),
           ('split', 'brk', 'sx', '2025-06-02', 'split', NULL, 1.0001, 0, 'x', 'broker')`).run();
  const entry = { accountId: 'brk', securityId: 'sx', acquiredOn: '2024-12-05', quantity: 1.00008, costCents: 12100, receivedId: 'rec' };
  assert.equal((await send('POST', '/v1/tax/lots', entry)).statusCode, 201);
  const { lots } = buildLots(db, AS_OF);
  assert.equal(planSale(lots, 'fifo', 'brk', 'sx', 2.00016).blocked, null);
  assert.deepEqual(lots.map((l) => [l.quantity, l.costCents]), [[2.00016, 12100]]);
  db.prepare('UPDATE holdings SET quantity = 2.00018').run();
  assert.deepEqual(buildLots(db, AS_OF).lots.map((l) => l.quantity), [2.00018]);
  sell(db, 'brk', 'sx', '2025-09-01', 2.00018, 22000);
  db.prepare('DELETE FROM holdings').run();
  assert.deepEqual(buildLots(db, AS_OF).sales.map((s) => s.quantity), [2.00018]);
});

test('a rounded reverse split leaves a later receipt intact and the full position sellable', async () => {
  const { db, send } = setup();
  buy(db, 'brk', 'sx', '2025-01-02', 2, 20000);
  holding(db, 'brk', 'sx', 1.666667, 30000);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source)
    VALUES ('split', 'brk', 'sx', '2025-06-02', 'split', NULL, -1.3333, 0, 'x', 'broker'),
           ('rec', 'brk', 'sx', '2025-07-01', 'transfer', 'receive', 1, 0, 'x', 'broker')`).run();
  const entry = { accountId: 'brk', securityId: 'sx', acquiredOn: '2024-12-05', quantity: 1, costCents: 10000, receivedId: 'rec' };
  const receipt = await send('POST', '/v1/tax/lots', entry);
  assert.equal(receipt.statusCode, 201);
  const { lots } = buildLots(db, AS_OF);
  assert.equal(planSale(lots, 'fifo', 'brk', 'sx', 1.666667).blocked, null);
  assert.equal(planSale(lots, 'specific', 'brk', 'sx', 1, [receipt.json().id]).blocked, null);
  assert.deepEqual(lots.map((l) => [l.status, l.quantity, l.costCents]), [['entered', 1, 10000], ['known', 0.666667, 20000]]);
});

for (const [bought, cost, split, sold, reported, held] of [
  [2, 2_000_000, 2, 4, 1.0001, 1.00014],
  [2, 2_000_000, 2, 4, 1.0001, 1.00006],
  [2, 20000, -1.3333, 0.6667, 1.0001, 1.00006],
  [10, 10000, 10, 20, 1.0001, 1.00012],
  [2, 20000, -1, 1, 0.1234, 0.12344],
  [10, 10000, 0, 10, 1.0001, 1.00012],
] as const) {
  test(`a receipt of ${held} shares keeps its rounding after a ${sold}-share sell-out`, () => {
    const { db } = setup();
    buy(db, 'brk', 'sx', '2025-01-02', bought, cost);
    sell(db, 'brk', 'sx', '2025-06-10', sold, cost);
    holding(db, 'brk', 'sx', held, 10000);
    db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source)
      VALUES ('split', 'brk', 'sx', ?, 'split', NULL, ?, 0, 'x', 'broker'),
             ('rec', 'brk', 'sx', '2025-07-01', 'transfer', 'receive', ?, 0, 'x', 'broker')`).run(split ? '2025-06-02' : '2025-07-01', split, reported);
    db.prepare(`INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents, received_id)
      VALUES ('entry', 'brk', 'sx', '2024-12-05', ?, 10000, 'rec')`).run(reported);
    const { lots, sales } = buildLots(db, AS_OF);
    assert.deepEqual(sales.map((s) => [s.quantity, s.costCents]), [[sold, cost]]);
    assert.deepEqual(lots.map((l) => [l.status, l.quantity, l.costCents]), [['entered', held, 10000]]);
    assert.equal(planSale(lots, 'specific', 'brk', 'sx', held, ['entry']).blocked, null);
  });
}

test('a received remainder of exactly 0.0001 shares still accepts a final lot', async () => {
  const { db, send } = setup();
  holding(db, 'brk', 'sx', 1.0001, 12101);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source)
    VALUES ('rec', 'brk', 'sx', '2025-01-03', 'transfer', 'receive', 1.0001, 0, 'x', 'broker')`).run();
  const entry = { accountId: 'brk', securityId: 'sx', acquiredOn: '2024-12-05', receivedId: 'rec' };
  for (const [quantity, costCents] of [[1, 12100], [0.0001, 1]]) {
    assert.equal((await send('POST', '/v1/tax/lots', { ...entry, quantity, costCents })).statusCode, 201);
  }
  assert.deepEqual(buildLots(db, AS_OF).lots.map((l) => l.status), ['entered', 'entered']);
});

test('planSale blocks when any taken lot is unverified', () => {
  const lot = (id: string, status: Lot['status'], acquiredOn: string | null, quantity: number, costCents: number, accountId = 'brk'): Lot =>
    ({ id, accountId, securityId: 'sx', ticker: 'SYNA', acquiredOn, quantity, costCents, status });
  const lots = [lot('k2', 'known', '2025-01-01', 4, 60000), lot('u', 'unverified', null, 5, 0), lot('k1', 'known', '2024-01-01', 3, 30000), lot('o', 'known', '2020-01-01', 9, 1, 'roth')];
  const take = (r: ReturnType<typeof planSale>) => [r.taken.map((t) => [t.id, t.takeQuantity]), r.blocked !== null];
  assert.deepEqual(take(planSale(lots, 'fifo', 'brk', 'sx', 2)), [[['u', 2]], true]);
  assert.deepEqual(take(planSale(lots, 'hifo', 'brk', 'sx', 2)), [[['u', 2]], true]);
  assert.deepEqual(take(planSale(lots, 'fifo', 'brk', 'sx', 7)), [[['u', 5], ['k1', 2]], true]);
  assert.deepEqual(take(planSale(lots, 'specific', 'brk', 'sx', 5, ['k2', 'k1'])), [[['k2', 4], ['k1', 1]], false]);
  assert.deepEqual(take(planSale(lots, 'specific', 'brk', 'sx', 8, ['k2', 'k1'])), [[['k2', 4], ['k1', 3]], true]);
  const known = lots.filter((l) => l.status === 'known');
  assert.deepEqual(take(planSale(known, 'fifo', 'brk', 'sx', 4)), [[['k1', 3], ['k2', 1]], false]);
  assert.deepEqual(take(planSale(known, 'hifo', 'brk', 'sx', 4)), [[['k2', 4]], false]);
  // only the specific method lets the owner pick
  assert.deepEqual(take(planSale(known, 'fifo', 'brk', 'sx', 4, ['k2'])), [[['k1', 3], ['k2', 1]], false]);
  assert.deepEqual(take(planSale(known, 'fifo', 'brk', 'sx', 8)), [[['k1', 3], ['k2', 4]], true]);
});

test('a history that adds up to more shares than held makes the position unverified', () => {
  const { db } = setup();
  // 2 bought, 1 held (a missed outflow, or holdings synced before the trades): the extra share must not be planned for a sale
  buy(db, 'brk', 'sx', '2025-01-02', 2, 20000);
  holding(db, 'brk', 'sx', 1, 10000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual(r.lots.map((l) => [l.status, l.quantity, l.entryId]), [['unverified', 2, undefined]]);
  assert.deepEqual(r.mismatched, [{ accountId: 'brk', securityId: 'sx', ticker: 'SYNA' }]);
  assert.notEqual(planSale(r.lots, 'fifo', 'brk', 'sx', 1).blocked, null);
});

test('pre-history shares past sales took are unresolved until a lot is entered, a fully sold position too', async () => {
  const { db, get, send } = setup();
  // 10 held before the history, all sold: no lot left to show, but the sale's cost is unknown
  sell(db, 'brk', 'sx', '2025-02-01', 10, 100000);
  const before = (await get('/v1/tax/lots')).json();
  assert.deepEqual([before.lots, before.unresolved], [[], [{ accountId: 'brk', securityId: 'sx', ticker: 'SYNA', quantity: 10 }]]);
  assert.deepEqual(before.sales.map((s: { term: string }) => s.term), ['unknown']);
  assert.equal(before.lots.some((l: object) => 'base' in l || 'replaced' in l), false);
  const entered = await send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sx', acquiredOn: '2020-05-01', quantity: 10, costCents: 60000 });
  assert.equal(entered.statusCode, 201);
  const after = buildLots(db, AS_OF);
  assert.deepEqual(after.unresolved, []);
  assert.deepEqual(after.sales.map(brief), [['2025-02-01', 10, 100000, 60000, '2020-05-01', 'long']]);
});

test('unresolved is the whole pre-history quantity, held shares too, and a transfer out is no sale', async () => {
  const { db, get, send } = setup();
  // 10 held before the history, 4 sold, 6 still held
  holding(db, 'brk', 'sx', 6, 60000);
  sell(db, 'brk', 'sx', '2025-02-01', 4, 40000);
  const before = (await get('/v1/tax/lots')).json();
  assert.deepEqual(before.unresolved, [{ accountId: 'brk', securityId: 'sx', ticker: 'SYNA', quantity: 10 }]);
  assert.equal((await send('POST', '/v1/tax/lots', { accountId: 'brk', securityId: 'sx', acquiredOn: '2020-05-01', quantity: 10, costCents: 50000 })).statusCode, 201);
  const after = buildLots(db, AS_OF);
  assert.deepEqual(after.unresolved, []);
  assert.deepEqual(after.sales.map(brief), [['2025-02-01', 4, 40000, 20000, '2020-05-01', 'long']]);
  // pre-history shares only transferred out: nothing sold, nothing unresolved
  security(db, 'sz', 'SYNC');
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES ('t1', 'brk', 'sz', '2025-03-01', 'transfer', 'transfer', -3, 0, 'x')").run();
  holding(db, 'brk', 'sz', 2, 2000);
  assert.deepEqual(buildLots(db, AS_OF).unresolved, []);
});

test('an entered lot is never sold before its date, and washes a loss like a bought one', () => {
  const { db } = setup();
  // 5 held before the history; the owner says they were bought 2025-05-25, after a sale of other pre-history shares
  holding(db, 'brk', 'sx', 5, 50000);
  sell(db, 'brk', 'sx', '2025-02-01', 3, 30000);
  db.prepare("INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents) VALUES ('e1', 'brk', 'sx', '2025-05-25', 5, 50000)").run();
  // a loss sale in another taxable account 7 days after the entered buy: the entered shares replace them
  seedAccount(db, { id: 'brk2', type: 'investment', subtype: 'brokerage' });
  buy(db, 'brk2', 'sx', '2025-01-02', 2, 40000);
  sell(db, 'brk2', 'sx', '2025-06-01', 2, 20000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual(r.sales.filter((s) => s.accountId === 'brk2').map((s) => s.washDisallowedCents), [20000]);
  // the February sale took the unverified pre-history shares, not the entered lot
  assert.deepEqual(r.sales.filter((s) => s.securityId === 'sx' && s.accountId === 'brk').map(brief), [['2025-02-01', 3, 30000, 30000, null, 'unknown']]);
  assert.deepEqual(r.unresolved, [{ accountId: 'brk', securityId: 'sx', ticker: 'SYNA', quantity: 3 }]);
  assert.ok(r.lots.some((l) => l.id === 'e1' && l.status === 'entered'));
});

test('wash split ids name the sale, so a sync adding unrelated rows keeps them', () => {
  const { db } = setup();
  buy(db, 'brk', 'sx', '2025-01-02', 2, 20000);
  sell(db, 'brk', 'sx', '2025-06-01', 2, 14000);
  const rep = buy(db, 'brk', 'sx', '2025-06-05', 5, 35000);
  const ids = () => buildLots(db, AS_OF).lots.filter((l) => l.securityId === 'sx').map((l) => l.id).sort();
  const first = ids();
  security(db, 'sy', 'SYNB');
  buy(db, 'brk', 'sy', '2025-01-02', 1, 100);
  sell(db, 'brk', 'sy', '2025-03-01', 1, 50);
  assert.deepEqual(ids(), first);
  assert.ok(first.includes(rep) && first.some((id) => id.startsWith(`${rep}:w`)), first.join());
});

test('basisMatched tells a method that reproduces the basis from FIFO by default', () => {
  const { db } = setup();
  twoLotsOneSale(db, 80000);
  security(db, 'sy', 'SYNB');
  seedAccount(db, { id: 'brk2', type: 'investment', subtype: 'brokerage' });
  buy(db, 'brk2', 'sy', '2024-03-01', 10, 100000);
  holding(db, 'brk2', 'sy', 10, 55555);
  const r = buildLots(db, AS_OF);
  assert.deepEqual([r.methods.brk, r.basisMatched.brk, r.methods.brk2, r.inferred.brk2, r.basisMatched.brk2], ['hifo', true, 'fifo', true, false]);
  assert.deepEqual(r.basisUnavailable, { brk: false, brk2: false, roth: true });
});

test('only clean positions contribute to method inference when another holding is mismatched', () => {
  const { db } = setup();
  security(db, 'Quill', 'SYNQ');
  buy(db, 'brk', 'Quill', '2024-03-01', 2, 20000);
  holding(db, 'brk', 'Quill', 1, 10000);
  const alone = buildLots(db, AS_OF);
  assert.deepEqual([alone.methods.brk, alone.basisMatched.brk, alone.basisUnavailable.brk], ['fifo', false, true]);
  twoLotsOneSale(db, 80000);
  const both = buildLots(db, AS_OF);
  assert.deepEqual([both.methods.brk, both.basisMatched.brk, both.basisUnavailable.brk], ['hifo', true, false]);
});

test('lots omit the optional basis flag when every account has usable basis', () => {
  const { db } = setup();
  twoLotsOneSale(db, 80000);
  buy(db, 'roth', 'sx', '2024-01-10', 1, 10000);
  holding(db, 'roth', 'sx', 1, 10000);
  assert.ok(!('basisUnavailable' in lotsView(buildLots(db, AS_OF))));
});

test('FIFO defaults without a basis match when every holding lacks a broker basis or has unverified shares', () => {
  const { db } = setup();
  buy(db, 'brk', 'sx', '2024-03-01', 10, 100000);
  holding(db, 'brk', 'sx', 10, null);
  security(db, 'Quill', 'SYNQ');
  holding(db, 'brk', 'Quill', 2, 20000);
  const view = () => TaxLots.parse(lotsView(buildLots(db, AS_OF)));
  const r = view();
  assert.deepEqual([r.methods.brk, r.inferred.brk, r.basisMatched.brk, r.basisUnavailable?.brk], ['fifo', true, false, true]);
  buy(db, 'brk', 'Quill', '2024-03-01', 2, 20000);
  const known = view();
  assert.deepEqual([known.basisMatched.brk, known.basisUnavailable?.brk], [true, false]);
});

test('planSale: a lot chosen twice blocks; FIFO goes by the buy date, not a wash-tacked one', () => {
  const lot = (id: string, acquiredOn: string, boughtOn: string) => ({ id, accountId: 'brk', securityId: 'sx', ticker: 'SYNA', acquiredOn, quantity: 2,
    costCents: 200, status: 'known' as const, boughtOn, base: id, replaced: false });
  const lots = [lot('a', '2025-01-01', '2025-01-01'), lot('b', '2024-06-01', '2025-03-01')];
  assert.match(planSale(lots, 'specific', 'brk', 'sx', 4, ['a', 'a']).blocked ?? '', /more than once/);
  assert.deepEqual(planSale(lots, 'fifo', 'brk', 'sx', 2).taken.map((t) => t.id), ['a']);
  assert.match(planSale(lots, 'fifo', 'brk', 'sx', 4.3).blocked ?? '', /^Only 4 shares/);
});

test("a removed bank's realized sales still count; its positions leave the lots; an account the owner hid stays", () => {
  const { db } = setup();
  db.prepare("INSERT INTO items (id, plaid_item_id, institution_name, access_token_enc, removed_at) VALUES ('it', 'pit', 'Synthetic Bank', 'x', 'x')").run();
  seedAccount(db, { id: 'gone', itemId: 'it', type: 'investment', subtype: 'brokerage' });
  seedAccount(db, { id: 'hid', type: 'investment', subtype: 'brokerage', hidden: true });
  for (const a of ['gone', 'hid']) { buy(db, a, 'sx', '2024-03-01', 2, 20000); holding(db, a, 'sx', 1, 10000); }
  sell(db, 'gone', 'sx', '2026-02-01', 1, 15000);
  const r = buildLots(db, AS_OF);
  assert.deepEqual([...new Set(r.lots.map((l) => l.accountId))], ['hid']);
  assert.deepEqual(r.sales.map((x) => [x.date, x.proceedsCents, x.costCents]), [['2026-02-01', 15000, 10000]]);
});
