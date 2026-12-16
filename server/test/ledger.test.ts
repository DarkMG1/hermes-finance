import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { upsertAccounts } from '../src/sync/apply.ts';
import { makeTestDeps, AUTH, seedAccount, seedCategory, seedItem, seedTxn, seedSplit, seedPerson } from './helpers.ts';

function setup() {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'a1' });
  seedCategory(deps.db, { id: 'c-food', name: 'Food' });
  seedCategory(deps.db, { id: 'c-fun', name: 'Fun' });
  return { deps, app: buildApp(deps) };
}
const w = (key: string) => ({ ...AUTH, 'idempotency-key': key });

test('list is newest first, excludes removed, and pages with a cursor', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -100 });
  seedTxn(deps.db, { id: 't2', accountId: 'a1', date: '2026-03-02', amountCents: -200 });
  seedTxn(deps.db, { id: 't3', accountId: 'a1', date: '2026-03-03', amountCents: -300 });
  seedTxn(deps.db, { id: 'gone', accountId: 'a1', date: '2026-03-04', amountCents: -1, removedAt: 'x' });
  const p1 = (await app.inject({ method: 'GET', url: '/v1/transactions?limit=2', headers: AUTH })).json();
  assert.deepEqual(p1.transactions.map((t: { id: string }) => t.id), ['t3', 't2']);
  assert.ok(p1.nextCursor);
  const p2 = (await app.inject({ method: 'GET', url: `/v1/transactions?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`, headers: AUTH })).json();
  assert.deepEqual(p2.transactions.map((t: { id: string }) => t.id), ['t1']);
  assert.equal(p2.nextCursor, null);
});

test('search matches payee, merchant, description and notes; % is literal', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -1, merchantName: 'Synthetic Cafe' });
  seedTxn(deps.db, { id: 't2', accountId: 'a1', date: '2026-03-01', amountCents: -1, bankDescription: '100% SYNTHETIC' });
  const q = async (s: string) => (await app.inject({ method: 'GET', url: `/v1/transactions?q=${encodeURIComponent(s)}`, headers: AUTH })).json().transactions.map((t: { id: string }) => t.id);
  assert.deepEqual(await q('cafe'), ['t1']);
  assert.deepEqual(await q('100%'), ['t2']);
  assert.deepEqual(await q('%'), ['t2']);
});

test('detail returns display payee and split lines; unknown id is 404', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -500, merchantName: 'Synthetic Shop' });
  seedSplit(deps.db, { id: 's1', transactionId: 't1', amountCents: -300, categoryId: 'c-food' });
  seedSplit(deps.db, { id: 's2', transactionId: 't1', amountCents: -200, categoryId: 'c-fun' });
  const t = (await app.inject({ method: 'GET', url: '/v1/transactions/t1', headers: AUTH })).json();
  assert.equal(t.payee, 'Synthetic Shop');
  assert.equal(t.splitLines.length, 2);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/transactions/nope', headers: AUTH })).statusCode, 404);
});

test('patch sets owner fields only', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -500, source: 'plaid', sourceId: 'p1' });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('p-1'), payload: { categoryId: 'c-food', payee: 'Mine', notes: 'n' } });
  assert.equal(res.statusCode, 200);
  const t = res.json();
  assert.equal(t.categoryId, 'c-food');
  assert.equal(t.payee, 'Mine');
  assert.equal(t.amountCents, -500);
});

test('categorizing a bank row learns its Plaid category and fills only matching uncategorized unsplit bank rows', async () => {
  const { deps, app } = setup();
  const pc = 'FOOD_AND_DRINK_COFFEE';
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: 'p1', plaidCategory: pc });
  seedTxn(deps.db, { id: 'same', accountId: 'a1', date: '2026-03-02', amountCents: -1, source: 'applecard', sourceId: 'ac1', plaidCategory: pc });
  seedTxn(deps.db, { id: 'mine', accountId: 'a1', date: '2026-03-02', amountCents: -1, source: 'plaid', sourceId: 'p2', plaidCategory: pc, categoryId: 'c-fun' });
  seedTxn(deps.db, { id: 'split', accountId: 'a1', date: '2026-03-02', amountCents: -1, source: 'plaid', sourceId: 'p3', plaidCategory: pc });
  seedSplit(deps.db, { id: 's1', transactionId: 'split', amountCents: -1, categoryId: null });
  seedTxn(deps.db, { id: 'other', accountId: 'a1', date: '2026-03-02', amountCents: -1, source: 'plaid', sourceId: 'p4', plaidCategory: 'FOOD_AND_DRINK_GROCERIES' });
  seedTxn(deps.db, { id: 'manual', accountId: 'a1', date: '2026-03-02', amountCents: -1, plaidCategory: pc });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('p-learn'), payload: { categoryId: 'c-food' } });
  assert.equal(res.statusCode, 200);
  const cat = (id: string) => (deps.db.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(id) as { c: string | null }).c;
  assert.deepEqual(['t1', 'same', 'mine', 'split', 'other', 'manual'].map(cat), ['c-food', 'c-food', 'c-fun', null, null, null]);
  assert.deepEqual(deps.db.prepare('SELECT plaid_category, category_id FROM plaid_category_map').all(), [{ plaid_category: pc, category_id: 'c-food' }]);
});

test('a later categorization replaces the learned mapping and skips removed rows', async () => {
  const { deps, app } = setup();
  const pc = 'FOOD_AND_DRINK_COFFEE';
  deps.db.prepare('INSERT INTO plaid_category_map (plaid_category, category_id) VALUES (?, ?)').run(pc, 'c-food');
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: 'p1', plaidCategory: pc });
  seedTxn(deps.db, { id: 'gone', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: 'p2', plaidCategory: pc, removedAt: 'x' });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('p-relearn'), payload: { categoryId: 'c-fun' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(deps.db.prepare('SELECT category_id FROM plaid_category_map').all(), [{ category_id: 'c-fun' }]);
  assert.equal((deps.db.prepare("SELECT category_id AS c FROM transactions WHERE id = 'gone'").get() as { c: string | null }).c, null);
});

test('a category the owner cleared is not refilled when another row teaches the mapping', async () => {
  const { deps, app } = setup();
  const pc = 'FOOD_AND_DRINK_COFFEE';
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: 'p1', plaidCategory: pc, categoryId: 'c-fun' });
  seedTxn(deps.db, { id: 't2', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: 'p2', plaidCategory: pc });
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('p-clear'), payload: { categoryId: null } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/transactions/t2', headers: w('p-teach'), payload: { categoryId: 'c-food' } })).statusCode, 200);
  assert.equal((deps.db.prepare("SELECT category_id AS c FROM transactions WHERE id = 't1'").get() as { c: string | null }).c, null);
});

test('categorizing a transfer, income or card payment row learns nothing', async () => {
  const { deps, app } = setup();
  const pcs = ['LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'TRANSFER_OUT_ACCOUNT_TRANSFER', 'TRANSFER_IN_DEPOSIT', 'INCOME_SALARY'];
  pcs.forEach((pc, i) => {
    seedTxn(deps.db, { id: `t${i}`, accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: `p${i}`, plaidCategory: pc });
    seedTxn(deps.db, { id: `o${i}`, accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: `q${i}`, plaidCategory: pc });
  });
  for (const i of pcs.keys()) {
    const res = await app.inject({ method: 'PATCH', url: `/v1/transactions/t${i}`, headers: w(`p-nolearn-${i}`), payload: { categoryId: 'c-food' } });
    assert.equal(res.statusCode, 200);
  }
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM plaid_category_map').get() as { n: number }).n, 0);
  assert.equal((deps.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE id LIKE 'o%' AND category_id IS NOT NULL").get() as { n: number }).n, 0);
});

test('renaming an account survives a sync; null goes back to the bank name; unknown id is 404', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  seedItem(deps, { id: 'i1', plaidItemId: 'pi1', institutionName: 'Synthetic Bank', accessToken: 'tok' });
  const plaidAccount = { accountId: 'pa1', name: 'Synthetic Rewards', mask: '0001', type: 'credit', subtype: 'credit card', currentBalance: 1, availableBalance: null };
  upsertAccounts(deps.db, 'i1', [plaidAccount], 'now');
  const id = (deps.db.prepare("SELECT id FROM accounts WHERE plaid_account_id = 'pa1'").get() as { id: string }).id;
  const rename = (key: string, payload: { name: string | null }) => app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: w(key), payload });
  const res = await rename('a-1', { name: '  Synthetic Card  ' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().name, 'Synthetic Card');
  upsertAccounts(deps.db, 'i1', [{ ...plaidAccount, accountId: 'pa2', name: 'Synthetic Middle' }], 'now');
  const names = async () => (await app.inject({ method: 'GET', url: '/v1/accounts', headers: AUTH })).json().map((a: { name: string }) => a.name);
  assert.deepEqual(await names(), ['Synthetic Card', 'Synthetic Middle', 'Manual'], 'sorted by the shown name, hidden last');
  upsertAccounts(deps.db, 'i1', [plaidAccount], 'later');
  assert.equal((await names())[0], 'Synthetic Card');
  assert.equal((await rename('a-2', { name: null })).statusCode, 200);
  assert.deepEqual(await names(), ['Synthetic Middle', 'Synthetic Rewards', 'Manual']);
  assert.equal((await rename('a-3', { name: '   ' })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/accounts/nope', headers: w('a-4'), payload: { name: 'x' } })).statusCode, 404);
});

test('splits replace in entry order, must add up, can be removed, and count in spending by line', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -2490, source: 'plaid', sourceId: 'p1', categoryId: 'c-food' });
  const put = (key: string, lines: { amountCents: number; categoryId: string | null; notes?: string | null }[]) =>
    app.inject({ method: 'PUT', url: '/v1/transactions/t1/splits', headers: w(key), payload: { lines } });
  const res = await put('s-1', [{ amountCents: -1245, categoryId: 'c-fun', notes: 'mine' }, { amountCents: -1245, categoryId: 'c-food' }]);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().splitLines.map((l: { categoryId: string; notes: string | null }) => [l.categoryId, l.notes]), [['c-fun', 'mine'], ['c-food', null]]);
  assert.equal(res.json().categoryId, null);
  const spend = (await app.inject({ method: 'GET', url: '/v1/spending?period=month&date=2026-03', headers: AUTH })).json();
  assert.deepEqual(spend.categories.map((c: { categoryId: string; spentCents: number }) => [c.categoryId, c.spentCents]).sort(), [['c-food', 1245], ['c-fun', 1245]]);
  assert.equal((await put('s-1', [{ amountCents: -1245, categoryId: 'c-fun', notes: 'mine' }, { amountCents: -1245, categoryId: 'c-food' }])).statusCode, 200, 'replay');
  assert.equal((deps.db.prepare("SELECT COUNT(*) AS n FROM split_lines WHERE transaction_id = 't1'").get() as { n: number }).n, 2);
  const bad = await put('s-2', [{ amountCents: -1000, categoryId: null }, { amountCents: -1000, categoryId: null }]);
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().field, 'lines');
  assert.equal((await put('s-3', [{ amountCents: -2490, categoryId: null }])).statusCode, 400);
  assert.equal((await put('s-3b', [{ amountCents: -3000, categoryId: null }, { amountCents: 510, categoryId: null }])).statusCode, 400, 'mixed signs');
  assert.equal((await put('s-4', [{ amountCents: -1245, categoryId: 'c-missing' }, { amountCents: -1245, categoryId: null }])).statusCode, 400);
  assert.equal((deps.db.prepare("SELECT COUNT(*) AS n FROM split_lines WHERE transaction_id = 't1'").get() as { n: number }).n, 2, 'failed writes change nothing');
  const cleared = await put('s-5', []);
  assert.equal(cleared.statusCode, 200);
  assert.deepEqual(cleared.json().splitLines, []);
  assert.equal((deps.db.prepare("SELECT category_owner_set AS f FROM transactions WHERE id = 't1'").get() as { f: number }).f, 1);
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/transactions/nope/splits', headers: w('s-6'), payload: { lines: [] } })).statusCode, 404);
});

test('when the bank changes a split amount, spending still adds up to it; a split row cannot be categorized or teach', async () => {
  const { deps, app } = setup();
  const pc = 'FOOD_AND_DRINK_COFFEE';
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -1000, source: 'plaid', sourceId: 'p1', plaidCategory: pc });
  seedTxn(deps.db, { id: 'other', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: 'p2', plaidCategory: pc });
  const lines = [{ amountCents: -600, categoryId: 'c-food' }, { amountCents: -400, categoryId: 'c-fun' }];
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/transactions/t1/splits', headers: w('d-1'), payload: { lines } })).statusCode, 200);
  const spending = async () => (await app.inject({ method: 'GET', url: '/v1/spending?period=month&date=2026-03', headers: AUTH })).json();
  const byCat = (s: { categories: { categoryId: string | null; spentCents: number }[] }) => Object.fromEntries(s.categories.map((c) => [c.categoryId ?? 'none', c.spentCents]));
  deps.db.prepare("UPDATE transactions SET amount_cents = -1200 WHERE id = 't1'").run();
  assert.deepEqual(byCat(await spending()), { 'c-food': 600, 'c-fun': 400, none: 201 }, 'saved lines stay; the extra is uncategorized');
  deps.db.prepare("UPDATE transactions SET amount_cents = -800, plaid_category = NULL WHERE id = 't1'").run();
  assert.equal((await spending()).totalCents, 801, 'a smaller amount with no Plaid category still totals the bank amount');
  deps.db.prepare("UPDATE transactions SET amount_cents = -1001 WHERE id = 't1'").run();
  assert.equal((await spending()).totalCents, 1002, 'exact to the cent');
  seedCategory(deps.db, { id: 'c-xfer', name: 'Moves', isTransfer: true });
  seedTxn(deps.db, { id: 'pay', accountId: 'a1', date: '2026-03-02', amountCents: -500, source: 'plaid', sourceId: 'p3', plaidCategory: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
  const payLines = [{ amountCents: -250, categoryId: 'c-xfer' }, { amountCents: -250, categoryId: 'c-xfer' }];
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/transactions/pay/splits', headers: w('d-4'), payload: { lines: payLines } })).statusCode, 200);
  deps.db.prepare("UPDATE transactions SET amount_cents = -700 WHERE id = 'pay'").run();
  assert.equal((await spending()).totalCents, 1002, "a card payment's drift stays out of spending");
  const stale = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('d-2'), payload: { categoryId: 'c-food' } });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'SPLIT_TRANSACTION');
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM plaid_category_map').get() as { n: number }).n, 0);
  assert.equal((deps.db.prepare("SELECT category_id AS c FROM transactions WHERE id = 'other'").get() as { c: string | null }).c, null);
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('d-3'), payload: { notes: 'ok' } })).statusCode, 200);
});

test('a pending transaction can be split; removing a split that does not exist changes nothing', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 'pend', accountId: 'a1', date: '2026-03-01', amountCents: -2000, source: 'plaid', sourceId: 'p1', pending: true });
  seedTxn(deps.db, { id: 'plain', accountId: 'a1', date: '2026-03-01', amountCents: -2000, source: 'plaid', sourceId: 'p2', categoryId: 'c-food' });
  const lines = [{ amountCents: -1000, categoryId: null }, { amountCents: -1000, categoryId: null }];
  const pend = await app.inject({ method: 'PUT', url: '/v1/transactions/pend/splits', headers: w('sp-1'), payload: { lines } });
  assert.equal(pend.statusCode, 200);
  assert.equal(pend.json().splitLines.length, 2);
  const res = await app.inject({ method: 'PUT', url: '/v1/transactions/plain/splits', headers: w('sp-2'), payload: { lines: [] } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().categoryId, 'c-food');
  assert.equal((deps.db.prepare("SELECT category_owner_set AS f FROM transactions WHERE id = 'plain'").get() as { f: number }).f, 0);
});

test('unknown categoryId is a 400 field error', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -500 });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('p-2'), payload: { categoryId: 'c-missing' } });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { code: 'INVALID_REQUEST', message: 'categoryId: unknown category', field: 'categoryId' });
});

test('patch on a removed transaction is 404', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -1, removedAt: 'x' });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('p-3'), payload: { notes: 'x' } });
  assert.equal(res.statusCode, 404);
});

test('create adds a manual transaction once per key', async () => {
  const { deps, app } = setup();
  const body = { date: '2026-03-05', amountCents: -1250, payee: 'Synthetic Lunch', categoryId: 'c-food' };
  const a = await app.inject({ method: 'POST', url: '/v1/transactions', headers: w('c-1'), payload: body });
  const b = await app.inject({ method: 'POST', url: '/v1/transactions', headers: w('c-1'), payload: body });
  assert.equal(a.statusCode, 201);
  assert.equal(b.json().id, a.json().id);
  assert.equal(a.json().source, 'manual');
  assert.equal(a.json().accountId, 'manual');
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n, 1);
});

test('create can tag the whole row to a person (I paid, all theirs)', async () => {
  const { deps, app } = setup();
  seedPerson(deps.db, { id: 'p-quill', name: 'Synthetic Quill' });
  const res = await app.inject({ method: 'POST', url: '/v1/transactions', headers: w('c-p1'),
    payload: { date: '2026-03-05', amountCents: -1000, payee: 'Synthetic Market', personId: 'p-quill' } });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().personId, 'p-quill');
  assert.equal(res.json().categoryId, null);
  const both = await app.inject({ method: 'POST', url: '/v1/transactions', headers: w('c-p2'),
    payload: { date: '2026-03-05', amountCents: -1000, payee: 'x', personId: 'p-quill', categoryId: 'c-food' } });
  assert.equal(both.statusCode, 400);
  const ghost = await app.inject({ method: 'POST', url: '/v1/transactions', headers: w('c-p3'),
    payload: { date: '2026-03-05', amountCents: -1000, payee: 'x', personId: 'ghost' } });
  assert.equal(ghost.statusCode, 400);
});

test('create rejects choosing an account: added rows always go to the manual account', async () => {
  const { app } = setup();
  const res = await app.inject({ method: 'POST', url: '/v1/transactions', headers: w('c-2'), payload: { accountId: 'a1', date: '2026-03-05', amountCents: -1, payee: 'x' } });
  assert.equal(res.statusCode, 400);
});

test('delete works for manual rows only', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 'm1', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'manual' });
  seedTxn(deps.db, { id: 'b1', accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: 'p9' });
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/transactions/m1', headers: w('d-1') })).statusCode, 200);
  const bank = await app.inject({ method: 'DELETE', url: '/v1/transactions/b1', headers: w('d-2') });
  assert.equal(bank.statusCode, 409);
  assert.equal(bank.json().code, 'BANK_TRANSACTION');
});

test('accounts and categories list', async () => {
  const { deps, app } = setup();
  deps.db.exec("UPDATE accounts SET display_name = 'Zorblax Bank', balance_current_cents = 0 WHERE id = 'a1'");
  seedAccount(deps.db, { id: 'a2' });
  // display names sort the opposite way to bank names
  deps.db.exec("UPDATE accounts SET display_name = 'Synthetic Moss' WHERE id = 'a2'");
  seedCategory(deps.db, { id: 'c', name: 'Synthetic Fern', isTransfer: true });
  deps.db.exec("UPDATE categories SET hidden = 1 WHERE id = 'c'");
  const accounts = (await app.inject({ method: 'GET', url: '/v1/accounts', headers: AUTH })).json();
  assert.deepEqual(accounts.map((a: { id: string }) => a.id).slice(0, 2), ['a2', 'a1']);
  assert.equal(accounts.length, 3);
  assert.deepEqual(accounts[1], { id: 'a1', itemId: null, name: 'Zorblax Bank', mask: null, type: 'depository', subtype: null,
    balanceCurrentCents: 0, balanceAvailableCents: null, balanceAt: null, hidden: false });
  assert.equal(accounts[2].hidden, true);
  const categories = (await app.inject({ method: 'GET', url: '/v1/categories', headers: AUTH })).json();
  assert.equal(categories.length, 3);
  assert.deepEqual(categories[2], { id: 'c', name: 'Synthetic Fern', groupName: 'Group', isIncome: false, isTransfer: true, hidden: true });
});

test('categoryId filter matches the transaction category or any split line category', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -100, categoryId: 'c-food' });
  seedTxn(deps.db, { id: 't2', accountId: 'a1', date: '2026-03-02', amountCents: -500 });
  seedSplit(deps.db, { id: 's1', transactionId: 't2', amountCents: -300, categoryId: 'c-food' });
  seedSplit(deps.db, { id: 's2', transactionId: 't2', amountCents: -200, categoryId: 'c-fun' });
  seedTxn(deps.db, { id: 't3', accountId: 'a1', date: '2026-03-03', amountCents: -100, categoryId: 'c-fun' });
  const ids = async (c: string) => (await app.inject({ method: 'GET', url: `/v1/transactions?categoryId=${c}`, headers: AUTH })).json().transactions.map((t: { id: string }) => t.id);
  assert.deepEqual(await ids('c-food'), ['t2', 't1']);
  assert.deepEqual(await ids('c-fun'), ['t3', 't2']);
});

test('tagged lines and tagged transactions stay out of spending; responses carry personId', async () => {
  const { deps, app } = setup();
  seedPerson(deps.db, { id: 'p1', name: 'Synthetic Quill' });
  seedTxn(deps.db, { id: 'dinner', accountId: 'a1', date: '2026-03-02', amountCents: -9000 });
  seedSplit(deps.db, { id: '00-a', transactionId: 'dinner', amountCents: -3000, categoryId: 'c-food' });
  seedSplit(deps.db, { id: '01-b', transactionId: 'dinner', amountCents: -6000, categoryId: null, personId: 'p1' });
  // untagged, this bank-categorized inflow would net against spending as a refund
  seedTxn(deps.db, { id: 'repaid', accountId: 'a1', date: '2026-03-03', amountCents: 6000, personId: 'p1', source: 'plaid', sourceId: 'z1',
    plaidCategory: 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE' });
  seedTxn(deps.db, { id: 'lent', accountId: 'a1', date: '2026-03-04', amountCents: -2000, personId: 'p1' });
  const spend = (await app.inject({ method: 'GET', url: '/v1/spending?period=month&date=2026-03', headers: AUTH })).json();
  assert.equal(spend.totalCents, 3000);
  const dinner = (await app.inject({ method: 'GET', url: '/v1/transactions/dinner', headers: AUTH })).json();
  assert.deepEqual(dinner.splitLines.map((l: { personId: string | null }) => l.personId), [null, 'p1']);
  assert.equal(dinner.personId, null);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/transactions/lent', headers: AUTH })).json().personId, 'p1');
});

test('a card payment tagged with a transfer category teaches every uncategorized card payment, on both sides', async () => {
  const { deps, app } = setup();
  const pc = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT';
  seedCategory(deps.db, { id: 'c-ccp', name: 'Card Payment', isTransfer: true });
  seedAccount(deps.db, { id: 'card', type: 'credit' });
  seedTxn(deps.db, { id: 'pay', accountId: 'a1', date: '2026-03-01', amountCents: -5000, source: 'plaid', sourceId: 'p1', plaidCategory: pc });
  seedTxn(deps.db, { id: 'credit', accountId: 'card', date: '2026-03-01', amountCents: 5000, source: 'plaid', sourceId: 'p2', plaidCategory: pc });
  seedTxn(deps.db, { id: 'apple', accountId: 'card', date: '2026-03-02', amountCents: 3000, source: 'applecard', sourceId: 'ac1', plaidCategory: pc });
  seedTxn(deps.db, { id: 'mine', accountId: 'a1', date: '2026-03-02', amountCents: -100, source: 'plaid', sourceId: 'p3', plaidCategory: pc, categoryId: 'c-fun' });
  seedTxn(deps.db, { id: 'split', accountId: 'a1', date: '2026-03-02', amountCents: -100, source: 'plaid', sourceId: 'p4', plaidCategory: pc });
  seedSplit(deps.db, { id: 's1', transactionId: 'split', amountCents: -100, categoryId: null });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/pay', headers: w('ccp-1'), payload: { categoryId: 'c-ccp' } });
  assert.equal(res.statusCode, 200);
  const cat = (id: string) => (deps.db.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(id) as { c: string | null }).c;
  assert.deepEqual(['pay', 'credit', 'apple', 'mine', 'split'].map(cat), ['c-ccp', 'c-ccp', 'c-ccp', 'c-fun', null]);
  assert.deepEqual(deps.db.prepare('SELECT plaid_category, category_id FROM plaid_category_map').all(), [{ plaid_category: pc, category_id: 'c-ccp' }]);
});

test('a transfer category still teaches nothing from transfer or income rows', async () => {
  const { deps, app } = setup();
  seedCategory(deps.db, { id: 'c-xfer', name: 'Moves', isTransfer: true });
  const pcs = ['TRANSFER_OUT_ACCOUNT_TRANSFER', 'TRANSFER_IN_DEPOSIT', 'INCOME_SALARY'];
  pcs.forEach((pc, i) => {
    seedTxn(deps.db, { id: `t${i}`, accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: `p${i}`, plaidCategory: pc });
    seedTxn(deps.db, { id: `o${i}`, accountId: 'a1', date: '2026-03-01', amountCents: -1, source: 'plaid', sourceId: `q${i}`, plaidCategory: pc });
  });
  for (const i of pcs.keys()) {
    const res = await app.inject({ method: 'PATCH', url: `/v1/transactions/t${i}`, headers: w(`xfer-${i}`), payload: { categoryId: 'c-xfer' } });
    assert.equal(res.statusCode, 200);
  }
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM plaid_category_map').get() as { n: number }).n, 0);
  assert.equal((deps.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE id LIKE 'o%' AND category_id IS NOT NULL").get() as { n: number }).n, 0);
});

test('a transaction can be created already split, under the same rules as PUT /splits', async () => {
  const { deps, app } = setup();
  seedPerson(deps.db, { id: 'p1', name: 'Synthetic Quill' });
  const post = (key: string, payload: object) => app.inject({ method: 'POST', url: '/v1/transactions', headers: w(key), payload });
  const base = { date: '2026-03-05', amountCents: -4001, payee: 'Synthetic Cash' };
  const lines = [{ amountCents: -2001, categoryId: 'c-food' }, { amountCents: -2000, categoryId: null, personId: 'p1' }];
  const rows = () => (deps.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE payee = 'Synthetic Cash'").get() as { n: number }).n;

  const res = await post('cs-1', { ...base, splitLines: lines });
  assert.equal(res.statusCode, 201);
  const created = res.json() as { id: string; categoryId: string | null; splitLines: { amountCents: number; categoryId: string | null; personId: string | null }[] };
  assert.equal(created.categoryId, null);
  assert.deepEqual(created.splitLines.map((l) => [l.amountCents, l.categoryId, l.personId]), [[-2001, 'c-food', null], [-2000, null, 'p1']]);
  assert.equal((await post('cs-1', { ...base, splitLines: lines })).json().id, created.id, 'a replay returns the same row');
  assert.equal(rows(), 1);
  const person = (await app.inject({ method: 'GET', url: '/v1/people/p1', headers: AUTH })).json();
  assert.equal(person.person.balanceCents, 2000, 'their line is owed to you');

  const rejected: [string, object][] = [
    ['cs-sum', { ...base, splitLines: [{ amountCents: -1000, categoryId: 'c-food' }, { amountCents: -2000, categoryId: null, personId: 'p1' }] }],
    ['cs-sign', { ...base, splitLines: [{ amountCents: -5001, categoryId: 'c-food' }, { amountCents: 1000, categoryId: null }] }],
    ['cs-payer', { ...base, paidByPersonId: 'p1', splitLines: lines }],
    ['cs-category', { ...base, categoryId: 'c-fun', splitLines: lines }],
    ['cs-unknown', { ...base, splitLines: [{ amountCents: -2001, categoryId: 'nope' }, { amountCents: -2000, categoryId: null }] }],
    ['cs-one', { ...base, splitLines: [{ amountCents: -4001, categoryId: 'c-food' }] }],
  ];
  for (const [key, payload] of rejected) assert.equal((await post(key, payload)).statusCode, 400, key);
  assert.equal(rows(), 1, 'a rejected request writes nothing');

  const plain = await post('cs-empty', { ...base, payee: 'Synthetic Plain', categoryId: 'c-food', splitLines: [] });
  assert.equal(plain.statusCode, 201);
  assert.equal(plain.json().categoryId, 'c-food', 'empty splitLines is the same as none');
});

test('tagging a spending row with a transfer or income category teaches nothing and keeps its siblings in Spending', async () => {
  const { deps, app } = setup();
  const pc = 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE';
  seedCategory(deps.db, { id: 'c-xfer', name: 'Moves', isTransfer: true });
  seedCategory(deps.db, { id: 'c-pay', name: 'Pay', isIncome: true });
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -2000, source: 'plaid', sourceId: 'p1', plaidCategory: pc });
  seedTxn(deps.db, { id: 't2', accountId: 'a1', date: '2026-03-02', amountCents: -5000, source: 'plaid', sourceId: 'p2', plaidCategory: pc });
  seedTxn(deps.db, { id: 't3', accountId: 'a1', date: '2026-03-03', amountCents: -700, source: 'plaid', sourceId: 'p3', plaidCategory: pc });
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('sb-1'), payload: { categoryId: 'c-xfer' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/transactions/t3', headers: w('sb-2'), payload: { categoryId: 'c-pay' } })).statusCode, 200);
  const cat = (id: string) => (deps.db.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(id) as { c: string | null }).c;
  assert.deepEqual(['t1', 't2', 't3'].map(cat), ['c-xfer', null, 'c-pay'], 'only the tagged rows change');
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM plaid_category_map').get() as { n: number }).n, 0);
  const spending = (await app.inject({ method: 'GET', url: '/v1/spending?period=month&date=2026-03', headers: AUTH })).json();
  assert.equal(spending.totalCents, 5000, 'the untouched sibling still counts as spending');
});

test('PATCH date moves a row to another month and marks the date as the owner\'s', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-31', amountCents: -1500, source: 'plaid', sourceId: 'p1', categoryId: 'c-food' });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('d-1'), payload: { date: '2026-04-01' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().date, '2026-04-01');
  assert.equal((deps.db.prepare("SELECT date_owner_set AS f FROM transactions WHERE id = 't1'").get() as { f: number }).f, 1);
  const out = async (month: string) => (await app.inject({ method: 'GET', url: `/v1/spending?period=month&date=${month}`, headers: AUTH })).json().outCents;
  assert.deepEqual([await out('2026-03'), await out('2026-04')], [0, 1500]);
  const bad = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('d-2'), payload: { date: '2026-02-30' } });
  assert.equal(bad.statusCode, 400);
});

test('PATCH date works on a split row and 404s on a removed row', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-31', amountCents: -2000, source: 'plaid', sourceId: 'p1' });
  seedSplit(deps.db, { id: 'l1', transactionId: 't1', amountCents: -1000, categoryId: 'c-food' });
  seedSplit(deps.db, { id: 'l2', transactionId: 't1', amountCents: -1000, categoryId: 'c-fun' });
  const res = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('ds-1'), payload: { date: '2026-04-01' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().date, '2026-04-01');
  assert.equal(res.json().splitLines.length, 2);
  seedTxn(deps.db, { id: 'gone', accountId: 'a1', date: '2026-03-01', amountCents: -1, removedAt: 'x' });
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/transactions/gone', headers: w('ds-2'), payload: { date: '2026-04-01' } })).statusCode, 404);
});

test('Use bank date on a row without a bank date is a 409 and changes nothing', async () => {
  const { deps, app } = setup();
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -100 });
  const r = await app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w('nb-1'), payload: { date: null } });
  assert.deepEqual([r.statusCode, r.json().code, r.json().field], [409, 'NO_BANK_DATE', 'date']);
  assert.equal((deps.db.prepare("SELECT date FROM transactions WHERE id = 't1'").get() as { date: string }).date, '2026-03-01');
});

test('owner dates run from 2000-01-01 to a year after today', async () => {
  const { deps, app } = setup();
  seedPerson(deps.db, { id: 'p1', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-03-01', amountCents: -100, source: 'plaid', sourceId: 'p1' });
  const patch = (date: string) => app.inject({ method: 'PATCH', url: '/v1/transactions/t1', headers: w(`bp-${date}`), payload: { date } });
  const create = (date: string, extra = {}) => app.inject({ method: 'POST', url: '/v1/transactions', headers: w(`bc-${date}-${Object.keys(extra).length}`),
    payload: { date, amountCents: -100, payee: 'Synthetic Lamp', ...extra } });
  for (const send of [patch, create, (d: string) => create(d, { paidByPersonId: 'p1' })]) {
    for (const date of ['1999-12-31', '2027-03-16']) {
      const r = await send(date);
      assert.deepEqual([r.statusCode, r.json().field], [400, 'date'], date);
    }
    for (const date of ['2000-01-01', '2027-03-15']) assert.ok([200, 201].includes((await send(date)).statusCode), date);
  }
  assert.equal((await app.inject({ method: 'GET', url: '/v1/transactions?from=1999-01-01&to=1999-12-31', headers: AUTH })).statusCode, 200, 'filters are not bounded');
  const missing = await app.inject({ method: 'PATCH', url: '/v1/transactions/nope', headers: w('bp-missing'), payload: { date: '1999-12-31' } });
  assert.equal(missing.statusCode, 404, 'a missing row is a 404 before its date is checked');
});
