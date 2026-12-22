import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { AUTH, makeTestDeps, seedAccount, seedCategory, seedPerson, seedTxn } from './helpers.ts';

function setup() {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'a1', type: 'credit' });
  seedCategory(deps.db, { id: 'c-food', name: 'Synthetic Food' });
  seedCategory(deps.db, { id: 'c-pay', name: 'Synthetic Pay', isIncome: true });
  seedPerson(deps.db, { id: 'p1', name: 'Synthetic Moss' });
  seedTxn(deps.db, { id: 'lunch', accountId: 'a1', date: '2026-03-01', amountCents: -4000, personId: 'p1', source: 'plaid', sourceId: 'l1' });
  const app = buildApp(deps);
  let n = 0;
  const get = async (url: string) => (await app.inject({ method: 'GET', url, headers: AUTH })).json();
  const send = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, key = `k${(n += 1)}`) =>
    app.inject({ method, url, headers: { ...AUTH, 'idempotency-key': key }, ...(payload ? { payload } : {}) });
  const forgive = (body: object, key?: string) => send('POST', '/v1/people/p1/forgive', body, key);
  return { deps, app, get, send, forgive };
}

test('forgiving part lowers the balance and counts as spending in Gifts, created once', async () => {
  const { get, forgive, deps } = setup();
  const r = await forgive({ amountCents: 1500, date: '2026-03-10', notes: 'Synthetic note' });
  assert.equal(r.statusCode, 201);
  const t = r.json();
  assert.deepEqual([t.amountCents, t.forgiven, t.payee], [0, true, 'Forgave Synthetic Moss']);
  assert.deepEqual(t.splitLines.map((l: { amountCents: number; personId: string | null }) => [l.amountCents, l.personId]), [[1500, 'p1'], [-1500, null]]);
  assert.equal((await get('/v1/people/p1')).person.balanceCents, 2500);
  const gifts = deps.db.prepare("SELECT id FROM categories WHERE name = 'Gifts'").all() as { id: string }[];
  assert.equal(gifts.length, 1);
  assert.equal(t.splitLines[1].categoryId, gifts[0]!.id);
  const spending = await get('/v1/spending?period=month&date=2026-03');
  assert.equal(spending.totalCents, 1500);
  assert.deepEqual(spending.categories.map((c: { name: string; spentCents: number }) => [c.name, c.spentCents]), [['Gifts', 1500]]);
  await forgive({ amountCents: 500, date: '2026-03-11' });
  assert.equal((deps.db.prepare("SELECT COUNT(*) AS n FROM categories WHERE name = 'Gifts'").get() as { n: number }).n, 1);
});

test('forgiving all, a chosen category, and the refusals', async () => {
  const { get, forgive, deps } = setup();
  assert.equal((await forgive({ amountCents: 4001, date: '2026-03-10' })).statusCode, 400);
  assert.equal((await forgive({ amountCents: 100, date: '2026-03-10', categoryId: 'c-pay' })).statusCode, 400, 'income category');
  assert.equal((await forgive({ amountCents: 100, date: '2026-03-10', categoryId: 'nope' })).statusCode, 400);
  const all = await forgive({ amountCents: 4000, date: '2026-03-10', categoryId: 'c-food' });
  assert.equal(all.json().splitLines[1].categoryId, 'c-food');
  assert.equal((await get('/v1/people/p1')).person.balanceCents, 0);
  assert.equal((await forgive({ amountCents: 1, date: '2026-03-10' })).statusCode, 409);
  deps.db.prepare("UPDATE people SET archived = 1 WHERE id = 'p1'").run();
  seedTxn(deps.db, { id: 'more', accountId: 'a1', date: '2026-03-12', amountCents: -700, personId: 'p1', source: 'plaid', sourceId: 'l2' });
  assert.equal((await forgive({ amountCents: 700, date: '2026-03-12' })).statusCode, 201, 'archived person with an open balance');
});

test('a forgiveness is locked against re-splitting and retagging, and deleting it restores the balance', async () => {
  const { app, get, send, forgive } = setup();
  const id = (await forgive({ amountCents: 1500, date: '2026-03-10' })).json().id as string;
  const lineId = (await get(`/v1/transactions/${id}`)).splitLines[0].id as string;
  assert.equal((await send('PUT', `/v1/transactions/${id}/splits`, { lines: [] })).statusCode, 409);
  assert.equal((await send('PATCH', `/v1/transactions/${id}/lines/${lineId}`, { personId: null })).statusCode, 409);
  const locked = await send('PATCH', `/v1/transactions/${id}`, { categoryId: 'c-food' });
  assert.equal(locked.statusCode, 409);
  assert.equal(locked.json().code, 'FORGIVENESS_LOCKED');
  assert.equal((await send('PATCH', `/v1/transactions/${id}`, { personId: 'p1' })).statusCode, 409);
  assert.equal((await send('PATCH', `/v1/transactions/${id}`, { paidByPersonId: 'p1' })).statusCode, 409);
  const jpeg = await app.inject({ method: 'PUT', url: `/v1/transactions/${id}/receipt`, headers: { ...AUTH, 'content-type': 'image/jpeg' }, payload: Buffer.from([0xff, 0xd8, 0xff, 0]) });
  assert.equal(jpeg.statusCode, 409);
  assert.equal(jpeg.json().code, 'FORGIVENESS_LOCKED');
  assert.equal((await send('PATCH', `/v1/transactions/${id}`, { notes: 'Synthetic' })).statusCode, 200);
  assert.equal((await send('DELETE', `/v1/transactions/${id}`)).statusCode, 200);
  assert.equal((await get('/v1/people/p1')).person.balanceCents, 4000);
});

test('replaying a key forgives once; suggestions ignore forgiveness rows', async () => {
  const { get, forgive } = setup();
  await forgive({ amountCents: 1000, date: '2026-03-10' }, 'same');
  await forgive({ amountCents: 1000, date: '2026-03-10' }, 'same');
  assert.equal((await get('/v1/people/p1')).person.balanceCents, 3000);
  assert.equal((await get('/v1/people/suggestions')).length, 0);
});

test('the default category: an income Gifts is refused, a lowercase gifts is reused', async () => {
  const { forgive, deps } = setup();
  seedCategory(deps.db, { id: 'c-gifts', name: 'Gifts', isIncome: true });
  assert.equal((await forgive({ amountCents: 100, date: '2026-03-10' })).statusCode, 400);
  assert.equal((deps.db.prepare('SELECT COUNT(*) FROM transactions WHERE forgiven = 1').pluck().get() as number), 0);
  deps.db.prepare("UPDATE categories SET name = 'gifts', is_income = 0 WHERE id = 'c-gifts'").run();
  const r = await forgive({ amountCents: 100, date: '2026-03-10' });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().splitLines[1].categoryId, 'c-gifts');
  assert.equal((deps.db.prepare("SELECT COUNT(*) FROM categories WHERE lower(name) = 'gifts'").pluck().get() as number), 1);
});

test('forgiveness checks the person before the owner date bounds', async () => {
  const { send } = setup();
  const r = await send('POST', '/v1/people/missing/forgive', { amountCents: 1, date: '1999-12-31' });
  assert.deepEqual([r.statusCode, r.json().code], [404, 'NOT_FOUND']);
});

test('a forgiveness date runs from 2000-01-01 to a year after today', async () => {
  const { forgive } = setup();
  for (const date of ['1999-12-31', '2027-03-16']) {
    const r = await forgive({ amountCents: 100, date });
    assert.deepEqual([r.statusCode, r.json().field], [400, 'date'], date);
  }
  assert.equal((await forgive({ amountCents: 100, date: '2027-03-15' })).statusCode, 201);
});

test('calling it even on what the owner owes: settled, the spending nets, and a later debt is untouched', async () => {
  const { get, forgive, send, deps } = setup();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'dinner', accountId: 'manual', date: '2026-03-02', amountCents: -3150, categoryId: 'c-food', paidByPersonId: 'p2' });
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-03', amountCents: -3080, personId: 'p2', source: 'plaid', sourceId: 'b1' });
  const even = (body: object) => send('POST', '/v1/people/p2/forgive', body);
  assert.deepEqual((await get('/v1/people/p2')).owedItems.map((i: { transactionId: string; totalCents: number; leftCents: number }) => [i.transactionId, i.totalCents, i.leftCents]),
    [['dinner', 3150, 70]]);
  assert.equal((await even({ amountCents: 71, date: '2026-03-04' })).statusCode, 400);
  const t = (await even({ amountCents: 70, date: '2026-03-04' })).json();
  assert.equal(t.payee, 'Called it even with Synthetic Wren');
  assert.deepEqual(t.splitLines.map((l: { amountCents: number; personId: string | null; categoryId: string | null }) => [l.amountCents, l.personId, l.categoryId]),
    [[-70, 'p2', null], [70, null, 'c-food']]);
  const p = await get('/v1/people/p2');
  assert.deepEqual([p.person.balanceCents, p.history[0].kind, p.history[0].settled, p.openItems, p.owedItems, p.forgivenCents], [0, 'forgiven', true, [], [], 0]);
  const food = (await get('/v1/spending?period=month&date=2026-03')).categories.find((c: { name: string }) => c.name === 'Synthetic Food');
  assert.equal(food.spentCents, 3080);
  assert.equal((await even({ amountCents: 1, date: '2026-03-04' })).json().code, 'NOTHING_OWED');
  seedTxn(deps.db, { id: 'later', accountId: 'a1', date: '2026-03-05', amountCents: -1000, personId: 'p2', source: 'plaid', sourceId: 'b2' });
  assert.deepEqual((await get('/v1/people/p2')).openItems.map((i: { leftCents: number }) => i.leftCents), [1000]);
  assert.equal((await forgive({ amountCents: 4000, date: '2026-03-10' })).statusCode, 201, 'they-owe-me forgiveness unchanged');
});

test('calling it even uses the newest remaining payer category and ignores fully used credit', async () => {
  const { deps, forgive, get } = setup();
  seedCategory(deps.db, { id: 'other', name: 'Synthetic Fern' });
  seedTxn(deps.db, { id: 'paid', accountId: 'a1', date: '2026-03-02', amountCents: 4000, personId: 'p1' });
  for (const categoryId of ['c-food', 'other']) {
    seedTxn(deps.db, { id: categoryId, accountId: 'manual', date: '2026-03-03', amountCents: -3, paidByPersonId: 'p1', categoryId });
  }
  const result = await forgive({ amountCents: 6, date: '2026-03-03' });
  assert.equal(result.json().splitLines[1].categoryId, 'other');
  assert.equal((await get('/v1/people/p1')).person.balanceCents, 0);
});

test('calling it even on an overpayment goes to Gifts and the extra never pays a later debt', async () => {
  const { get, send, deps } = setup();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'tickets', accountId: 'a1', date: '2026-03-02', amountCents: -520, personId: 'p2', source: 'plaid', sourceId: 't1' });
  seedTxn(deps.db, { id: 'paid', accountId: 'a1', date: '2026-03-03', amountCents: 600, personId: 'p2', source: 'plaid', sourceId: 't2' });
  seedTxn(deps.db, { id: 'later', accountId: 'a1', date: '2026-03-05', amountCents: -1000, personId: 'p2', source: 'plaid', sourceId: 't3' });
  assert.deepEqual((await get('/v1/people/p2')).openItems.map((i: { leftCents: number }) => i.leftCents), [920], 'the extra carries before');
  deps.db.prepare("DELETE FROM transactions WHERE id = 'later'").run();
  const t = (await send('POST', '/v1/people/p2/forgive', { amountCents: 80, date: '2026-03-04' })).json();
  assert.equal(t.splitLines[1].categoryId, deps.db.prepare("SELECT id FROM categories WHERE name = 'Gifts'").pluck().get());
  assert.equal((await get('/v1/people/p2')).person.balanceCents, 0);
  seedTxn(deps.db, { id: 'later', accountId: 'a1', date: '2026-03-05', amountCents: -1000, personId: 'p2', source: 'plaid', sourceId: 't3' });
  const p = await get('/v1/people/p2');
  assert.deepEqual([p.person.balanceCents, p.openItems.map((i: { leftCents: number }) => i.leftCents)], [1000, [1000]]);
  assert.equal((await get('/v1/transactions/later')).iou.leftCents, 1000);
});

test('after an overpayment is written off, the payback links only what it has left', async () => {
  const { get, send, deps } = setup();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'tickets', accountId: 'a1', date: '2026-03-02', amountCents: -520, personId: 'p2', source: 'plaid', sourceId: 't1' });
  seedTxn(deps.db, { id: 'paid', accountId: 'a1', date: '2026-03-03', amountCents: 600, personId: 'p2', source: 'plaid', sourceId: 't2' });
  await send('POST', '/v1/people/p2/forgive', { amountCents: 80, date: '2026-03-04' });
  seedTxn(deps.db, { id: 'later', accountId: 'a1', date: '2026-03-01', amountCents: -1000, personId: 'p2', source: 'plaid', sourceId: 't3' });
  assert.equal((await get('/v1/transactions/paid/payback?personId=p2')).capacityCents, 520);
  const put = (cents: number) => send('PUT', '/v1/transactions/paid/payback', { personId: 'p2', items: [{ transactionId: 'later', amountCents: cents }] });
  assert.equal((await put(600)).statusCode, 400);
  assert.equal((await put(520)).statusCode, 200);
  const p = await get('/v1/people/p2');
  assert.deepEqual([p.person.balanceCents, p.openItems.map((i: { leftCents: number }) => i.leftCents)], [1000, [480, 520]]);
});

test('a deposit corrected below its write-off still allows Just the balance', async () => {
  const { deps, get, send, forgive } = setup();
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-02', amountCents: 4500, personId: 'p1', source: 'plaid', sourceId: 'd1' });
  const url = '/v1/transactions/dep/payback';
  const link = { personId: 'p1', items: [{ transactionId: 'lunch', amountCents: 4000 }] };
  assert.equal((await send('PUT', url, link)).statusCode, 200);
  assert.equal((await forgive({ amountCents: 500, date: '2026-03-02' })).statusCode, 201);
  deps.db.prepare("UPDATE transactions SET amount_cents = 400 WHERE id = 'dep'").run();
  assert.equal((await get(url + '?personId=p1')).capacityCents, 0);
  assert.equal((await send('PUT', url, { personId: 'p1', items: [{ transactionId: 'lunch', amountCents: 1 }] })).statusCode, 400);
  assert.equal((await send('PUT', url, { personId: 'p1', items: [] })).statusCode, 200);
  assert.deepEqual((await get(url + '?personId=p1')).linked, []);
});

test('calling it even goes to Gifts when part of the leftover is an overpayment, even with a newer row they paid', async () => {
  const { send, deps } = setup();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'tickets', accountId: 'a1', date: '2026-03-02', amountCents: -500, personId: 'p2', source: 'plaid', sourceId: 't1' });
  seedTxn(deps.db, { id: 'paid', accountId: 'a1', date: '2026-03-03', amountCents: 600, personId: 'p2', source: 'plaid', sourceId: 't2' });
  seedTxn(deps.db, { id: 'snack', accountId: 'manual', date: '2026-03-04', amountCents: -30, categoryId: 'c-food', paidByPersonId: 'p2' });
  const t = (await send('POST', '/v1/people/p2/forgive', { amountCents: 130, date: '2026-03-05' })).json();
  assert.equal(t.splitLines[1].categoryId, deps.db.prepare("SELECT id FROM categories WHERE name = 'Gifts'").pluck().get());
});

test('a payback that arrives after a forgiveness of the same charge is what the owner owes, not the forgiveness', async () => {
  const { get, send, deps } = setup();
  seedPerson(deps.db, { id: 'p3', name: 'Synthetic Fern' });
  seedTxn(deps.db, { id: 'fern-lunch', accountId: 'a1', date: '2026-03-01', amountCents: -5000, personId: 'p3', source: 'plaid', sourceId: 'fern-1' });
  assert.equal((await send('POST', '/v1/people/p3/forgive', { amountCents: 5000, date: '2026-03-04' })).statusCode, 201);
  seedTxn(deps.db, { id: 'fern-late', accountId: 'a1', date: '2026-03-03', amountCents: 5000, personId: 'p3', source: 'plaid', sourceId: 'fern-2' });
  const p = await get('/v1/people/p3');
  assert.deepEqual([p.person.balanceCents, p.openItems, p.owedItems.map((i: { transactionId: string; leftCents: number }) => [i.transactionId, i.leftCents])],
    [-5000, [], [['fern-late', 5000]]]);
});
