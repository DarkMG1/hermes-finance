import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { getNetWorth, inTransit, localDay, snapshotBalances } from '../src/networth.ts';
import { addDays } from '../src/days.ts';
import { syncItem } from '../src/sync/run.ts';
import { AUTH, makeTestDeps, seedAccount, seedCategory, seedItem, seedTxn } from './helpers.ts';
import type { Db } from '../src/db.ts';

const rows = (db: Db) => db.prepare('SELECT account_id, date, balance_cents FROM balance_snapshots ORDER BY account_id, date').all();

test('estimated totals exclude unpriced positions, retain sale cash, and agree across filters', async () => {
  const { deps } = makeTestDeps();
  const { db } = deps;
  seedAccount(db, { id: 'inv', type: 'investment', balanceCents: 45000 });
  seedAccount(db, { id: 'chk', balanceCents: 1000 });
  db.prepare(`INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES
    ('fund', 'Synthetic A Fund', 'SYNA', 'etf', 0, 's'),
    ('option', 'Synthetic Option', 'SYNX', 'derivative', 0, 's'),
    ('cash', 'Synthetic Dollar', NULL, 'cash', 1, 's')`).run();
  db.prepare("INSERT INTO holding_syncs VALUES ('inv', '2026-03-15')").run();
  db.prepare(`INSERT INTO holding_snapshots VALUES
    ('inv', 'fund', '2026-03-15', 3, 30000), ('inv', 'cash', '2026-03-15', 13000, 13000)`).run();
  db.prepare("INSERT INTO security_prices (ticker, date, close_cents) VALUES ('SYNA', '2026-03-09', 10000), ('SYNX', '2026-03-09', 99999)").run();
  db.prepare(`INSERT INTO investment_transactions VALUES
    ('buy', 'inv', 'option', '2026-03-10', 'buy', 'buy', 2, 14000, 7000, 's', NULL, NULL),
    ('sell', 'inv', 'option', '2026-03-13', 'sell', 'sell', -2, -8000, 4000, 's', NULL, NULL)`).run();
  db.prepare("INSERT INTO balance_snapshots VALUES ('inv', '2026-03-15', 45000), ('chk', '2026-03-15', 1000)").run();
  const inv = getNetWorth(db, 'all', '2026-03-15', { type: 'investment' });
  assert.deepEqual(inv.points.map((p) => p.netWorthCents), [35000, 35000, 35000, 43000, 43000, 45000]);
  assert.deepEqual(inv.excluded, { through: '2026-03-12', positions: 1 });
  assert.equal(inv.currentCents, 45000);
  assert.equal(inv.changeCents, 10000);
  const all = getNetWorth(db, 'all', '2026-03-15');
  assert.deepEqual(all.points.map((p) => p.netWorthCents), [36000, 36000, 36000, 44000, 44000, 46000]);
  assert.deepEqual(all.excluded, inv.excluded);
  assert.deepEqual(getNetWorth(db, 'all', '2026-03-15', { accountIds: ['inv'] }), inv);
  assert.equal('excluded' in getNetWorth(db, 'all', '2026-03-15', { accountIds: ['chk'] }), false);
  assert.equal('excluded' in getNetWorth(db, '1m', '2026-04-13', { type: 'investment' }), false);
  const app = buildApp(deps);
  const history = await app.inject({ method: 'GET', url: '/v1/investments/history?range=all', headers: AUTH });
  assert.deepEqual(history.json(), inv);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/net-worth?range=all', headers: AUTH })).json(), all);
  await app.close();
});

test('localDay is the process-local date', () => {
  const saved = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    assert.equal(localDay(new Date('2026-03-15T03:00:00Z')), '2026-03-14');
    process.env.TZ = 'UTC';
    assert.equal(localDay(new Date('2026-03-15T03:00:00Z')), '2026-03-15');
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
});

test('snapshotBalances writes every account with a balance and overwrites the same day', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'a1', balanceCents: 1000 });
  seedAccount(deps.db, { id: 'a2', type: 'credit', balanceCents: 300, hidden: true });
  seedAccount(deps.db, { id: 'a3' });
  snapshotBalances(deps.db, '2026-03-14');
  deps.db.prepare("UPDATE accounts SET balance_current_cents = 1500 WHERE id = 'a1'").run();
  snapshotBalances(deps.db, '2026-03-14');
  snapshotBalances(deps.db, '2026-03-15');
  assert.deepEqual(rows(deps.db), [
    { account_id: 'a1', date: '2026-03-14', balance_cents: 1500 },
    { account_id: 'a1', date: '2026-03-15', balance_cents: 1500 },
    { account_id: 'a2', date: '2026-03-14', balance_cents: 300 },
    { account_id: 'a2', date: '2026-03-15', balance_cents: 300 },
  ]);
});

test('a successful sync snapshots today; a failed sync writes nothing', async () => {
  const { deps, plaid } = makeTestDeps();
  seedItem(deps, { id: 'i1', plaidItemId: 'pi1', institutionName: 'Synthetic Bank', accessToken: 'tok' });
  plaid.queueSync([{ added: [], modified: [], removed: [], nextCursor: 'c1', hasMore: false }]);
  plaid.accounts = [{ accountId: 'pa1', name: 'Synthetic Checking', mask: '0001', type: 'depository', subtype: 'checking', currentBalance: 12.34, availableBalance: null }];
  const ok = await syncItem(deps, 'i1');
  assert.equal(ok.result, 'ok');
  const written = rows(deps.db) as { date: string; balance_cents: number }[];
  assert.deepEqual(written.map((r) => [r.date, r.balance_cents]), [[localDay(deps.now()), 1234]]);
  plaid.queueSync([{ added: [], modified: [], removed: [], nextCursor: 'c2', hasMore: false }]);
  plaid.accounts = [{ accountId: 'pa1', name: 'Synthetic Checking', mask: '0001', type: 'depository', subtype: 'checking', currentBalance: 20, availableBalance: null }];
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.deepEqual((rows(deps.db) as { date: string; balance_cents: number }[]).map((r) => [r.date, r.balance_cents]), [[localDay(deps.now()), 2000]]);
  deps.db.prepare('DELETE FROM balance_snapshots').run();
  plaid.failNextSync('INSTITUTION_DOWN');
  const failed = await syncItem(deps, 'i1');
  assert.notEqual(failed.result, 'ok');
  assert.deepEqual(rows(deps.db), []);
});

test('an Apple Card import snapshots the card balance', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  const csv = 'Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By\n'
    + '03/01/2026,03/02/2026,SYNTHETIC SHOP,Synthetic Shop,Shopping,Purchase,9.99,Synthetic Person';
  const res = await app.inject({ method: 'POST', url: '/v1/imports/apple-card', headers: { ...AUTH, 'idempotency-key': 'nw-ac' }, payload: { csv } });
  assert.equal(res.statusCode, 200);
  const accountId = (res.json() as { accountId: string }).accountId;
  assert.deepEqual(rows(deps.db), [{ account_id: accountId, date: localDay(deps.now()), balance_cents: 999 }]);
});

const snap = (db: Db, accountId: string, date: string, cents: number) =>
  db.prepare('INSERT INTO balance_snapshots (account_id, date, balance_cents) VALUES (?, ?, ?)').run(accountId, date, cents);

test('history advances calendar days across years below 100', () => {
  const { deps: { db } } = makeTestDeps();
  seedAccount(db, { id: 'a1', balanceCents: 100 });
  snap(db, 'a1', '0099-12-31', 100);
  assert.equal(addDays('0099-12-31', 1), '0100-01-01');
  assert.deepEqual(getNetWorth(db, 'all', '0100-01-02').points.map((p) => p.date), ['0099-12-31', '0100-01-01', '0100-01-02']);
});

test('history carries balances forward, subtracts credit, and skips hidden accounts', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 5000 });
  seedAccount(deps.db, { id: 'card', type: 'credit', balanceCents: 700 });
  seedAccount(deps.db, { id: 'old', balanceCents: 9999, hidden: true });
  seedAccount(deps.db, { id: 'loan', type: 'loan', balanceCents: 200 });
  snap(deps.db, 'chk', '2026-03-10', 4000);
  snap(deps.db, 'old', '2026-03-10', 9999);
  snap(deps.db, 'card', '2026-03-11', 500);
  snap(deps.db, 'loan', '2026-03-12', 300);
  snap(deps.db, 'chk', '2026-03-13', 5000);
  snap(deps.db, 'loan', '2026-03-13', 200);
  const h = getNetWorth(deps.db, '1m', '2026-03-14');
  assert.deepEqual(h.points, [
    { date: '2026-03-10', netWorthCents: 3200 },
    { date: '2026-03-11', netWorthCents: 3200 },
    { date: '2026-03-12', netWorthCents: 3200 },
    { date: '2026-03-13', netWorthCents: 4300 },
    { date: '2026-03-14', netWorthCents: 4300 },
  ]);
  assert.equal(h.currentCents, 4300);
  assert.equal(h.changeCents, 1100);
  assert.equal(h.estimatedThrough, '2026-03-11');
});

test('the window starts at today minus the range, clamped to the month end and to the first snapshot', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 100 });
  snap(deps.db, 'chk', '2025-12-01', 100);
  snap(deps.db, 'chk', '2026-03-01', 300);
  const month = getNetWorth(deps.db, '1m', '2026-03-31');
  assert.equal(month.points[0]?.date, '2026-02-28');
  assert.equal(month.points.length, 32);
  assert.equal(month.points[0]?.netWorthCents, 100, 'an earlier snapshot carries into the window');
  assert.equal(month.changeCents, 200);
  assert.equal(getNetWorth(deps.db, '3m', '2026-03-31').points[0]?.date, '2025-12-31');
  const all = getNetWorth(deps.db, 'all', '2026-03-31');
  assert.equal(all.points[0]?.date, '2025-12-01');
  assert.equal(getNetWorth(deps.db, '1y', '2026-03-31').points[0]?.date, '2025-12-01', 'clamped to the first snapshot');
  assert.equal(month.estimatedThrough, null);
});

test('a range longer than the history returns only the days that exist', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 100 });
  snap(deps.db, 'chk', '2026-03-14', 100);
  snap(deps.db, 'chk', '2026-03-15', 150);
  const h = getNetWorth(deps.db, '1y', '2026-03-15');
  assert.deepEqual(h.points.map((p) => p.date), ['2026-03-14', '2026-03-15']);
});

test('no snapshots: no points, the live figure, no change', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 2500 });
  seedAccount(deps.db, { id: 'loan', type: 'loan', balanceCents: 1000 });
  assert.deepEqual(getNetWorth(deps.db, 'all', '2026-03-15'), { points: [], currentCents: 1500, changeCents: 0, estimatedThrough: null });
});

test('GET /v1/net-worth validates the range', async () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 100 });
  snap(deps.db, 'chk', localDay(deps.now()), 100);
  const app = buildApp(deps);
  const ok = await app.inject({ method: 'GET', url: '/v1/net-worth?range=3m', headers: AUTH });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal(ok.json().currentCents, 100);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/net-worth?range=2w', headers: AUTH })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/net-worth', headers: AUTH })).statusCode, 400);
});

test('rebuilds checking, credit and loan from transactions; investments stay flat', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 10000 });
  seedAccount(deps.db, { id: 'card', type: 'credit', balanceCents: 1500 });
  seedAccount(deps.db, { id: 'loan', type: 'loan', balanceCents: 20000 });
  seedAccount(deps.db, { id: 'inv', type: 'investment', balanceCents: 50000 });
  snap(deps.db, 'chk', '2026-03-14', 10000);
  snap(deps.db, 'card', '2026-03-14', 1500);
  snap(deps.db, 'loan', '2026-03-14', 20000);
  snap(deps.db, 'inv', '2026-03-14', 50000);
  seedTxn(deps.db, { id: 't0', accountId: 'chk', date: '2026-03-10', amountCents: 100 });
  seedTxn(deps.db, { id: 't1', accountId: 'chk', date: '2026-03-12', amountCents: 5000 });
  seedTxn(deps.db, { id: 't2', accountId: 'chk', date: '2026-03-13', amountCents: -2000 });
  seedTxn(deps.db, { id: 't3', accountId: 'chk', date: '2026-03-14', amountCents: -500 });
  seedTxn(deps.db, { id: 't4', accountId: 'chk', date: '2026-03-13', amountCents: -9999, pending: true });
  seedTxn(deps.db, { id: 't5', accountId: 'chk', date: '2026-03-13', amountCents: -7777, removedAt: '2026-03-14T00:00:00Z' });
  seedTxn(deps.db, { id: 't6', accountId: 'card', date: '2026-03-13', amountCents: -1000 });
  seedTxn(deps.db, { id: 't7', accountId: 'card', date: '2026-03-14', amountCents: 500 });
  seedTxn(deps.db, { id: 't8', accountId: 'loan', date: '2026-03-12', amountCents: 1000 });
  seedTxn(deps.db, { id: 't9', accountId: 'inv', date: '2026-03-12', amountCents: -3000 });
  // 03-10..03-14: checking 7500 / 7500 / 12500 / 10500 / 10000; card -1000 / -1000 / -1000 / -2000 / -1500;
  // loan -21000 / -21000 / -20000 / -20000 / -20000; investment 50000
  const expected = [
    { date: '2026-03-10', netWorthCents: 35500 },
    { date: '2026-03-11', netWorthCents: 35500 },
    { date: '2026-03-12', netWorthCents: 41500 },
    { date: '2026-03-13', netWorthCents: 38500 },
    { date: '2026-03-14', netWorthCents: 38500 },
    { date: '2026-03-15', netWorthCents: 38500 },
  ];
  const all = getNetWorth(deps.db, 'all', '2026-03-15');
  assert.deepEqual(all.points, expected);
  assert.equal(all.currentCents, 38500);
  assert.equal(all.changeCents, 3000);
  assert.equal(all.estimatedThrough, '2026-03-13');
  assert.deepEqual(getNetWorth(deps.db, '1y', '2026-03-15').points, expected, '1y reaches back before the first snapshot');
});

test('an account linked later is estimated before its own first snapshot', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 1000 });
  seedAccount(deps.db, { id: 'new', balanceCents: 3000 });
  snap(deps.db, 'chk', '2026-03-10', 1000);
  snap(deps.db, 'chk', '2026-03-15', 1000);
  snap(deps.db, 'new', '2026-03-14', 3000);
  seedTxn(deps.db, { id: 'open', accountId: 'new', date: '2026-03-12', amountCents: 3000 });
  const h = getNetWorth(deps.db, 'all', '2026-03-15');
  assert.deepEqual(h.points.map((p) => p.netWorthCents), [1000, 1000, 4000, 4000, 4000, 4000], 'the opening deposit means 0 before it');
  assert.equal(h.points[0]?.date, '2026-03-10');
  assert.equal(h.estimatedThrough, '2026-03-13');
});

test('real snapshots win and later transactions are ignored', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 1200 });
  snap(deps.db, 'chk', '2026-03-12', 1000);
  snap(deps.db, 'chk', '2026-03-14', 1200);
  seedTxn(deps.db, { id: 'late', accountId: 'chk', date: '2026-03-13', amountCents: 5000 });
  const h = getNetWorth(deps.db, 'all', '2026-03-15');
  assert.deepEqual(h.points, [
    { date: '2026-03-12', netWorthCents: 1000 },
    { date: '2026-03-13', netWorthCents: 1000 },
    { date: '2026-03-14', netWorthCents: 1200 },
    { date: '2026-03-15', netWorthCents: 1200 },
  ]);
  assert.equal(h.estimatedThrough, null);
});

test('hidden accounts and flat types never move the start', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 100 });
  seedAccount(deps.db, { id: 'old', balanceCents: 900, hidden: true });
  seedAccount(deps.db, { id: 'inv', type: 'investment', balanceCents: 500 });
  seedAccount(deps.db, { id: 'nosnap', balanceCents: 700 });
  snap(deps.db, 'chk', '2026-03-14', 100);
  snap(deps.db, 'old', '2026-03-14', 900);
  snap(deps.db, 'inv', '2026-03-14', 500);
  seedTxn(deps.db, { id: 'h1', accountId: 'old', date: '2026-02-01', amountCents: 900 });
  seedTxn(deps.db, { id: 'i1', accountId: 'inv', date: '2026-02-02', amountCents: 500 });
  seedTxn(deps.db, { id: 'n1', accountId: 'nosnap', date: '2026-02-03', amountCents: 700 });
  const h = getNetWorth(deps.db, 'all', '2026-03-15');
  assert.deepEqual(h.points, [{ date: '2026-03-14', netWorthCents: 600 }, { date: '2026-03-15', netWorthCents: 600 }]);
});

test('a window that starts inside the estimate carries the moves before it', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 10000 });
  snap(deps.db, 'chk', '2026-03-14', 10000);
  seedTxn(deps.db, { id: 'feb', accountId: 'chk', date: '2026-02-01', amountCents: 4000 });
  seedTxn(deps.db, { id: 'mar', accountId: 'chk', date: '2026-03-01', amountCents: -1000 });
  // 7000 before Feb 1, 11000 from Feb 1, 10000 from Mar 1
  const h = getNetWorth(deps.db, '1m', '2026-03-15');
  assert.deepEqual(h.points[0], { date: '2026-02-15', netWorthCents: 11000 });
  assert.equal(h.points.find((p) => p.date === '2026-03-01')?.netWorthCents, 10000);
  assert.equal(h.points.length, 29);
  assert.equal(h.currentCents, 10000);
  assert.equal(h.changeCents, -1000);
  assert.equal(h.estimatedThrough, '2026-03-13');
});

test('a snapshot dated after today is ignored, with its transactions', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk', balanceCents: 1000 });
  seedAccount(deps.db, { id: 'new', balanceCents: 3000 });
  snap(deps.db, 'chk', '2026-03-10', 1000);
  snap(deps.db, 'new', '2026-03-16', 3000);
  seedTxn(deps.db, { id: 'open', accountId: 'new', date: '2026-03-12', amountCents: 3000 });
  const h = getNetWorth(deps.db, 'all', '2026-03-15');
  assert.deepEqual(h.points.map((p) => p.netWorthCents), [1000, 1000, 1000, 1000, 1000, 1000]);
  assert.equal(h.points[0]?.date, '2026-03-10');
  assert.equal(h.currentCents, 1000);
  assert.equal(h.changeCents, 0);
  assert.equal(h.estimatedThrough, null);
});

test('net worth probes a missing investment estimate once per account', (t) => {
  const { deps: { db } } = makeTestDeps();
  seedAccount(db, { id: 'inv', type: 'investment', balanceCents: 100 });
  for (const day of ['2026-03-01', '2026-03-02', '2026-03-03']) snap(db, 'inv', day, 100);
  const prepare = db.prepare.bind(db);
  let probes = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('MIN(date) AS d FROM holding_syncs')) probes += 1;
    return prepare(sql);
  });
  assert.equal(getNetWorth(db, '1m', '2026-03-15').currentCents, 100);
  assert.equal(probes, 1);
});

const PAYMENT = { bankDescription: 'SYNTHETIC CARD PAYMENT', plaidCategory: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' };

const transit = (db: Db) => inTransit(db, '2026-12-31');

/** A linked checking account and a card paid from it once on 2026-02-10, both with a first snapshot on `first` (none when null). */
function paidBefore(first: string | null = '2026-01-01') {
  const { deps } = makeTestDeps();
  const { db } = deps;
  seedItem(deps, { id: 'it', plaidItemId: 'pit', institutionName: 'Synthetic Bank', accessToken: 'x' });
  seedAccount(db, { id: 'chk', itemId: 'it', balanceCents: 0 });
  seedAccount(db, { id: 'card', type: 'credit', balanceCents: 0 });
  seedTxn(db, { id: 'p0', accountId: 'card', date: '2026-02-10', amountCents: 100, ...PAYMENT });
  seedTxn(db, { id: 'd0', accountId: 'chk', date: '2026-02-11', amountCents: -100, ...PAYMENT });
  if (first) for (const id of ['chk', 'card']) snap(db, id, first, 0);
  return { deps, db };
}

test('a card payment shows no net worth spike before or after its checking debit posts; a pending debit does not match', async () => {
  const { deps, db } = paidBefore();
  deps.now = () => new Date('2026-03-14T12:00:00');
  db.prepare("UPDATE accounts SET balance_current_cents = 10000 WHERE id = 'chk'").run();
  snap(db, 'chk', '2026-03-13', 10000);
  snap(db, 'card', '2026-03-13', 3000);
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-14', amountCents: 3000, ...PAYMENT });
  snap(db, 'chk', '2026-03-14', 10000);
  snap(db, 'card', '2026-03-14', 0);
  assert.deepEqual(getNetWorth(db, 'all', '2026-03-14').points.slice(-2).map((p) => p.netWorthCents), [7000, 7000]);
  assert.equal((await buildApp(deps).inject({ method: 'GET', url: '/v1/home', headers: AUTH })).json().netWorthCents, 7000);
  seedTxn(db, { id: 'pend', accountId: 'chk', date: '2026-03-15', amountCents: -3000, pending: true, ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-16', amountCents: -3000, ...PAYMENT });
  for (const [day, chk] of [['2026-03-15', 10000], ['2026-03-16', 7000], ['2026-03-17', 7000]] as const) {
    snap(db, 'chk', day, chk);
    snap(db, 'card', day, 0);
  }
  assert.deepEqual(getNetWorth(db, 'all', '2026-03-17').points.slice(-5).map((p) => p.netWorthCents), [7000, 7000, 7000, 7000, 7000]);
});

test('an unmatched card payment is in transit for 7 days only after the card was paid from a linked account; one debit matches one payment', () => {
  const { db } = paidBefore();
  seedTxn(db, { id: 'p1', accountId: 'card', date: '2026-03-10', amountCents: 500, ...PAYMENT });
  seedTxn(db, { id: 'p2', accountId: 'card', date: '2026-03-11', amountCents: 500, ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-12', amountCents: -500, ...PAYMENT });
  // the nearer payment (p2) takes the debit; p1 is held 7 days from 03-10
  assert.deepEqual(['2026-03-10', '2026-03-11', '2026-03-12', '2026-03-16', '2026-03-17'].map(transit(db)), [500, 1000, 500, 500, 0]);
  // a card never paid from a linked account (or not in 120 days): no debit is coming, no adjustment
  seedAccount(db, { id: 'card2', type: 'credit', balanceCents: 0 });
  snap(db, 'card2', '2026-01-01', 0);
  seedTxn(db, { id: 'lone', accountId: 'card2', date: '2026-03-20', amountCents: 900, ...PAYMENT });
  seedTxn(db, { id: 'late', accountId: 'card', date: '2026-08-01', amountCents: 900, ...PAYMENT });
  assert.deepEqual(['2026-03-20', '2026-08-01'].map(transit(db)), [0, 0]);
});

test('only a payment-like debit matches, by bank dates; a pending card payment is never in transit', () => {
  const { db } = paidBefore();
  seedCategory(db, { id: 'c-shop', name: 'Synthetic Shopping' });
  seedTxn(db, { id: 'p1', accountId: 'card', date: '2026-03-10', amountCents: 700, ...PAYMENT });
  seedTxn(db, { id: 'buy', accountId: 'chk', date: '2026-03-11', amountCents: -700, categoryId: 'c-shop', plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-13', amountCents: -700, plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  db.prepare("UPDATE transactions SET bank_date = date, date = '2026-03-30', date_owner_set = 1 WHERE id IN ('p1', 'debit')").run();
  seedTxn(db, { id: 'pend', accountId: 'card', date: '2026-03-10', amountCents: 300, pending: true, ...PAYMENT });
  assert.deepEqual(['2026-03-10', '2026-03-12', '2026-03-13', '2026-03-30'].map(transit(db)), [700, 700, 0, 0]);
});

test('an imported card payment counts from the day it reached Hermes: today, not its weeks-old date; an old matched one never', () => {
  const { db } = paidBefore();
  const seen = (id: string, at: string) => db.prepare('UPDATE transactions SET created_at = ? WHERE id = ?').run(at, id);
  seedTxn(db, { id: 'old', accountId: 'card', date: '2026-02-20', amountCents: 400, ...PAYMENT });
  seedTxn(db, { id: 'old-debit', accountId: 'chk', date: '2026-02-21', amountCents: -400, ...PAYMENT });
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-11', amountCents: 600, ...PAYMENT });
  seen('old', '2026-03-14T12:00:00');
  seen('pay', '2026-03-14T12:00:00');
  // the old one's debit came first: the card showed it only on import, so the debit is added back until then
  assert.deepEqual(['2026-02-20', '2026-02-21', '2026-03-01', '2026-03-13', '2026-03-14', '2026-03-17'].map(transit(db)),
    [0, -400, -400, -400, 600, 600]);
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-15', amountCents: -600, ...PAYMENT });
  assert.deepEqual(['2026-03-14', '2026-03-15'].map(transit(db)), [600, 0]);
});

test('a Plaid card payment keeps the total flat whichever side posts first', () => {
  for (const [cardDay, debitDay] of [['2026-03-10', '2026-03-12'], ['2026-03-12', '2026-03-10']] as const) {
    const { db } = paidBefore();
    seedTxn(db, { id: 'pay', accountId: 'card', date: cardDay, amountCents: 3000, ...PAYMENT });
    seedTxn(db, { id: 'debit', accountId: 'chk', date: debitDay, amountCents: -3000, ...PAYMENT });
    for (const day of ['2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13']) {
      snap(db, 'chk', day, day < debitDay ? 10000 : 7000);
      snap(db, 'card', day, day < cardDay ? 3000 : 0);
    }
    const points = getNetWorth(db, 'all', '2026-03-13').points.filter((p) => p.date >= '2026-03-09');
    assert.deepEqual(points.map((p) => p.netWorthCents), [7000, 7000, 7000, 7000, 7000], cardDay);
  }
});

test('a card-payment debit with no card row yet is added back for 7 days only when the account paid a linked card before', () => {
  const { db } = paidBefore();
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-10', amountCents: -800, ...PAYMENT });
  seedTxn(db, { id: 'transfer', accountId: 'chk', date: '2026-03-10', amountCents: -900, plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  assert.deepEqual(['2026-03-09', '2026-03-10', '2026-03-16', '2026-03-17'].map(transit(db)), [0, -800, -800, 0]);
  const { deps: { db: fresh } } = makeTestDeps();
  fresh.prepare("INSERT INTO items (id, plaid_item_id, institution_name, access_token_enc) VALUES ('it', 'pit', 'Synthetic Bank', 'x')").run();
  seedAccount(fresh, { id: 'chk', itemId: 'it', balanceCents: 0 });
  seedAccount(fresh, { id: 'card', type: 'credit', balanceCents: 0 });
  for (const id of ['chk', 'card']) snap(fresh, id, '2026-01-01', 0);
  seedTxn(fresh, { id: 'debit', accountId: 'chk', date: '2026-03-10', amountCents: -800, ...PAYMENT });
  seedTxn(fresh, { id: 'pay', accountId: 'card', date: '2026-03-20', amountCents: 500, ...PAYMENT });
  assert.deepEqual(['2026-03-10', '2026-03-20'].map(transit(fresh)), [0, 0], 'no evidence either way: no adjustment');
});

test('payments already on the books when an account is linked or first imported count on their bank dates: history stays flat', () => {
  for (const cardItem of ['it', undefined]) {
    const { db } = paidBefore(null);
    if (cardItem) db.prepare("UPDATE accounts SET item_id = ? WHERE id = 'card'").run(cardItem);
    for (const [i, day] of ['2026-02-01', '2026-02-15', '2026-03-01'].entries()) {
      seedTxn(db, { id: `p${i + 1}`, accountId: 'card', date: day, amountCents: 1000, ...PAYMENT });
      seedTxn(db, { id: `d${i + 1}`, accountId: 'chk', date: addDays(day, 2), amountCents: -1000, ...PAYMENT });
    }
    db.prepare("UPDATE transactions SET created_at = '2026-03-14T12:00:00'").run();
    snap(db, 'chk', '2026-03-14', 10000);
    snap(db, 'card', '2026-03-14', 0);
    const values = new Set(getNetWorth(db, 'all', '2026-03-14').points.map((p) => p.netWorthCents));
    assert.deepEqual([...values], [10000], cardItem ?? 'statement');
  }
});

test('a newly imported card payment older than 7 days with no debit yet is held 7 days from the import', () => {
  const { db } = paidBefore();
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-02-20', amountCents: 600, ...PAYMENT });
  db.prepare("UPDATE transactions SET created_at = '2026-03-14T12:00:00' WHERE id = 'pay'").run();
  assert.deepEqual(['2026-03-13', '2026-03-14', '2026-03-20', '2026-03-21'].map(transit(db)), [0, 600, 600, 0]);
});

test('a transfer to another linked account is never claimed as a card payment debit', () => {
  const { db } = paidBefore();
  seedAccount(db, { id: 'sav', itemId: 'it', balanceCents: 0 });
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-10', amountCents: 500, ...PAYMENT });
  seedTxn(db, { id: 'out', accountId: 'chk', date: '2026-03-11', amountCents: -500, plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  seedTxn(db, { id: 'in', accountId: 'sav', date: '2026-03-11', amountCents: 500, plaidCategory: 'TRANSFER_IN_ACCOUNT_TRANSFER' });
  assert.deepEqual(['2026-03-11', '2026-03-13'].map(transit(db)), [500, 500], 'unmatched: the transfer did not end it');
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-13', amountCents: -500, ...PAYMENT });
  assert.deepEqual(['2026-03-12', '2026-03-13'].map(transit(db)), [500, 0]);
});

const flat = (db: Db, today: string) => [...new Set(getNetWorth(db, 'all', today).points.map((p) => p.netWorthCents))];
const seenAt = (db: Db, id: string, at: string) => db.prepare('UPDATE transactions SET created_at = ? WHERE id = ?').run(at, id);

test('a card payment Plaid labels as income pairs with its debit once it sits in a transfer category', () => {
  const { db } = paidBefore(null);
  seedCategory(db, { id: 'c-xfer', name: 'Synthetic Transfer', isTransfer: true });
  snap(db, 'chk', '2026-03-01', 10000);
  snap(db, 'card', '2026-03-01', 0);
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-02-20', amountCents: 5000, categoryId: 'c-xfer', plaidCategory: 'INCOME_SALARY' });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-02-21', amountCents: -5000, ...PAYMENT });
  assert.deepEqual(['2026-02-19', '2026-02-20', '2026-02-21', '2026-02-27'].map(transit(db)), [0, 5000, 0, 0]);
  assert.deepEqual(flat(db, '2026-03-01'), [10000]);
});

test('a debit counts from the day its posted row reached Hermes once the account has snapshots', () => {
  const { db } = paidBefore(null);
  for (const [day, chk, card] of [['2026-03-01', 10000, 3000], ['2026-03-10', 10000, 0], ['2026-03-13', 7000, 0]] as const) {
    snap(db, 'chk', day, chk);
    snap(db, 'card', day, card);
  }
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-10', amountCents: 3000, ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-11', amountCents: -3000, ...PAYMENT });
  // as sync leaves them: the pending row removed, the posted row arriving later
  seedTxn(db, { id: 'pend', accountId: 'chk', date: '2026-03-10', amountCents: -3000, pending: true, removedAt: '2026-03-13T12:00:00', ...PAYMENT });
  seenAt(db, 'pay', '2026-03-10T12:00:00');
  seenAt(db, 'pend', '2026-03-10T12:00:00');
  seenAt(db, 'debit', '2026-03-13T12:00:00');
  assert.deepEqual(flat(db, '2026-03-14'), [7000]);
});

test('a row dated before the first snapshot counts on its own date even when imported after it', () => {
  const { db } = paidBefore(null);
  snap(db, 'chk', '2026-03-01', 10000);
  snap(db, 'card', '2026-03-01', 0);
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-02-20', amountCents: 5000, ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-02-21', amountCents: -5000, ...PAYMENT });
  seenAt(db, 'pay', '2026-03-08T12:00:00');
  assert.deepEqual(['2026-02-20', '2026-02-21', '2026-03-07'].map(transit(db)), [5000, 0, 0]);
  assert.deepEqual(flat(db, '2026-03-10'), [10000]);
});

test('a card refund is never a payment; a transfer-categorized card row with no debit is not held', () => {
  const { db } = paidBefore();
  seedCategory(db, { id: 'c-shop', name: 'Synthetic Shopping' });
  seedCategory(db, { id: 'c-xfer', name: 'Synthetic Transfer', isTransfer: true });
  seedTxn(db, { id: 'refund', accountId: 'card', date: '2026-03-10', amountCents: 700, categoryId: 'c-shop', plaidCategory: 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE' });
  seedTxn(db, { id: 'out', accountId: 'chk', date: '2026-03-11', amountCents: -700, plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  seedTxn(db, { id: 'credit', accountId: 'card', date: '2026-03-10', amountCents: 900, categoryId: 'c-xfer' });
  assert.deepEqual(['2026-03-10', '2026-03-11', '2026-03-12'].map(transit(db)), [0, 0, 0]);
});

const XFER = { id: 'c-xfer', name: 'Synthetic Transfer', isTransfer: true };

test('a card row the bank does not label pairs after labelled payments and only with a labelled debit; old transfer-categorized history pairs without labels', () => {
  const { db } = paidBefore();
  seedCategory(db, XFER);
  seedAccount(db, { id: 'card2', type: 'credit', balanceCents: 0 });
  snap(db, 'card2', '2026-01-01', 0);
  seedTxn(db, { id: 'credit', accountId: 'card2', date: '2026-03-08', amountCents: 5000, categoryId: 'c-xfer' });
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-10', amountCents: 5000, ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-11', amountCents: -5000, ...PAYMENT });
  seedTxn(db, { id: 'credit2', accountId: 'card', date: '2026-03-20', amountCents: 4000, categoryId: 'c-xfer' });
  seedTxn(db, { id: 'out', accountId: 'chk', date: '2026-03-24', amountCents: -4000, plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  assert.deepEqual(['2026-03-08', '2026-03-10', '2026-03-11', '2026-03-17', '2026-03-20', '2026-03-23'].map(transit(db)), [0, 5000, 0, 0, 0, 0]);
  const { db: old } = paidBefore('2026-03-01');
  seedCategory(old, XFER);
  seedTxn(old, { id: 'pay', accountId: 'card', date: '2026-02-20', amountCents: 5000, categoryId: 'c-xfer' });
  seedTxn(old, { id: 'debit', accountId: 'chk', date: '2026-02-21', amountCents: -5000, categoryId: 'c-xfer' });
  assert.deepEqual(flat(old, '2026-03-01'), [0]);
});

test('an uncategorized card credit the bank calls a transfer in pairs with a labelled debit', () => {
  const { db } = paidBefore(null);
  for (const [day, chk, card] of [['2026-03-01', 10000, 3000], ['2026-03-10', 10000, 0], ['2026-03-12', 7000, 0]] as const) {
    snap(db, 'chk', day, chk);
    snap(db, 'card', day, card);
  }
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-10', amountCents: 3000, plaidCategory: 'TRANSFER_IN_ACCOUNT_TRANSFER' });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-11', amountCents: -3000, ...PAYMENT });
  seenAt(db, 'debit', '2026-03-12T12:00:00');
  assert.deepEqual(flat(db, '2026-03-14'), [7000]);
});

test('inTransit builds fast on a large ledger', () => {
  const { db } = paidBefore();
  seedAccount(db, { id: 'sav', itemId: 'it', balanceCents: 0 });
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 19999)
    INSERT INTO transactions (id, account_id, source, date, amount_cents, bank_description, pending, plaid_category, created_at, updated_at)
    SELECT 'n' || i, CASE i % 20 WHEN 0 THEN 'card' WHEN 1 THEN 'sav' ELSE 'chk' END, 'manual', date('2025-01-01', (i / 40) || ' days'),
      (CASE WHEN i % 20 < 2 THEN 1 ELSE -1 END) * (1000 + i % 300), 'SYNTHETIC', 0,
      CASE WHEN i % 20 = 0 THEN 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' WHEN i % 4 = 2 THEN 'TRANSFER_OUT_ACCOUNT_TRANSFER' ELSE 'FOOD_AND_DRINK_GROCERIES' END,
      'seed', 'seed' FROM n`).run();
  // 1000 equal deposits against 2857 equal debits, in an account with 50 securities held on 1000 days
  seedAccount(db, { id: 'inv', type: 'investment', balanceCents: 0 });
  snap(db, 'inv', '2026-12-01', 0);
  db.prepare("INSERT INTO holding_syncs VALUES ('inv', '2026-12-01')").run();
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 49)
    INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) SELECT 's' || i, 'Synthetic Fund', NULL, 'etf', 0, 's' FROM n`).run();
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 49999)
    INSERT INTO holding_snapshots SELECT 'inv', 's' || (i % 50), date('2026-12-01', (i / 50) || ' days'), 1, 100 FROM n`).run();
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
    INSERT INTO investment_transactions SELECT 'dep' || i, 'inv', NULL, date('2025-01-01', (i / 2) || ' days'), 'transfer', 'transfer', 0, -777, NULL, 's', NULL, NULL FROM n`).run();
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2856)
    INSERT INTO transactions (id, account_id, source, date, amount_cents, bank_description, pending, plaid_category, created_at, updated_at)
    SELECT 'eq' || i, 'chk', 'manual', date('2025-01-01', (i / 6) || ' days'), -777, 'SYNTHETIC', 0, 'TRANSFER_OUT_ACCOUNT_TRANSFER', 'seed', 'seed' FROM n`).run();
  const start = performance.now();
  inTransit(db, '2026-12-31')('2026-03-10');
  const ms = performance.now() - start;
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
});

test('an account with no snapshot by today adds no correction', () => {
  const { deps } = makeTestDeps();
  const { db } = deps;
  seedItem(deps, { id: 'it', plaidItemId: 'pit', institutionName: 'Synthetic Bank', accessToken: 'x' });
  seedAccount(db, { id: 'chk', itemId: 'it', balanceCents: 0 });
  seedAccount(db, { id: 'card', type: 'credit', balanceCents: 0 });
  seedCategory(db, XFER);
  snap(db, 'chk', '2026-03-01', 10000);
  snap(db, 'chk', '2026-03-12', 9500);
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-10', amountCents: 500, categoryId: 'c-xfer' });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-12', amountCents: -500, ...PAYMENT });
  const series = () => getNetWorth(db, 'all', '2026-03-12').points.map((p) => p.netWorthCents);
  const expected = [...Array<number>(11).fill(10000), 9500];
  assert.deepEqual(series(), expected);
  snap(db, 'card', '2026-03-20', 0);
  assert.deepEqual(series(), expected, 'a snapshot after today');
});

test('the rebuild and the effect day go by the bank date, not the date the owner set', () => {
  for (const [bank, owner, debit] of [['2026-03-10', '2026-02-20', '2026-03-11'], ['2026-02-20', '2026-03-05', '2026-02-21']] as const) {
    const { db } = paidBefore(null);
    const late = bank > '2026-03-01';
    snap(db, 'chk', '2026-03-01', late ? 10000 : 9500);
    snap(db, 'card', '2026-03-01', late ? 1000 : 500);
    if (late) snap(db, 'card', bank, 500);
    if (late) snap(db, 'chk', debit, 9500);
    seedTxn(db, { id: 'pay', accountId: 'card', date: bank, amountCents: 500, ...PAYMENT });
    seedTxn(db, { id: 'debit', accountId: 'chk', date: debit, amountCents: -500, ...PAYMENT });
    db.prepare("UPDATE transactions SET bank_date = date, date = ?, date_owner_set = 1, created_at = ? WHERE id = 'pay'").run(owner, `${late ? bank : '2026-03-06'}T12:00:00`);
    assert.deepEqual(flat(db, '2026-03-11'), [9000], bank);
  }
});

test('a bank-feed row re-added long after its date counts on its bank date; a statement row on its import day', () => {
  const { db } = paidBefore();
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-10', amountCents: 3000, source: 'plaid', sourceId: 'synthetic-readd', ...PAYMENT });
  seedTxn(db, { id: 'gone', accountId: 'card', date: '2026-03-10', amountCents: 3000, removedAt: '2026-06-01T12:00:00', ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-11', amountCents: -3000, ...PAYMENT });
  seenAt(db, 'gone', '2026-03-10T12:00:00');
  seenAt(db, 'pay', '2026-06-01T12:00:00');
  assert.deepEqual(['2026-03-10', '2026-03-11', '2026-05-31'].map(transit(db)), [3000, 0, 0]);
  db.prepare("UPDATE transactions SET source = 'applecard' WHERE id = 'pay'").run();
  assert.deepEqual(['2026-03-10', '2026-03-11', '2026-05-31', '2026-06-01'].map(transit(db)), [0, -3000, -3000, 0]);
});

test('a payment with no free debit takes one from a payment that has another', () => {
  const { db } = paidBefore();
  seedTxn(db, { id: 'p1', accountId: 'card', date: '2026-03-10', amountCents: 500, ...PAYMENT });
  seedTxn(db, { id: 'p2', accountId: 'card', date: '2026-03-12', amountCents: 500, ...PAYMENT });
  seedTxn(db, { id: 'd1', accountId: 'chk', date: '2026-03-07', amountCents: -500, ...PAYMENT });
  seedTxn(db, { id: 'd2', accountId: 'chk', date: '2026-03-10', amountCents: -500, ...PAYMENT });
  assert.deepEqual(['2026-03-06', '2026-03-07', '2026-03-10', '2026-03-12', '2026-03-14'].map(transit(db)), [0, -500, -500, 0, 0]);
});

test('a payment split across two debits: both holds end a day apart, not two', () => {
  const { db } = paidBefore();
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-10', amountCents: 3000, ...PAYMENT });
  seedTxn(db, { id: 'd1', accountId: 'chk', date: '2026-03-11', amountCents: -1000, ...PAYMENT });
  seedTxn(db, { id: 'd2', accountId: 'chk', date: '2026-03-11', amountCents: -2000, ...PAYMENT });
  seenAt(db, 'd1', '2026-03-12T12:00:00');
  seenAt(db, 'd2', '2026-03-12T12:00:00');
  assert.deepEqual(['2026-03-10', '2026-03-11', '2026-03-12', '2026-03-16', '2026-03-17', '2026-03-18'].map(transit(db)), [3000, 3000, 0, 0, -3000, 0]);
});

test('checking first with both arrivals lagged, and a payment dated on the first snapshot day, stay flat', () => {
  const { db } = paidBefore(null);
  for (const [day, chk, card] of [['2026-03-01', 10000, 5000], ['2026-03-02', 8000, 5000], ['2026-03-11', 5000, 5000], ['2026-03-13', 5000, 2000]] as const) {
    snap(db, 'chk', day, chk);
    snap(db, 'card', day, card);
  }
  seedTxn(db, { id: 'pay0', accountId: 'card', date: '2026-03-01', amountCents: 2000, ...PAYMENT });
  seedTxn(db, { id: 'debit0', accountId: 'chk', date: '2026-03-02', amountCents: -2000, ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-10', amountCents: -3000, ...PAYMENT });
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-12', amountCents: 3000, ...PAYMENT });
  seenAt(db, 'debit', '2026-03-11T12:00:00');
  seenAt(db, 'pay', '2026-03-13T12:00:00');
  assert.deepEqual(flat(db, '2026-03-14'), [3000]);
});

test('the closest debit wins over the bank label: a labelled payment from an unlinked bank does not take a real payment\'s debit', () => {
  const { db } = paidBefore();
  seedCategory(db, XFER);
  seedAccount(db, { id: 'card2', type: 'credit', balanceCents: 0 });
  snap(db, 'card2', '2026-01-01', 0);
  seedTxn(db, { id: 'real', accountId: 'card', date: '2026-03-10', amountCents: 5000, categoryId: 'c-xfer', plaidCategory: 'INCOME_SALARY' });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-11', amountCents: -5000, ...PAYMENT });
  seedTxn(db, { id: 'other', accountId: 'card2', date: '2026-03-14', amountCents: 5000, ...PAYMENT });
  assert.deepEqual(['2026-03-10', '2026-03-11', '2026-03-13', '2026-03-14', '2026-03-15'].map(transit(db)), [5000, 0, 0, 0, 0]);
});

test('a bank-feed debit that arrives after a long outage counts on its arrival day', () => {
  const { db } = paidBefore(null);
  for (const [day, chk, card] of [['2026-03-01', 10000, 5000], ['2026-03-05', 10000, 0], ['2026-03-20', 5000, 0]] as const) {
    snap(db, 'chk', day, chk);
    snap(db, 'card', day, card);
  }
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-05', amountCents: 5000, ...PAYMENT });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-06', amountCents: -5000, source: 'plaid', sourceId: 'synthetic-outage', ...PAYMENT });
  seenAt(db, 'debit', '2026-03-20T12:00:00');
  assert.deepEqual(flat(db, '2026-03-21'), [5000]);
  // a duplicate from the same sync that the bank removes later is not an earlier twin
  seedTxn(db, { id: 'dup', accountId: 'chk', date: '2026-03-06', amountCents: -5000, source: 'plaid', sourceId: 'synthetic-dup', removedAt: '2026-03-22T12:00:00', ...PAYMENT });
  seenAt(db, 'dup', '2026-03-20T12:00:00');
  assert.deepEqual(flat(db, '2026-03-22'), [5000]);
});

test('transfer-categorized rows with no label pair when either one is before its first snapshot', () => {
  const { db } = paidBefore(null);
  seedCategory(db, XFER);
  snap(db, 'chk', '2026-02-15', 10000);
  snap(db, 'chk', '2026-03-02', 5000);
  snap(db, 'card', '2026-03-01', 0);
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-02-28', amountCents: 5000, categoryId: 'c-xfer' });
  seedTxn(db, { id: 'debit', accountId: 'chk', date: '2026-03-01', amountCents: -5000, categoryId: 'c-xfer' });
  seenAt(db, 'debit', '2026-03-02T12:00:00');
  assert.deepEqual(flat(db, '2026-03-03'), [5000]);
});

test('a chain of payments each one debit late pairs every row', () => {
  const { db } = paidBefore();
  for (const [i, day] of ['2026-03-04', '2026-03-10', '2026-03-14'].entries()) seedTxn(db, { id: `p${i + 1}`, accountId: 'card', date: day, amountCents: 700, ...PAYMENT });
  for (const [i, day] of ['2026-03-10', '2026-03-14', '2026-03-20'].entries()) seedTxn(db, { id: `d${i + 1}`, accountId: 'chk', date: day, amountCents: -700, ...PAYMENT });
  const days = Array.from({ length: 18 }, (_, i) => addDays('2026-03-03', i));
  assert.deepEqual(days.map(transit(db)), [0, ...Array<number>(16).fill(700), 0]);
});

/** A linked checking account and an investment account whose first holdings sync holds 2000 in cash, both first snapshotted on `first`. */
function invested(first: string) {
  const { db } = paidBefore(null);
  seedAccount(db, { id: 'inv', type: 'investment', balanceCents: 2000 });
  seedCategory(db, XFER);
  db.prepare("INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES ('cash', 'Synthetic Dollar', NULL, 'cash', 1, 's')").run();
  db.prepare("INSERT INTO holding_syncs VALUES ('inv', ?)").run(first);
  db.prepare("INSERT INTO holding_snapshots VALUES ('inv', 'cash', ?, 2000, 2000)").run(first);
  snap(db, 'chk', first, 3000);
  snap(db, 'inv', first, 2000);
  return db;
}
const deposit = (db: Db, id: string, date: string, cents: number, o: { kind?: string; source?: string | null; security?: string; account?: string; quantity?: number } = {}) =>
  db.prepare("INSERT INTO investment_transactions VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 's', ?, NULL)")
    .run(id, o.account ?? 'inv', o.security ?? null, date, ...(o.kind ?? 'transfer/transfer').split('/'), o.quantity ?? 0, cents, o.source ?? null);
const out = (db: Db, id: string, date: string, cents: number) => seedTxn(db, { id, accountId: 'chk', date, amountCents: -cents, categoryId: 'c-xfer' });
const MARCH = Array.from({ length: 11 }, (_, i) => addDays('2026-03-04', i));

test('a transfer to an investment account stays level until the broker dates its deposit, while that account is rebuilt', () => {
  const db = invested('2026-03-15');
  out(db, 'out', '2026-03-05', 2000);
  deposit(db, 'in', '2026-03-08', -2000);
  assert.deepEqual(MARCH.map(transit(db)), [0, -2000, -2000, -2000, ...Array<number>(7).fill(0)]);
  assert.deepEqual(flat(db, '2026-03-16'), [5000]);
  // a pair with a deposit is not a card payment: a later labelled debit with no card row is still not held
  seedTxn(db, { id: 'late', accountId: 'chk', date: '2026-03-10', amountCents: -300, ...PAYMENT });
  assert.equal(transit(db)('2026-03-10'), 0);
});

test('a deposit pairs by cash type, on a debit up to 7 days before it, and never the same day, after it, or from a broker report', () => {
  for (const [kind, source, gap, cents] of [
    ['cash/deposit', null, 7, -2000], ['cash/contribution', null, 1, -2000], ['transfer/transfer', null, 0, 0], ['transfer/transfer', null, 8, 0],
    ['transfer/transfer', null, -1, 0], ['cash/dividend', null, 2, 0], ['cash/interest', null, 2, 0], ['transfer/transfer', 'broker', 2, 0],
  ] as const) {
    const db = invested('2026-03-20');
    out(db, 'out', addDays('2026-03-12', -gap), 2000);
    deposit(db, 'in', '2026-03-12', -2000, { kind, source });
    assert.equal(transit(db)(addDays('2026-03-12', -Math.max(gap, 1))), cents, `${kind} ${source} ${gap}`);
    assert.equal(transit(db)('2026-03-12'), 0);
  }
});

test('after the investment account\'s first snapshot, or its first holdings sync, a deposit adds no correction', () => {
  const db = invested('2026-03-01');
  out(db, 'out', '2026-03-05', 2000);
  deposit(db, 'in', '2026-03-08', -2000);
  db.prepare("UPDATE holding_syncs SET date = '2026-03-20'").run();
  db.prepare("UPDATE holding_snapshots SET date = '2026-03-20'").run();
  assert.deepEqual(MARCH.map(transit(db)), Array<number>(11).fill(0));
  const late = invested('2026-03-15');
  out(late, 'out', '2026-03-05', 2000);
  deposit(late, 'in', '2026-03-08', -2000);
  late.prepare("UPDATE holding_syncs SET date = '2026-03-06'").run();
  late.prepare("UPDATE holding_snapshots SET date = '2026-03-06'").run();
  assert.deepEqual(MARCH.map(transit(late)), Array<number>(11).fill(0));
});

test('a card payment keeps its debit whatever a deposit\'s date; a deposit pairs only with a debit no card payment took', () => {
  for (const [paid, deposited, second, expected] of [
    ['2026-03-06', '2026-03-07', null, [0, -500, 0, 0, 0]], ['2026-03-07', '2026-03-06', null, [0, -500, -500, 0, 0]],
    ['2026-03-07', '2026-03-08', '2026-03-06', [0, -500, -1000, -500, 0]],
  ] as const) {
    const db = invested('2026-03-15');
    seedAccount(db, { id: 'card2', type: 'credit', balanceCents: 0 });
    snap(db, 'card2', '2026-03-15', 0);
    out(db, 'out', '2026-03-05', 500);
    if (second) out(db, 'out2', second, 500);
    seedTxn(db, { id: 'pay', accountId: 'card2', date: paid, amountCents: 500, ...PAYMENT });
    deposit(db, 'in', deposited, -500);
    assert.deepEqual(MARCH.slice(0, 5).map(transit(db)), expected, paid);
  }
});

test('a deposit with no checking source of its own leaves a card payment\'s debit alone', () => {
  const db = invested('2026-03-20');
  seedAccount(db, { id: 'card2', type: 'credit', balanceCents: 0 });
  snap(db, 'card2', '2026-03-20', 0);
  out(db, 'out', '2026-03-05', 500);
  seedTxn(db, { id: 'pay', accountId: 'card2', date: '2026-03-07', amountCents: 500, ...PAYMENT });
  const alone = MARCH.map(transit(db));
  assert.deepEqual(alone.slice(0, 4), [0, -500, -500, 0]);
  deposit(db, 'in', '2026-03-05', -500);
  assert.deepEqual(MARCH.map(transit(db)), alone);
  assert.deepEqual(getNetWorth(db, 'all', '2026-03-21').points.filter((p) => MARCH.includes(p.date)).map((p) => p.netWorthCents), [4500, ...Array<number>(10).fill(5000)]);
});

test('money landing on other accounts takes out as many transfers as can each have one, and the lower id of two equally close', () => {
  const { db } = paidBefore();
  seedAccount(db, { id: 'sav', itemId: 'it', balanceCents: 0 });
  seedCategory(db, XFER);
  seedTxn(db, { id: 'inA', accountId: 'sav', date: '2026-03-04', amountCents: 500 });
  seedTxn(db, { id: 'inB', accountId: 'sav', date: '2026-03-06', amountCents: 500 });
  out(db, 'd1', '2026-03-05', 500);
  out(db, 'd2', '2026-03-01', 500);
  seedTxn(db, { id: 'pay', accountId: 'card', date: '2026-03-02', amountCents: 500, ...PAYMENT });
  assert.deepEqual(['2026-03-01', '2026-03-02', '2026-03-08', '2026-03-09'].map(transit(db)), [0, 500, 500, 0]);
  const tied = invested('2026-03-15');
  seedAccount(tied, { id: 'sav', itemId: 'it', balanceCents: 0 });
  out(tied, 'b', '2026-03-05', 2000);
  out(tied, 'a', '2026-03-07', 2000);
  seedTxn(tied, { id: 'landed', accountId: 'sav', date: '2026-03-06', amountCents: 2000 });
  deposit(tied, 'in', '2026-03-08', -2000);
  assert.deepEqual(MARCH.slice(0, 5).map(transit(tied)), [0, -2000, -2000, -2000, 0]);
});

test('a deposit with no debit and a transfer out with no deposit add no correction', () => {
  const db = invested('2026-03-15');
  out(db, 'out', '2026-03-05', 2000);
  deposit(db, 'in', '2026-03-08', -700);
  deposit(db, 'back', '2026-03-08', 2000);
  assert.deepEqual(MARCH.map(transit(db)), Array<number>(11).fill(0));
});

test('a deposit or a transfer row on the account\'s cash security is a deposit', () => {
  for (const kind of ['cash/deposit', 'transfer/transfer']) {
    const db = invested('2026-03-15');
    out(db, 'out', '2026-03-05', 2000);
    deposit(db, 'in', '2026-03-08', -2000, { kind, security: 'cash' });
    assert.deepEqual(flat(db, '2026-03-16'), [5000], kind);
  }
});

test('a deposit never takes a debit the bank calls a loan or card payment', () => {
  const db = invested('2026-03-15');
  seedTxn(db, { id: 'loan', accountId: 'chk', date: '2026-03-05', amountCents: -2000, plaidCategory: 'LOAN_PAYMENTS_OTHER_PAYMENT' });
  seedTxn(db, { id: 'filed', accountId: 'chk', date: '2026-03-06', amountCents: -700, categoryId: 'c-xfer', plaidCategory: 'LOAN_PAYMENTS_OTHER_PAYMENT' });
  deposit(db, 'in', '2026-03-08', -2000);
  deposit(db, 'in2', '2026-03-08', -700);
  assert.deepEqual(MARCH.map(transit(db)), Array<number>(11).fill(0));
  assert.deepEqual(getNetWorth(db, 'all', '2026-03-16').points.filter((p) => MARCH.includes(p.date)).map((p) => p.netWorthCents),
    [5000, 3000, 2300, 2300, ...Array<number>(7).fill(5000)]);
  // a card pair forms as it would without a same-day deposit of the same amount
  const paid = invested('2026-03-15');
  seedAccount(paid, { id: 'card2', type: 'credit', balanceCents: 0 });
  snap(paid, 'card2', '2026-03-15', 0);
  seedTxn(paid, { id: 'debit', accountId: 'chk', date: '2026-03-05', amountCents: -500, ...PAYMENT });
  seedTxn(paid, { id: 'pay', accountId: 'card2', date: '2026-03-06', amountCents: 500, ...PAYMENT });
  const alone = MARCH.map(transit(paid));
  assert.deepEqual(alone.slice(0, 3), [0, -500, 0]);
  deposit(paid, 'in', '2026-03-05', -500);
  assert.deepEqual(MARCH.map(transit(paid)), alone);
});

test('a contribution bought straight into a priced fund is a deposit of its amount', () => {
  const db = invested('2026-03-15');
  db.prepare("INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES ('fund', 'Synthetic A Fund', 'syna', 'etf', 0, 's')").run();
  db.prepare("UPDATE holding_snapshots SET security_id = 'fund', quantity = 2").run();
  db.prepare("INSERT INTO security_prices (ticker, date, close_cents) VALUES ('SYNA', '2026-03-01', 1000)").run();
  out(db, 'out', '2026-03-05', 2000);
  deposit(db, 'in', '2026-03-08', 2000, { kind: 'buy/Contribution', security: 'fund', quantity: 2 });
  assert.deepEqual(flat(db, '2026-03-16'), [5000]);
  // the rebuild leaves out a fund with no price yet, and an ordinary buy is paid from the account's cash
  db.prepare("UPDATE security_prices SET date = '2026-03-09'").run();
  assert.deepEqual(MARCH.map(transit(db)), Array<number>(11).fill(0));
  db.prepare("UPDATE security_prices SET date = '2026-03-01'").run();
  db.prepare("UPDATE securities SET type = 'derivative' WHERE id = 'fund'").run();
  assert.deepEqual(MARCH.map(transit(db)), Array<number>(11).fill(0));
  db.prepare("UPDATE securities SET type = 'etf' WHERE id = 'fund'").run();
  assert.equal(transit(db)('2026-03-06'), -2000);
  db.prepare("UPDATE investment_transactions SET subtype = 'buy'").run();
  assert.deepEqual(MARCH.map(transit(db)), Array<number>(11).fill(0));
});

test('money landing on another linked account takes one transfer out with it, the closest, not every one of that amount', () => {
  const db = invested('2026-03-15');
  seedAccount(db, { id: 'sav', itemId: 'it', balanceCents: 2000 });
  snap(db, 'sav', '2026-03-15', 2000);
  out(db, 'broker', '2026-03-05', 2000);
  out(db, 'moved', '2026-03-06', 2000);
  seedTxn(db, { id: 'landed', accountId: 'sav', date: '2026-03-06', amountCents: 2000 });
  deposit(db, 'in', '2026-03-08', -2000);
  assert.deepEqual(flat(db, '2026-03-16'), [7000]);
  // two rows landing take two debits; money back on the same account and a labelled card payment debit are never taken out
  seedTxn(db, { id: 'landed2', accountId: 'sav', date: '2026-03-06', amountCents: 2000 });
  seedAccount(db, { id: 'card2', type: 'credit', balanceCents: 0 });
  snap(db, 'card2', '2026-03-15', 0);
  out(db, 'out9', '2026-03-05', 900);
  seedTxn(db, { id: 'back9', accountId: 'chk', date: '2026-03-06', amountCents: 900 });
  deposit(db, 'in9', '2026-03-08', -900);
  seedTxn(db, { id: 'debit5', accountId: 'chk', date: '2026-03-05', amountCents: -500, ...PAYMENT });
  seedTxn(db, { id: 'landed5', accountId: 'sav', date: '2026-03-05', amountCents: 500 });
  seedTxn(db, { id: 'pay5', accountId: 'card2', date: '2026-03-06', amountCents: 500, ...PAYMENT });
  assert.deepEqual(MARCH.map(transit(db)), [0, -1400, -900, -900, ...Array<number>(7).fill(0)]);
});

test('no deposit: a first holdings sync that held nothing, a hidden investment account, an account of another type', () => {
  for (const change of ['DELETE FROM holding_snapshots', "UPDATE accounts SET hidden = 1 WHERE id = 'inv'", "UPDATE accounts SET type = 'other' WHERE id = 'inv'"]) {
    const db = invested('2026-03-15');
    out(db, 'out', '2026-03-05', 2000);
    deposit(db, 'in', '2026-03-08', -2000);
    assert.equal(transit(db)('2026-03-06'), -2000);
    db.prepare(change).run();
    assert.deepEqual(MARCH.map(transit(db)), Array<number>(11).fill(0), change);
  }
});

test('a deposit pairs with a debit dated the same day that arrives later, and never with one dated after it', () => {
  for (const [debited, expected] of [['2026-03-08', 2000], ['2026-03-09', 0]] as const) {
    const db = invested('2026-03-15');
    snap(db, 'chk', '2026-02-11', 5000);
    snap(db, 'chk', '2026-03-10', 3000);
    out(db, 'out', debited, 2000);
    seenAt(db, 'out', '2026-03-10T12:00:00');
    deposit(db, 'in', '2026-03-08', -2000);
    assert.deepEqual(['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10'].map(transit(db)), [0, expected, expected, 0], debited);
  }
});

test('a debit that reaches Hermes after the deposit\'s date, on an account already on snapshots, is subtracted until it arrives', () => {
  const db = invested('2026-03-15');
  snap(db, 'chk', '2026-02-11', 5000);
  snap(db, 'chk', '2026-03-10', 3000);
  out(db, 'out', '2026-03-05', 2000);
  seenAt(db, 'out', '2026-03-10T12:00:00');
  deposit(db, 'in', '2026-03-08', -2000);
  assert.deepEqual(MARCH.map(transit(db)), [0, 0, 0, 0, 2000, 2000, 0, 0, 0, 0, 0]);
  assert.deepEqual(flat(db, '2026-03-16'), [5000]);
});
