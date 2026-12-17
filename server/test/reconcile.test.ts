import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb, type Db } from '../src/db.ts';
import { NEEDS_RECONCILE, OPEN } from '../src/reconcile.ts';
import { getTransaction } from '../src/ledger.ts';
import { buildApp } from '../src/app.ts';
import { AUTH, makeTestDeps, seedAccount, seedCategory, seedPerson, seedSplit, seedTxn } from './helpers.ts';

function seedAll(db: Db): void {
  seedAccount(db, { id: 'chk', type: 'depository' });
  seedAccount(db, { id: 'brk', type: 'investment' });
  seedCategory(db, { id: 'food', name: 'Synthetic Food' });
  seedCategory(db, { id: 'xfer', name: 'Synthetic Transfer', isTransfer: true });
  seedCategory(db, { id: 'pay', name: 'Synthetic Pay', isIncome: true });
  seedPerson(db, { id: 'p1', name: 'Synthetic Quill' });
  const d = '2026-08-10';
  seedTxn(db, { id: 'spend', accountId: 'chk', date: d, amountCents: -500, categoryId: 'food' });
  seedTxn(db, { id: 'refund', accountId: 'chk', date: d, amountCents: 500, categoryId: 'food' });
  seedTxn(db, { id: 'xfer-cat', accountId: 'chk', date: d, amountCents: -500, categoryId: 'xfer' });
  seedTxn(db, { id: 'income-cat', accountId: 'chk', date: d, amountCents: -500, categoryId: 'pay' });
  seedTxn(db, { id: 'uncat', accountId: 'chk', date: d, amountCents: -500 });
  seedTxn(db, { id: 'plaid-xfer', accountId: 'chk', date: d, amountCents: -500, plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  seedTxn(db, { id: 'plaid-income', accountId: 'chk', date: d, amountCents: -500, plaidCategory: 'INCOME_WAGES' });
  seedTxn(db, { id: 'plaid-xfer-in', accountId: 'chk', date: d, amountCents: -500, plaidCategory: 'TRANSFER_IN_ACCOUNT_TRANSFER' });
  seedTxn(db, { id: 'card-pay', accountId: 'chk', date: d, amountCents: -500, plaidCategory: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
  seedTxn(db, { id: 'plaid-food', accountId: 'chk', date: d, amountCents: -500, plaidCategory: 'FOOD_AND_DRINK_COFFEE' });
  seedTxn(db, { id: 'pending', accountId: 'chk', date: d, amountCents: -500, categoryId: 'food', pending: true });
  seedTxn(db, { id: 'removed', accountId: 'chk', date: d, amountCents: -500, categoryId: 'food', removedAt: 'x' });
  seedTxn(db, { id: 'invest', accountId: 'brk', date: d, amountCents: -500 });
  seedTxn(db, { id: 'roommate', accountId: 'chk', date: d, amountCents: -500, personId: 'p1', plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  seedTxn(db, { id: 'paid-by', accountId: 'manual', date: d, amountCents: -500, categoryId: 'food', paidByPersonId: 'p1' });
  seedTxn(db, { id: 'apple', accountId: 'chk', date: d, amountCents: -500, source: 'applecard', sourceId: 'a1', categoryId: 'food' });
  seedTxn(db, { id: 'split-xfer', accountId: 'chk', date: d, amountCents: -500 });
  seedSplit(db, { id: 's1', transactionId: 'split-xfer', amountCents: -200, categoryId: 'xfer' });
  seedSplit(db, { id: 's2', transactionId: 'split-xfer', amountCents: -300, categoryId: 'pay' });
  seedTxn(db, { id: 'split-mixed', accountId: 'chk', date: d, amountCents: -500 });
  seedSplit(db, { id: 's3', transactionId: 'split-mixed', amountCents: -200, categoryId: 'xfer' });
  seedSplit(db, { id: 's4', transactionId: 'split-mixed', amountCents: -300, categoryId: 'food' });
}

const EXPECTED = ['apple', 'paid-by', 'plaid-food', 'roommate', 'spend', 'split-mixed', 'uncat'];

const needing = (db: Db) =>
  (db.prepare(`SELECT t.id FROM transactions t WHERE ${NEEDS_RECONCILE} ORDER BY t.id`).all() as { id: string }[]).map((r) => r.id);

test('needs reconciling: money out only, transfers, income, card payments, pending, removed, and investments left out; rows someone else paid count', () => {
  const { deps } = makeTestDeps();
  seedAll(deps.db);
  assert.deepEqual(needing(deps.db), EXPECTED);
});

test('a refund in a spending category does not need reconciling', () => {
  const { deps } = makeTestDeps();
  seedAll(deps.db);
  assert.ok(!needing(deps.db).includes('refund'));
});

test('a row paid to a person counts even when Plaid calls it a transfer', () => {
  const { deps } = makeTestDeps();
  seedAll(deps.db);
  assert.ok(needing(deps.db).includes('roommate'));
});

test('migration 016 marks every money-out row before 2026-09-01, whatever the rule selects today', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-m16-'));
  const db = openDb(join(dir, 'h.db'));
  const m = join(import.meta.dirname, '..', 'migrations');
  db.exec('CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const f of readdirSync(m).filter((x) => /^\d{3}_.+\.sql$/.test(x) && Number(x.slice(0, 3)) <= 15).sort()) {
    db.exec(readFileSync(join(m, f), 'utf8'));
    db.prepare('INSERT INTO migrations (version, applied_at) VALUES (?, ?)').run(Number(f.slice(0, 3)), 'x');
  }
  seedAll(db);
  seedTxn(db, { id: 'september', accountId: 'chk', date: '2026-09-01', amountCents: -500, categoryId: 'food' });
  assert.equal(migrate(db), 42);
  const ids = (sql: string) => (db.prepare(sql).all() as { id: string }[]).map((r) => r.id);
  const moneyOutBefore = ids("SELECT id FROM transactions WHERE date < '2026-09-01' AND amount_cents < 0 ORDER BY id");
  assert.ok(moneyOutBefore.includes('xfer-cat'));
  assert.deepEqual(ids('SELECT id FROM transactions WHERE reconciled_at IS NOT NULL ORDER BY id'), moneyOutBefore);
  assert.ok(!moneyOutBefore.includes('refund') && !moneyOutBefore.includes('september'));
  assert.deepEqual(ids(`SELECT t.id FROM transactions t WHERE t.date < '2026-09-01' AND ${NEEDS_RECONCILE} AND ${OPEN}`), []);
  const row = db.prepare("SELECT reconciled_cents FROM transactions WHERE id = 'spend'").get() as { reconciled_cents: number };
  assert.equal(row.reconciled_cents, -500);
});

test('Transaction reports reconciled only while the amount matches, and hasReceipt', () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'chk' });
  seedTxn(deps.db, { id: 't1', accountId: 'chk', date: '2026-03-01', amountCents: -500 });
  assert.equal(getTransaction(deps.db, 't1', '2026-03-15')?.reconciled, false);
  assert.equal(getTransaction(deps.db, 't1', '2026-03-15')?.hasReceipt, false);
  deps.db.prepare("UPDATE transactions SET reconciled_at = 'x', reconciled_cents = -500 WHERE id = 't1'").run();
  assert.equal(getTransaction(deps.db, 't1', '2026-03-15')?.reconciled, true);
  deps.db.prepare("UPDATE transactions SET amount_cents = -650 WHERE id = 't1'").run();
  assert.equal(getTransaction(deps.db, 't1', '2026-03-15')?.reconciled, false);
  deps.db.prepare("INSERT INTO receipts (transaction_id, jpeg, bytes, created_at) VALUES ('t1', x'FFD8FF00', 4, 'x')").run();
  assert.equal(getTransaction(deps.db, 't1', '2026-03-15')?.hasReceipt, true);
});

function api() {
  const { deps } = makeTestDeps(); // clock: 2026-03-15
  seedAccount(deps.db, { id: 'chk' });
  seedCategory(deps.db, { id: 'food', name: 'Synthetic Food' });
  seedTxn(deps.db, { id: 'jan', accountId: 'chk', date: '2026-01-31', amountCents: -100, categoryId: 'food' });
  seedTxn(deps.db, { id: 'feb-a', accountId: 'chk', date: '2026-02-01', amountCents: -200, categoryId: 'food' });
  seedTxn(deps.db, { id: 'feb-b', accountId: 'chk', date: '2026-02-28', amountCents: -300, categoryId: 'food' });
  seedTxn(deps.db, { id: 'mar', accountId: 'chk', date: '2026-03-01', amountCents: -400, categoryId: 'food' });
  const app = buildApp(deps);
  const get = async (url: string) => (await app.inject({ method: 'GET', url, headers: AUTH })).json();
  const mark = async (id: string, reconciled: boolean, key = `k-${id}-${reconciled}`, amountCents?: number) =>
    app.inject({ method: 'POST', url: `/v1/transactions/${id}/reconcile`, headers: { ...AUTH, 'idempotency-key': key },
      payload: amountCents === undefined ? { reconciled } : { reconciled, amountCents } });
  return { deps, get, mark };
}

test('a month lists its open rows oldest first, with month boundaries', async () => {
  const { get } = api();
  const feb = await get('/v1/reconcile?month=2026-02');
  assert.equal(feb.total, 2);
  assert.equal(feb.open, 2);
  assert.deepEqual(feb.transactions.map((t: { id: string }) => t.id), ['feb-a', 'feb-b']);
});

test('marking closes a row, unmarking re-opens it, and a bank amount change re-opens it', async () => {
  const { deps, get, mark } = api();
  const res = await mark('feb-a', true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().reconciled, true);
  assert.equal((await get('/v1/reconcile?month=2026-02')).open, 1);
  deps.db.prepare("UPDATE transactions SET amount_cents = -250 WHERE id = 'feb-a'").run();
  assert.equal((await get('/v1/reconcile?month=2026-02')).open, 2);
  await mark('feb-a', true, 'k2');
  deps.db.prepare("UPDATE transactions SET notes = 'edited', category_id = NULL WHERE id = 'feb-a'").run();
  assert.equal((await get('/v1/reconcile?month=2026-02')).open, 1, 'owner edits never re-open');
  await mark('feb-a', false);
  assert.equal((await get('/v1/reconcile?month=2026-02')).open, 2);
});

test('months lists every month with open rows; Home shows the oldest finished one only', async () => {
  const { get, mark } = api();
  assert.deepEqual((await get('/v1/reconcile/months')).months,
    [{ month: '2026-01', open: 1 }, { month: '2026-02', open: 2 }, { month: '2026-03', open: 1 }]);
  assert.deepEqual((await get('/v1/home')).toReconcile, { month: '2026-01', open: 1 });
  await mark('jan', true);
  await mark('feb-a', true);
  await mark('feb-b', true);
  assert.equal((await get('/v1/home')).toReconcile, null, 'the current month never nags');
});

test('Home waits for local midnight after leap day and a legacy check closes the month', async () => {
  const { deps, get, mark } = api();
  seedTxn(deps.db, { id: 'leap', accountId: 'chk', date: '2024-02-29', amountCents: -1 });
  deps.now = () => new Date(2024, 1, 29, 23, 59);
  assert.equal((await get('/v1/home')).toReconcile, null);
  deps.now = () => new Date(2024, 2, 1);
  assert.deepEqual((await get('/v1/home')).toReconcile, { month: '2024-02', open: 1 });
  assert.equal((await mark('leap', true, 'zero', 0)).statusCode, 409);
  assert.equal((await mark('leap', true)).statusCode, 200);
  assert.deepEqual(await get('/v1/reconcile?month=2024-02'), { month: '2024-02', total: 1, open: 0, transactions: [] });
  assert.equal((await get('/v1/home')).toReconcile, null);
});

test('reconcile rejects bad input and unknown rows', async () => {
  const { get, mark } = api();
  assert.equal((await get('/v1/reconcile?month=2026-13')).code, 'INVALID_REQUEST');
  assert.equal((await mark('missing', true)).statusCode, 404);
});

test('marking with the amount the owner saw: a stale amount is 409 and writes nothing, a matching one marks', async () => {
  const { deps, get, mark } = api();
  const stale = await mark('feb-a', true, 'k-stale', -150);
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'AMOUNT_CHANGED');
  assert.equal(getTransaction(deps.db, 'feb-a', '2026-03-15')?.reconciled, false);
  assert.equal((await get('/v1/reconcile?month=2026-02')).open, 2);
  const ok = await mark('feb-a', true, 'k-match', -200);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().reconciled, true);
  assert.equal((await mark('feb-a', false, 'k-un', -999)).statusCode, 200, 'unmarking ignores the amount');
  assert.equal((await mark('missing', true, 'k-miss', -200)).statusCode, 404);
});

test('undo returns the corrected charge and replaying the old check cannot close it', async () => {
  const { deps, mark, get } = api();
  const check = () => mark('feb-b', true, 'seen', -300);
  const [first, retry] = await Promise.all([check(), check()]);
  assert.equal(first.json().reconciled, true);
  assert.deepEqual(retry.json(), first.json());
  deps.db.prepare("UPDATE transactions SET amount_cents = -303 WHERE id = 'feb-b'").run();
  const undo = (await mark('feb-b', false, 'undo', -300)).json();
  assert.deepEqual([undo.reconciled, undo.amountCents], [false, -303]);
  assert.deepEqual((await check()).json(), first.json());
  assert.deepEqual((await get('/v1/reconcile?month=2026-02')).transactions.at(-1), undo);
  assert.deepEqual(deps.db.prepare("SELECT reconciled_at, reconciled_cents FROM transactions WHERE id = 'feb-b'").get(),
    { reconciled_at: null, reconciled_cents: null });
});

test('a row someone else paid shows in its month and marks with the share shown', async () => {
  const { deps, get, mark } = api();
  seedPerson(deps.db, { id: 'p1', name: 'Synthetic Quill' });
  seedTxn(deps.db, { id: 'theirs', accountId: 'manual', date: '2026-02-10', amountCents: -250, categoryId: 'food', paidByPersonId: 'p1' });
  const feb = await get('/v1/reconcile?month=2026-02');
  assert.deepEqual(feb.transactions.map((t: { id: string }) => t.id), ['feb-a', 'theirs', 'feb-b']);
  assert.equal(feb.open, 3);
  assert.equal((await mark('theirs', true, 'k-theirs', -250)).statusCode, 200);
  assert.equal((await get('/v1/reconcile?month=2026-02')).open, 2);
});

test('moving a charge into a fully reconciled month marks it reconciled; open, empty and same months leave it', async () => {
  const { deps, get, mark } = api();
  const move = async (id: string, date: string) =>
    (await buildApp(deps).inject({ method: 'PATCH', url: `/v1/transactions/${id}`, headers: { ...AUTH, 'idempotency-key': `mv-${id}-${date}` }, payload: { date } })).json();
  await mark('jan', true);
  await mark('feb-a', true);
  await mark('feb-b', false);
  // open month: Jan has no open rows, so moving mar into Jan closes it
  assert.equal((await move('mar', '2026-01-15')).reconciled, true);
  assert.deepEqual((await get('/v1/reconcile/months')).months, [{ month: '2026-02', open: 1 }]);
  // Feb has an open row: unchanged
  seedTxn(deps.db, { id: 'x', accountId: 'chk', date: '2026-03-02', amountCents: -50, categoryId: 'food' });
  assert.equal((await move('x', '2026-02-10')).reconciled, false);
  // empty month and same month: unchanged
  assert.equal((await move('x', '2026-04-10')).reconciled, false);
  assert.equal((await move('x', '2026-04-20')).reconciled, false);
  // same-month move in a closed month does not mark either
  await mark('feb-b', true);
  seedTxn(deps.db, { id: 'y', accountId: 'chk', date: '2026-02-05', amountCents: -60, categoryId: 'food' });
  assert.equal((await move('y', '2026-02-06')).reconciled, false);
  assert.equal((await move('y', '2026-01-20')).reconciled, true);
  assert.deepEqual((await get('/v1/reconcile/months')).months, [{ month: '2026-04', open: 1 }]);
});

test('move into a closed month: uncounted rows stay unmarked, pending and removed rows do not keep a month open, an amount-changed row does', async () => {
  const { deps, mark } = api();
  seedCategory(deps.db, { id: 'pay', name: 'Synthetic Pay', isIncome: true });
  seedCategory(deps.db, { id: 'xfer', name: 'Synthetic Transfer', isTransfer: true });
  const move = async (id: string, date: string) =>
    (await buildApp(deps).inject({ method: 'PATCH', url: `/v1/transactions/${id}`, headers: { ...AUTH, 'idempotency-key': `mv-${id}-${date}` }, payload: { date } })).json();
  await mark('jan', true);
  seedTxn(deps.db, { id: 'pend', accountId: 'chk', date: '2026-01-10', amountCents: -70, categoryId: 'food', pending: true });
  seedTxn(deps.db, { id: 'gone', accountId: 'chk', date: '2026-01-11', amountCents: -80, categoryId: 'food', removedAt: 'x' });
  seedTxn(deps.db, { id: 'inc', accountId: 'chk', date: '2026-03-03', amountCents: -90, categoryId: 'pay' });
  seedTxn(deps.db, { id: 'tr', accountId: 'chk', date: '2026-03-04', amountCents: -95, categoryId: 'xfer' });
  assert.equal((await move('inc', '2026-01-20')).reconciled, false);
  assert.equal((await move('tr', '2026-01-21')).reconciled, false);
  const moved = await move('mar', '2026-01-22');
  assert.equal(moved.reconciled, true);
  assert.equal(moved.amountCents, -400);
  assert.equal((deps.db.prepare("SELECT reconciled_cents AS c FROM transactions WHERE id = 'mar'").get() as { c: number }).c, -400);
  deps.db.prepare("UPDATE transactions SET amount_cents = -150 WHERE id = 'jan'").run();
  seedTxn(deps.db, { id: 'z', accountId: 'chk', date: '2026-03-05', amountCents: -60, categoryId: 'food' });
  assert.equal((await move('z', '2026-01-25')).reconciled, false);
});
