import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settle, entryKey, type Tagged, type Link } from '../src/ious.ts';
import { buildApp } from '../src/app.ts';
import { fitSplitToAmount } from '../src/ledger.ts';
import { applyItems } from '../src/itemize.ts';
import { makeTestDeps, AUTH, seedAccount, seedCategory, seedPerson, seedSplit, seedTxn } from './helpers.ts';

let n = 0;
const e = (id: string, amount: number, o: Partial<Tagged> = {}): Tagged => ({
  person_id: 'p1', transaction_id: id, line_id: null, date: `2026-03-${String(10 + n).padStart(2, '0')}`, payee: id.toUpperCase(),
  amount, paid_by: 0, created_at: `2026-03-01T00:00:${String(n++).padStart(2, '0')}Z`, row_order: n, forgiven: 0, ...o,
});
const l = (payback: string, item: string, cents: number, at = '2026-04-01T00:00:00Z', o: Partial<Link> = {}): Link => ({
  id: `${payback}>${item}`, payback_transaction_id: payback, payback_line_id: null, item_transaction_id: item, item_line_id: null,
  amount_cents: cents, created_at: at, ...o,
});
const left = (s: ReturnType<typeof settle>) => Object.fromEntries([...s.items].map(([k, v]) => [k.split('|')[0], v.leftCents]));
const balance = (es: Tagged[]) => -es.reduce((s, x) => s + x.amount, 0);

test('unlinked paybacks settle the oldest items first', () => {
  const es = [e('dinner', -3000), e('concert', -6000), e('back', 4000)];
  assert.deepEqual(left(settle(es, [])), { dinner: 0, concert: 5000 });
});

test('a linked payback pays its item, the rest settles the oldest', () => {
  const es = [e('dinner', -3000), e('concert', -6000), e('back', 7000)];
  const s = settle(es, [l('back', 'concert', 6000)]);
  assert.deepEqual(left(s), { dinner: 2000, concert: 0 });
  assert.deepEqual(s.items.get(entryKey('concert', null))!.paybacks, [{ transactionId: 'back', lineId: null, date: es[2]!.date, amountCents: 6000 }]);
  assert.deepEqual(s.paidBack.get(entryKey('back', null)), [{ transactionId: 'concert', lineId: null, amountCents: 6000 }]);
});

test('partial and multi-item links', () => {
  const es = [e('a', -1000), e('b', -2000), e('c', -3000), e('back', 2500)];
  const s = settle(es, [l('back', 'c', 2000, '2026-04-01T00:00:00Z'), l('back', 'b', 500, '2026-04-02T00:00:00Z')]);
  assert.deepEqual(left(s), { a: 1000, b: 1500, c: 1000 });
});

test('links are capped by what the payback and the item have left after bank edits', () => {
  // the bank shrank the payback to 1500 and the item to 1000 after the owner linked 2000
  const es = [e('old', -4000), e('item', -1000), e('back', 1500)];
  const s = settle(es, [l('back', 'item', 2000)]);
  assert.deepEqual(left(s), { old: 3500, item: 0 }, 'link applies 1000 (item cap); the other 500 settles the oldest');
});

test('links to entries that are not this person\'s live items are ignored', () => {
  const es = [e('item', -1000), e('back', 1000)];
  assert.deepEqual(left(settle(es, [l('back', 'gone', 1000), l('gone-back', 'item', 1000)])), { item: 0 }, 'unlinked FIFO still settles it');
});

test('forgiveness lines and paid-by-them rows settle the oldest items (R1)', () => {
  const es = [e('a', -2000), e('b', -2000), e('forgave', 1000, { forgiven: 1 }), e('theypaid', 1500, { paid_by: 1 })];
  assert.deepEqual(left(settle(es, [])), { a: 0, b: 1500 });
});

test('paid-by and forgiven rows are never items and never carry links', () => {
  const es = [e('item', -1000), e('theypaid', 500, { paid_by: 1 })];
  const s = settle(es, [l('theypaid', 'item', 500)]);
  assert.equal(s.paidBack.get(entryKey('theypaid', null)), undefined);
  assert.equal(s.items.get(entryKey('item', null))!.paybacks.length, 0);
});

test('split lines are keyed by line', () => {
  const es = [e('t1', -2500, { line_id: 'L1' }), e('back', 2500)];
  const s = settle(es, [l('back', 't1', 2500, undefined, { item_line_id: 'L1' })]);
  assert.equal(s.items.get(entryKey('t1', 'L1'))!.leftCents, 0);
});

test('two paybacks linked to one item: the earlier is applied first, the later is capped and its rest settles the oldest other item', () => {
  const es = [e('old', -2000), e('item', -3000), e('b1', 2000), e('b2', 2000)];
  const s = settle(es, [l('b1', 'item', 2000), l('b2', 'item', 2000)]);
  assert.deepEqual(left(s), { old: 1000, item: 0 });
  assert.deepEqual(s.items.get(entryKey('item', null))!.paybacks.map((p) => [p.transactionId, p.amountCents]), [['b1', 2000], ['b2', 1000]]);
});

test('invariant on random synthetic ledgers: sum of left = max(balance, 0), never negative', () => {
  let seed = 7;
  let linkedWriteOffs = 0;
  const rnd = (k: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor(seed * k / 2 ** 32); };
  for (let run = 0; run < 300; run++) {
    const es: Tagged[] = [];
    for (let i = 0, count = 1 + rnd(12); i < count; i++) {
      const kind = rnd(5);
      const cents = 100 + rnd(9000);
      es.push(e(`r${run}-${i}`, kind < 3 ? -cents : cents, { paid_by: kind === 4 ? 1 : 0, forgiven: kind === 3 && rnd(4) === 0 ? 1 : 0 }));
    }
    // a write-off of part of what the owner owes, at any position, then a debt recorded after it
    if (balance(es) < 0 && rnd(2)) {
      es.splice(rnd(es.length + 1), 0, e(`r${run}-even`, -(1 + rnd(-balance(es))), { forgiven: 1 }));
      es.splice(rnd(es.length + 1), 0, e(`r${run}-late`, -(100 + rnd(5000))));
    }
    const items = es.filter((x) => x.amount < 0 && !x.forgiven);
    const backs = es.filter((x) => x.amount > 0 && !x.paid_by && !x.forgiven);
    const links: Link[] = [];
    for (const b of backs) for (const it of items) if (rnd(3) === 0) links.push(l(b.transaction_id, it.transaction_id, 1 + rnd(12000)));
    const s = settle(es, links);
    if (s.paidBack.size && es.some((t) => t.forgiven && t.amount < 0)) linkedWriteOffs++;
    const lefts = [...s.items.values()].map((v) => v.leftCents);
    assert.ok(lefts.every((x) => x >= 0));
    assert.equal(lefts.reduce((a, b) => a + b, 0), Math.max(balance(es), 0), `run ${run}`);
    assert.equal([...s.credit.values()].reduce((a, b) => a + b, 0), Math.max(-balance(es), 0), `credit run ${run}`);
  }
  assert.ok(linkedWriteOffs > 0, 'exercise write-offs with applied links');
});

test('a write-off takes the leftover credit before a debt dated earlier but recorded later', () => {
  const es = [e('early', -4000, { date: '2026-03-01' }), e('item', -10000), e('back', 15000), e('even', -5000, { forgiven: 1 })];
  const s = settle(es, []);
  assert.deepEqual(left(s), { early: 0, item: 4000 });
  assert.equal(balance(es), 4000);
});

test('a written-off overpayment cannot pay a new debt through a link; the picker sees the capacity cut', () => {
  const es = [e('item', -10000), e('back', 15000), e('even', -5000, { forgiven: 1 }), e('new', -4000)];
  assert.deepEqual(left(settle(es, [l('back', 'item', 10000), l('back', 'new', 4000, '2026-04-02T00:00:00Z')])), { item: 0, new: 4000 });
  assert.equal(settle(es.filter((x) => x.transaction_id !== 'back'), [], false).shortCents, 5000);
  assert.equal(settle(es, [l('back', 'item', 10000)], false).shortCents, 0, 'its unlinked 5000 covers the write-off');
});

test('two links from one payback onto one item report one entry each side', () => {
  const es = [e('item', -3000), e('back', 3000)];
  const s = settle(es, [l('back', 'item', 1000, '2026-04-01T00:00:00Z', { id: 'k1' }), l('back', 'item', 2000, '2026-04-02T00:00:00Z', { id: 'k2' })]);
  assert.deepEqual(s.items.get(entryKey('item', null))!.paybacks.map((p) => [p.transactionId, p.amountCents]), [['back', 3000]]);
  assert.deepEqual(s.paidBack.get(entryKey('back', null)), [{ transactionId: 'item', lineId: null, amountCents: 3000 }]);
});

test('a write-off uses excess from a shrunken charge before cutting another link', () => {
  const es = [e('a', -10), e('b', -5), e('first', 10), e('second', 10), e('even', -5, { forgiven: 1 })];
  const links = [l('first', 'a', 10), l('second', 'b', 10)];
  const s = settle(es, links);
  assert.equal(s.paidBack.get('first|')?.[0]?.amountCents, 10);
  assert.equal(s.paidBack.get('second|')?.[0]?.amountCents, 5);
  assert.equal(settle(es.filter((t) => t.transaction_id !== 'first'), links, false).shortCents, 0);
});

test('a removed charge releases its payback to cover a write-off', () => {
  const es = [e('a', -10), e('first', 10), e('second', 10), e('even', -10, { forgiven: 1 })];
  const links = [l('first', 'a', 10), l('second', 'removed', 10)];
  const s = settle(es, links);
  assert.equal(s.paidBack.get('first|')?.[0]?.amountCents, 10);
  assert.deepEqual(left(s), { a: 0 });
  assert.equal(settle([...es, e('later', 10)], links).credit.get('later|'), 10, 'the write-off uses the oldest unlinked credit first');
});

function app() {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'a1', subtype: 'checking' });
  seedPerson(deps.db, { id: 'p1', name: 'Synthetic Quill' });
  const a = buildApp(deps);
  const get = async (url: string) => (await a.inject({ method: 'GET', url, headers: AUTH })).json();
  const link = (id: string, payback: string, item: string, cents: number, itemLine: string | null = null) => deps.db.prepare(
    'INSERT INTO iou_links (id, payback_transaction_id, payback_line_id, item_transaction_id, item_line_id, amount_cents, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)')
    .run(id, payback, item, itemLine, cents, '2026-04-01T00:00:00Z');
  return { deps, get, link, send: (method: 'PUT' | 'PATCH', url: string, key: string, payload: object) =>
    a.inject({ method, url, headers: { ...AUTH, 'idempotency-key': key }, payload }) };
}

test('person detail lists open items oldest first, with left, totals and linked paybacks; history carries leftCents and paidBack', async () => {
  const { deps, get, link } = app();
  seedTxn(deps.db, { id: 'dinner', accountId: 'a1', date: '2026-03-01', amountCents: -3000, personId: 'p1', payee: 'SYNTHETIC DINNER' });
  seedTxn(deps.db, { id: 'concert', accountId: 'a1', date: '2026-03-02', amountCents: -6000, personId: 'p1', payee: 'SYNTHETIC CONCERT' });
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-05', amountCents: 2000, personId: 'p1' });
  link('k1', 'back', 'concert', 2000);
  const d = await get('/v1/people/p1');
  assert.deepEqual(d.openItems.map((i: { transactionId: string; leftCents: number; totalCents: number }) => [i.transactionId, i.leftCents, i.totalCents]),
    [['dinner', 3000, 3000], ['concert', 4000, 6000]]);
  assert.deepEqual(d.openItems[1].paybacks, [{ transactionId: 'back', lineId: null, date: '2026-03-05', amountCents: 2000 }]);
  const h = Object.fromEntries(d.history.map((x: { transactionId: string }) => [x.transactionId, x]));
  assert.equal(h.concert.leftCents, 4000);
  assert.deepEqual(h.back.paidBack, [{ transactionId: 'concert', lineId: null, amountCents: 2000 }]);
  assert.equal(h.dinner.paidBack, undefined);
  assert.equal(d.person.balanceCents, 7000, 'balance unchanged by links');
});

test('transaction iou: item left, payback paidBack with payees, null on split and untagged rows', async () => {
  const { deps, get, link } = app();
  seedTxn(deps.db, { id: 'concert', accountId: 'a1', date: '2026-03-02', amountCents: -6000, personId: 'p1', payee: 'SYNTHETIC CONCERT' });
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-05', amountCents: 6000, personId: 'p1' });
  seedTxn(deps.db, { id: 'split', accountId: 'a1', date: '2026-03-06', amountCents: -2000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'split', amountCents: -1000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'split', amountCents: -1000, categoryId: null });
  seedTxn(deps.db, { id: 'mine', accountId: 'a1', date: '2026-03-07', amountCents: -500 });
  link('k1', 'back', 'concert', 6000);
  assert.deepEqual((await get('/v1/transactions/concert')).iou, { leftCents: 0, paidBack: [] });
  assert.deepEqual((await get('/v1/transactions/back')).iou, { leftCents: null, paidBack: [{ transactionId: 'concert', lineId: null, amountCents: 6000, payee: 'SYNTHETIC CONCERT' }] });
  assert.equal((await get('/v1/transactions/split')).iou, null);
  assert.equal((await get('/v1/transactions/mine')).iou, null);
  const page = await get('/v1/transactions?personId=p1');
  assert.deepEqual(page.transactions.find((t: { id: string }) => t.id === 'concert').iou, { leftCents: 0, paidBack: [] }, 'lists carry it too');
});

test('PUT payback tags the deposit, clears its category, links items; GET offers open items without this payback', async () => {
  const { deps, get, send } = app();
  seedTxn(deps.db, { id: 'dinner', accountId: 'a1', date: '2026-03-01', amountCents: -3000, personId: 'p1' });
  seedTxn(deps.db, { id: 'concert', accountId: 'a1', date: '2026-03-02', amountCents: -6000, personId: 'p1' });
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-05', amountCents: 6000 });
  const choices = await get('/v1/transactions/dep/payback?personId=p1');
  assert.deepEqual(choices.items.map((i: { transactionId: string }) => i.transactionId), ['dinner', 'concert']);
  assert.deepEqual(choices.linked, []);
  const r = await send('PUT', '/v1/transactions/dep/payback', 'pb-1', { personId: 'p1', items: [{ transactionId: 'concert', amountCents: 6000 }] });
  assert.equal(r.statusCode, 200);
  assert.deepEqual([r.json().personId, r.json().categoryId], ['p1', null]);
  assert.deepEqual((await get('/v1/people/p1')).openItems.map((i: { transactionId: string }) => i.transactionId), ['dinner']);
  // editing: the item this payback closed is offered again in full (R2)
  const again = await get('/v1/transactions/dep/payback?personId=p1');
  assert.deepEqual(again.items.map((i: { transactionId: string; leftCents: number }) => [i.transactionId, i.leftCents]), [['dinner', 3000], ['concert', 6000]]);
  assert.deepEqual(again.linked, [{ transactionId: 'concert', lineId: null, amountCents: 6000 }]);
  // replace with "just the balance"
  assert.equal((await send('PUT', '/v1/transactions/dep/payback', 'pb-2', { personId: 'p1', items: [] })).statusCode, 200);
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM iou_links').get() as { n: number }).n, 0);
});

test('a 200-item payback keeps selection order when the bank reduces it', async () => {
  const { deps, get, send } = app();
  const items = Array.from({ length: 200 }, (_, i) => ({ transactionId: `item-${i}`, amountCents: 1 }));
  for (const { transactionId } of items) {
    seedTxn(deps.db, { id: transactionId, accountId: 'a1', date: '2026-02-28', amountCents: -1, personId: 'p1' });
  }
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-01', amountCents: 200, source: 'plaid', sourceId: 'd1' });
  const url = '/v1/transactions/dep/payback';
  assert.equal((await send('PUT', url, 'full', { personId: 'p1', items })).statusCode, 200);
  deps.db.prepare("UPDATE transactions SET amount_cents = 12 WHERE id = 'dep'").run();
  assert.equal((await get('/v1/transactions/dep')).iou.paidBack.at(-1).transactionId, 'item-11');
  assert.equal((await get(url + '?personId=p1')).linked[11].transactionId, 'item-11');
});

test('competing paybacks claim a charge once and the winning retry replays', async () => {
  const { deps, send, get } = app();
  const amountCents = 1_000_000_000;
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-02-28', amountCents: -amountCents, personId: 'p1' });
  const ids = ['dep1', 'dep2'];
  for (const id of ids) seedTxn(deps.db, { id, accountId: 'a1', date: '2026-03-01', amountCents });
  const put = (id: string, amount: number) => send('PUT', `/v1/transactions/${id}/payback`, id,
    { personId: 'p1', items: [{ transactionId: 'item', amountCents: amount }] });
  for (const bad of [0, -1, amountCents + 1]) assert.equal((await put('dep1', bad)).statusCode, 400);
  const results = await Promise.all(ids.map((id) => put(id, amountCents)));
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 400]);
  const winner = results.find((r) => r.statusCode === 200)!.json();
  const links = deps.db.prepare('SELECT id FROM iou_links WHERE payback_transaction_id = ?').pluck();
  const original = links.all(winner.id);
  assert.equal(original.length, 1);
  assert.deepEqual((await put(winner.id, amountCents)).json(), winner);
  assert.deepEqual(links.all(winner.id), original);
  assert.equal((await get('/v1/people/p1')).person.balanceCents, 0);
  assert.equal((await get('/v1/people/p1')).spentOnThemCents, amountCents);
});

test('PUT payback validation: other person, closed item, over item, over payback, duplicate, money out, split without line, forgiven', async () => {
  const { deps, send, link } = app();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'mine', accountId: 'a1', date: '2026-03-01', amountCents: -1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'theirs', accountId: 'a1', date: '2026-03-01', amountCents: -1000, personId: 'p2' });
  seedTxn(deps.db, { id: 'paid', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  link('k1', 'paid', 'mine', 1000);
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-05', amountCents: 500 });
  const put = (key: string, body: object, id = 'dep') => send('PUT', `/v1/transactions/${id}/payback`, key, body);
  const field = async (key: string, body: object, id?: string) => { const r = await put(key, body, id); return [r.statusCode, r.json().field]; };
  assert.deepEqual(await field('v1', { personId: 'p1', items: [{ transactionId: 'theirs', amountCents: 100 }] }), [400, 'items.0.transactionId']);
  assert.deepEqual(await field('v2', { personId: 'p1', items: [{ transactionId: 'mine', amountCents: 100 }] }), [400, 'items.0.transactionId'], 'closed by the other payback\'s link');
  seedTxn(deps.db, { id: 'big', accountId: 'a1', date: '2026-03-03', amountCents: -400, personId: 'p1' });
  assert.deepEqual(await field('v3', { personId: 'p1', items: [{ transactionId: 'big', amountCents: 401 }] }), [400, 'items.0.amountCents']);
  seedTxn(deps.db, { id: 'big2', accountId: 'a1', date: '2026-03-04', amountCents: -400, personId: 'p1' });
  assert.deepEqual(await field('v4', { personId: 'p1', items: [{ transactionId: 'big', amountCents: 300 }, { transactionId: 'big2', amountCents: 300 }] }), [400, 'items']);
  assert.deepEqual(await field('v5', { personId: 'p1', items: [{ transactionId: 'big', amountCents: 100 }, { transactionId: 'big', amountCents: 100 }] }), [400, 'items.1.transactionId']);
  assert.deepEqual(await field('v6', { personId: 'p1', items: [] }, 'mine'), [400, 'personId'], 'a payback is money in');
  seedTxn(deps.db, { id: 'sp', accountId: 'a1', date: '2026-03-06', amountCents: 800 });
  seedSplit(deps.db, { id: 'S1', transactionId: 'sp', amountCents: 400, categoryId: null });
  seedSplit(deps.db, { id: 'S2', transactionId: 'sp', amountCents: 400, categoryId: null });
  assert.equal((await put('v7', { personId: 'p1', items: [] }, 'sp')).statusCode, 409);
  assert.equal((await put('v8', { personId: 'p1', lineId: 'S1', items: [{ transactionId: 'big', amountCents: 400 }] }, 'sp')).statusCode, 200, 'a positive split line can be a payback');
  seedTxn(deps.db, { id: 'forg', accountId: 'a1', date: '2026-03-07', amountCents: 500 });
  deps.db.prepare("UPDATE transactions SET forgiven = 1 WHERE id = 'forg'").run();
  const locked = await put('v9', { personId: 'p1', items: [] }, 'forg');
  assert.deepEqual([locked.statusCode, locked.json().code], [409, 'FORGIVENESS_LOCKED']);
});

test('changing the person of a payback or an item drops its links (R6)', async () => {
  const { deps, send, link } = app();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  link('k1', 'back', 'item', 1000);
  await send('PATCH', '/v1/transactions/back', 'rp-1', { personId: 'p2' });
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM iou_links').get() as { n: number }).n, 0);
  link('k2', 'back', 'item', 1000);
  await send('PATCH', '/v1/transactions/back', 'rp-2', { notes: 'x' });
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM iou_links').get() as { n: number }).n, 1, 'other edits keep links');
});

test('re-saving a split keeps links on lines whose person is unchanged; splitting a linked row moves the link to the person line (R3)', async () => {
  const { deps, send, link } = app();
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -2000, personId: 'p1' });
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  link('k1', 'back', 'item', 1000);
  const split = { lines: [{ amountCents: -1000, categoryId: null, personId: 'p1', payee: null }, { amountCents: -1000, categoryId: null, personId: null, payee: null }] };
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'sp-1', split)).statusCode, 200);
  const row = () => deps.db.prepare('SELECT item_transaction_id AS t, item_line_id AS l FROM iou_links').get() as { t: string; l: string | null } | undefined;
  const personLine = (deps.db.prepare("SELECT id FROM split_lines WHERE transaction_id = 'item' AND person_id = 'p1'").get() as { id: string }).id;
  assert.deepEqual(row(), { t: 'item', l: personLine });
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'sp-2', split)).statusCode, 200, 'unchanged re-save');
  const newLine = (deps.db.prepare("SELECT id FROM split_lines WHERE transaction_id = 'item' AND person_id = 'p1'").get() as { id: string }).id;
  assert.deepEqual(row(), { t: 'item', l: newLine });
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'sp-3', { lines: [] })).statusCode, 200, 'unsplit');
  // un-splitting leaves the row with no person (writeSplit with no lines), so the link is dropped
  assert.equal(row(), undefined);
});

test('a split that collapses on a bank amount change, or itemizes down to one person, keeps the person line\'s links on the row (R3)', async () => {
  const { deps, link } = app();
  const row = () => deps.db.prepare('SELECT item_transaction_id AS t, item_line_id AS l FROM iou_links').get();
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-05', amountCents: 2000, personId: 'p1' });
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -2000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'item', amountCents: -1999, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'item', amountCents: -1, categoryId: null });
  link('k1', 'back', 'item', 1000, 'L1');
  deps.db.prepare("UPDATE transactions SET amount_cents = -1000 WHERE id = 'item'").run();
  fitSplitToAmount(deps.db, 'item', '2026-03-02T00:00:00Z');
  assert.deepEqual(row(), { t: 'item', l: null });
  seedTxn(deps.db, { id: 'item2', accountId: 'a1', date: '2026-03-01', amountCents: -1000 });
  seedSplit(deps.db, { id: 'M1', transactionId: 'item2', amountCents: -500, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'M2', transactionId: 'item2', amountCents: -500, categoryId: null });
  deps.db.prepare('DELETE FROM iou_links').run();
  link('k2', 'back', 'item2', 500, 'M1');
  applyItems(deps.db, 'item2', { items: [{ name: 'Synthetic Ticket', amountCents: 1000, people: ['p1'] }], taxCents: 0, tipCents: 0, feesCents: 0 }, '2026-03-02T00:00:00Z');
  assert.deepEqual(row(), { t: 'item2', l: null });
});

test('changing a split line\'s person drops its links; a payee edit keeps them (R6)', async () => {
  const { deps, send, link } = app();
  const count = () => (deps.db.prepare('SELECT COUNT(*) AS n FROM iou_links').get() as { n: number }).n;
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -2000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'item', amountCents: -1000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'item', amountCents: -1000, categoryId: null });
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  link('k1', 'back', 'item', 1000, 'L1');
  await send('PATCH', '/v1/transactions/item/lines/L1', 'pl-1', { payee: 'SYNTHETIC SHOW' });
  assert.equal(count(), 1);
  await send('PATCH', '/v1/transactions/item/lines/L1', 'pl-2', { personId: null });
  assert.equal(count(), 0);
});

test('setting a category on a row or a line drops its links (R6)', async () => {
  const { deps, send, link } = app();
  const count = () => (deps.db.prepare('SELECT COUNT(*) AS n FROM iou_links').get() as { n: number }).n;
  seedCategory(deps.db, { id: 'c1', name: 'Synthetic Fun' });
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-02', amountCents: 2000, personId: 'p1' });
  link('k1', 'back', 'item', 1000);
  await send('PATCH', '/v1/transactions/item', 'pc-1', { categoryId: 'c1' });
  assert.equal(count(), 0);
  seedTxn(deps.db, { id: 'sp', accountId: 'a1', date: '2026-03-01', amountCents: -2000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'sp', amountCents: -1000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'sp', amountCents: -1000, categoryId: null });
  link('k2', 'back', 'sp', 1000, 'L1');
  await send('PATCH', '/v1/transactions/sp/lines/L1', 'pc-2', { categoryId: 'c1' });
  assert.equal(count(), 0);
});

test('PUT payback for an archived person only when already tagged with them', async () => {
  const { deps, send } = app();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren', archived: true });
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-05', amountCents: 500 });
  seedTxn(deps.db, { id: 'dep2', accountId: 'a1', date: '2026-03-05', amountCents: 500, personId: 'p2' });
  const r = await send('PUT', '/v1/transactions/dep/payback', 'ar-1', { personId: 'p2', items: [] });
  assert.deepEqual([r.statusCode, r.json().field], [400, 'personId']);
  assert.equal((await send('PUT', '/v1/transactions/dep2/payback', 'ar-2', { personId: 'p2', items: [] })).statusCode, 200);
});

test('payback on a split line: GET lists its links, a person change replaces them', async () => {
  const { deps, get, send } = app();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'mine', accountId: 'a1', date: '2026-03-01', amountCents: -400, personId: 'p1' });
  seedTxn(deps.db, { id: 'theirs', accountId: 'a1', date: '2026-03-01', amountCents: -300, personId: 'p2' });
  seedTxn(deps.db, { id: 'sp', accountId: 'a1', date: '2026-03-06', amountCents: 800 });
  seedSplit(deps.db, { id: 'S1', transactionId: 'sp', amountCents: 400, categoryId: null });
  seedSplit(deps.db, { id: 'S2', transactionId: 'sp', amountCents: 400, categoryId: null });
  assert.equal((await send('PUT', '/v1/transactions/sp/payback', 'ln-1', { personId: 'p1', lineId: 'S1', items: [{ transactionId: 'mine', amountCents: 400 }] })).statusCode, 200);
  const choices = await get('/v1/transactions/sp/payback?personId=p1&lineId=S1');
  assert.deepEqual(choices.items.map((i: { transactionId: string }) => i.transactionId), ['mine']);
  assert.deepEqual(choices.linked, [{ transactionId: 'mine', lineId: null, amountCents: 400 }]);
  assert.deepEqual((await get('/v1/transactions/sp/payback?personId=p2&lineId=S1')).linked, [], 'another person sees no links');
  const r = await send('PUT', '/v1/transactions/sp/payback', 'ln-2', { personId: 'p2', lineId: 'S1', items: [{ transactionId: 'theirs', amountCents: 300 }] });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().splitLines.find((l: { id: string }) => l.id === 'S1').personId, 'p2');
  assert.deepEqual(deps.db.prepare('SELECT payback_line_id AS l, item_transaction_id AS i FROM iou_links').all(), [{ l: 'S1', i: 'theirs' }]);
});

test('editing a linked payback after a later unlinked one: GET offers its linked item, the same PUT succeeds (R2, links only)', async () => {
  const { deps, get, send, link } = app();
  seedTxn(deps.db, { id: 'x', accountId: 'a1', date: '2026-03-01', amountCents: -1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'y', accountId: 'a1', date: '2026-03-02', amountCents: -1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'p', accountId: 'a1', date: '2026-03-03', amountCents: 1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'q', accountId: 'a1', date: '2026-03-04', amountCents: 1000, personId: 'p1' });
  link('k1', 'p', 'x', 1000);
  const choices = await get('/v1/transactions/p/payback?personId=p1');
  assert.deepEqual(choices.items.map((i: { transactionId: string; leftCents: number }) => [i.transactionId, i.leftCents]), [['x', 1000], ['y', 1000]]);
  assert.deepEqual(choices.linked, [{ transactionId: 'x', lineId: null, amountCents: 1000 }]);
  assert.equal((await send('PUT', '/v1/transactions/p/payback', 'ed-1', { personId: 'p1', items: [{ transactionId: 'x', amountCents: 1000 }] })).statusCode, 200);
});

test('the picker counts a row they paid: a deposit sees only what is still owed', async () => {
  const { deps, get, send } = app();
  seedTxn(deps.db, { id: 'x', accountId: 'a1', date: '2026-03-01', amountCents: -739, personId: 'p1' });
  seedTxn(deps.db, { id: 'y', accountId: 'a1', date: '2026-03-02', amountCents: -1449, personId: 'p1' });
  seedTxn(deps.db, { id: 'paid', accountId: 'manual', source: 'manual', date: '2026-03-03', amountCents: -1782, paidByPersonId: 'p1' });
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-04', amountCents: 406 });
  const choices = await get('/v1/transactions/dep/payback?personId=p1');
  assert.deepEqual(choices.items.map((i: { transactionId: string; leftCents: number }) => [i.transactionId, i.leftCents]), [['y', 406]]);
  assert.equal((await send('PUT', '/v1/transactions/dep/payback', 'pc-1', { personId: 'p1', items: [{ transactionId: 'x', amountCents: 406 }] })).statusCode, 400);
  assert.equal((await send('PUT', '/v1/transactions/dep/payback', 'pc-2', { personId: 'p1', items: [{ transactionId: 'y', amountCents: 406 }] })).statusCode, 200);
  assert.equal((await get('/v1/people/p1')).person.balanceCents, 0);
});

test('a new deposit can be linked to a one-off older than the 50/50 lines an unlinked settle-up covered', async () => {
  const { deps, send } = app();
  seedTxn(deps.db, { id: 'oneoff', accountId: 'a1', date: '2026-03-01', amountCents: -1500, personId: 'p1' });
  seedTxn(deps.db, { id: 'rent', accountId: 'a1', date: '2026-03-02', amountCents: -2000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'rent', amountCents: -1000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'rent', amountCents: -1000, categoryId: null });
  seedTxn(deps.db, { id: 'settle', accountId: 'a1', date: '2026-03-05', amountCents: 1500, personId: 'p1' });
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-06', amountCents: 1500 });
  assert.equal((await send('PUT', '/v1/transactions/dep/payback', 'fl-1', { personId: 'p1', items: [{ transactionId: 'oneoff', amountCents: 1500 }] })).statusCode, 200);
});

test('PUT payback with another person drops item-side links of a charge the bank turned into money in, so flipping back cannot revive them (R6)', async () => {
  const { deps, send, link } = app();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'c', accountId: 'a1', date: '2026-03-01', amountCents: -1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'b', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  link('k1', 'b', 'c', 1000);
  deps.db.prepare("UPDATE transactions SET amount_cents = 1000 WHERE id = 'c'").run();
  assert.equal((await send('PUT', '/v1/transactions/c/payback', 'fx-1', { personId: 'p2', items: [] })).statusCode, 200);
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM iou_links').get() as { n: number }).n, 0);
});

test('re-saving a split with two lines for one person keeps each link on its own line; changing one line\'s person drops only its link (R3, R6)', async () => {
  const { deps, get, send, link } = app();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'old', accountId: 'a1', date: '2026-02-01', amountCents: -500, personId: 'p1' });
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -6000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'item', amountCents: -1000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'item', amountCents: -2000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L3', transactionId: 'item', amountCents: -3000, categoryId: null });
  seedTxn(deps.db, { id: 'b1', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'b2', accountId: 'a1', date: '2026-03-03', amountCents: 2000, personId: 'p1' });
  link('k1', 'b1', 'item', 1000, 'L1');
  link('k2', 'b2', 'item', 2000, 'L2');
  const lines = (p1: string) => ({ lines: [{ amountCents: -1000, categoryId: null, personId: p1, payee: null },
    { amountCents: -2000, categoryId: null, personId: 'p1', payee: null }, { amountCents: -3000, categoryId: null, personId: null, payee: null }] });
  const links = () => deps.db.prepare(`SELECT k.payback_transaction_id AS p, (SELECT COUNT(*) FROM split_lines s WHERE s.transaction_id = 'item' AND s.id < k.item_line_id) AS pos
    FROM iou_links k ORDER BY p`).all();
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'tl-1', lines('p1'))).statusCode, 200);
  assert.deepEqual(links(), [{ p: 'b1', pos: 0 }, { p: 'b2', pos: 1 }]);
  assert.deepEqual((await get('/v1/people/p1')).openItems.map((i: { transactionId: string; leftCents: number }) => [i.transactionId, i.leftCents]), [['old', 500]]);
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'tl-2', lines('p2'))).statusCode, 200);
  assert.deepEqual(links(), [{ p: 'b2', pos: 1 }]);
});

test('deleting the owner line in front of two linked lines for one person keeps each link on its own line (R3)', async () => {
  const { deps, send, link } = app();
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -6000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'item', amountCents: -3000, categoryId: null });
  seedSplit(deps.db, { id: 'L2', transactionId: 'item', amountCents: -1000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L3', transactionId: 'item', amountCents: -2000, categoryId: null, personId: 'p1' });
  seedTxn(deps.db, { id: 'b1', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'b2', accountId: 'a1', date: '2026-03-03', amountCents: 2000, personId: 'p1' });
  link('k1', 'b1', 'item', 1000, 'L2');
  link('k2', 'b2', 'item', 2000, 'L3');
  const lines = { lines: [{ amountCents: -4000, categoryId: null, personId: 'p1', payee: null }, { amountCents: -2000, categoryId: null, personId: 'p1', payee: null }] };
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'dl-1', lines)).statusCode, 200);
  assert.deepEqual(deps.db.prepare(`SELECT k.payback_transaction_id AS p, (SELECT COUNT(*) FROM split_lines s WHERE s.transaction_id = 'item' AND s.id < k.item_line_id) AS pos
    FROM iou_links k ORDER BY p`).all(), [{ p: 'b1', pos: 0 }, { p: 'b2', pos: 1 }]);
});

test('itemizing reorders the lines: the link follows the person to their line at its new position (R3)', () => {
  const { deps, link } = app();
  seedTxn(deps.db, { id: 'back', accountId: 'a1', date: '2026-03-05', amountCents: 500, personId: 'p1' });
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -1000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'item', amountCents: -500, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'item', amountCents: -500, categoryId: null });
  link('k1', 'back', 'item', 500, 'L1');
  applyItems(deps.db, 'item', { items: [{ name: 'Synthetic Mine', amountCents: 500, people: ['me'] }, { name: 'Synthetic Theirs', amountCents: 500, people: ['p1'] }],
    taxCents: 0, tipCents: 0, feesCents: 0 }, '2026-03-02T00:00:00Z');
  const personLine = (deps.db.prepare("SELECT id FROM split_lines WHERE transaction_id = 'item' AND person_id = 'p1'").get() as { id: string }).id;
  assert.ok(personLine.startsWith('01-'));
  assert.deepEqual(deps.db.prepare('SELECT item_line_id AS l FROM iou_links').all(), [{ l: personLine }]);
});

test('splitting a linked deposit moves its link to the person\'s positive line; un-splitting drops it (R3 payback side)', async () => {
  const { deps, send, link } = app();
  seedTxn(deps.db, { id: 'it', accountId: 'a1', date: '2026-03-01', amountCents: -2000, personId: 'p1' });
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-02', amountCents: 2000, personId: 'p1' });
  link('k1', 'dep', 'it', 1000);
  const row = () => deps.db.prepare('SELECT payback_line_id AS l FROM iou_links').get() as { l: string | null } | undefined;
  const split = { lines: [{ amountCents: 1000, categoryId: null, personId: null, payee: null }, { amountCents: 1000, categoryId: null, personId: 'p1', payee: null }] };
  assert.equal((await send('PUT', '/v1/transactions/dep/splits', 'ps-1', split)).statusCode, 200);
  const personLine = (deps.db.prepare("SELECT id FROM split_lines WHERE transaction_id = 'dep' AND person_id = 'p1'").get() as { id: string }).id;
  assert.deepEqual(row(), { l: personLine });
  assert.equal((await send('PUT', '/v1/transactions/dep/splits', 'ps-2', { lines: [] })).statusCode, 200);
  assert.equal(row(), undefined);
});

test('a reordered deposit split keeps a payback on its original line, even with two lines for one person', async () => {
  const { deps, send, get } = app();
  seedTxn(deps.db, { id: 'charge', accountId: 'a1', date: '2026-02-28', amountCents: -2, personId: 'p1' });
  seedTxn(deps.db, { id: 'dep', accountId: 'a1', date: '2026-03-01', amountCents: 3 });
  const lines = [1, 2].map((amountCents) => ({ id: `line-${amountCents}`, amountCents, personId: 'p1', categoryId: null, payee: 'Synthetic Quill' }));
  for (const line of lines) seedSplit(deps.db, { ...line, transactionId: 'dep' });
  const url = '/v1/transactions/dep/payback';
  const items = [{ transactionId: 'charge', lineId: null, amountCents: 2 }];
  assert.equal((await send('PUT', url, 'link', { personId: 'p1', lineId: 'line-2', items })).statusCode, 200);
  const moved = (await send('PUT', '/v1/transactions/dep/splits', 'move', { lines: lines.reverse() })).json().splitLines;
  assert.deepEqual((await get(`${url}?personId=p1&lineId=${moved[0].id}`)).linked, items);
  assert.deepEqual((await get(`${url}?personId=p1&lineId=${moved[1].id}`)).linked, []);
});

test('cleanup lists live rows in the Reimbursement category, unsplit or by a split line, newest first', async () => {
  const { deps, get } = app();
  seedCategory(deps.db, { id: 'c-r', name: 'Reimbursement', isTransfer: true });
  seedCategory(deps.db, { id: 'c-food', name: 'Food' });
  seedTxn(deps.db, { id: 'old', accountId: 'a1', date: '2026-01-01', amountCents: -1000, categoryId: 'c-r' });
  seedTxn(deps.db, { id: 'new', accountId: 'a1', date: '2026-02-01', amountCents: 1000, categoryId: 'c-r' });
  seedTxn(deps.db, { id: 'sp', accountId: 'a1', date: '2026-01-15', amountCents: -2000 });
  seedSplit(deps.db, { id: 'S1', transactionId: 'sp', amountCents: -1000, categoryId: 'c-r' });
  seedSplit(deps.db, { id: 'S2', transactionId: 'sp', amountCents: -1000, categoryId: 'c-food' });
  seedTxn(deps.db, { id: 'food', accountId: 'a1', date: '2026-02-02', amountCents: -500, categoryId: 'c-food' });
  seedCategory(deps.db, { id: 'c-fake', name: 'Reimbursements' });
  seedTxn(deps.db, { id: 'fake', accountId: 'a1', date: '2026-02-04', amountCents: -500, categoryId: 'c-fake' });
  seedTxn(deps.db, { id: 'gone', accountId: 'a1', date: '2026-02-03', amountCents: -500, categoryId: 'c-r', removedAt: '2026-02-04T00:00:00Z' });
  seedTxn(deps.db, { id: 'theypaid', accountId: 'a1', date: '2026-02-05', amountCents: -500, source: 'manual', categoryId: 'c-r', paidByPersonId: 'p1' });
  seedTxn(deps.db, { id: 'forg', accountId: 'a1', date: '2026-02-06', amountCents: 0 });
  seedSplit(deps.db, { id: 'F1', transactionId: 'forg', amountCents: 500, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'F2', transactionId: 'forg', amountCents: -500, categoryId: 'c-r' });
  deps.db.prepare("UPDATE transactions SET forgiven = 1 WHERE id = 'forg'").run();
  assert.deepEqual((await get('/v1/people/reimbursements-cleanup')).rows.map((r: { transaction: { id: string }; lineId: string | null }) => [r.transaction.id, r.lineId]),
    [['new', null], ['sp', 'S1'], ['old', null]]);
});

test('a split save with line ids keeps each link on its own line: deleting the first of two lines for one person drops only its link (R3, R6)', async () => {
  const { deps, send, link } = app();
  seedPerson(deps.db, { id: 'p2', name: 'Synthetic Wren' });
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -6000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'item', amountCents: -1000, categoryId: null, personId: 'p2' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'item', amountCents: -2000, categoryId: null, personId: 'p2' });
  seedSplit(deps.db, { id: 'L3', transactionId: 'item', amountCents: -3000, categoryId: null });
  seedTxn(deps.db, { id: 'b1', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p2' });
  seedTxn(deps.db, { id: 'b2', accountId: 'a1', date: '2026-03-03', amountCents: 2000, personId: 'p2' });
  link('k1', 'b1', 'item', 1000, 'L1');
  link('k2', 'b2', 'item', 2000, 'L2');
  const line = (id: string | undefined, amountCents: number, personId: string | null) => ({ ...(id ? { id } : {}), amountCents, categoryId: null, personId, payee: null });
  const ids = () => deps.db.prepare("SELECT id FROM split_lines WHERE transaction_id = 'item' ORDER BY id").all().map((r) => (r as { id: string }).id);
  const links = () => deps.db.prepare(`SELECT k.payback_transaction_id AS p, (SELECT COUNT(*) FROM split_lines s WHERE s.transaction_id = 'item' AND s.id < k.item_line_id) AS pos
    FROM iou_links k ORDER BY p`).all();
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'li-1', { lines: [line('L1', -1000, 'p2'), line('L2', -2000, 'p2'), line('L3', -3000, null)] })).statusCode, 200);
  assert.deepEqual(links(), [{ p: 'b1', pos: 0 }, { p: 'b2', pos: 1 }]);
  const [, b, me] = ids();
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'li-2', { lines: [line(b, -2000, 'p2'), line(undefined, -500, 'p2'), line(me, -3500, null)] })).statusCode, 200);
  assert.deepEqual(links(), [{ p: 'b2', pos: 0 }]);
  const [b2, , me2] = ids();
  assert.equal((await send('PUT', '/v1/transactions/item/splits', 'li-3', { lines: [line(b2, -2000, 'p1'), line(me2, -4000, null)] })).statusCode, 200);
  assert.deepEqual(links(), []);
});

test('split line ids: a duplicate is a 400; a stale sheet whose ids are not all current lines saves by rank like an app without ids', async () => {
  const { deps, send, link } = app();
  seedTxn(deps.db, { id: 'item', accountId: 'a1', date: '2026-03-01', amountCents: -6000 });
  seedTxn(deps.db, { id: 'other', accountId: 'a1', date: '2026-03-01', amountCents: -2000 });
  seedSplit(deps.db, { id: 'L1', transactionId: 'item', amountCents: -1000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L2', transactionId: 'item', amountCents: -2000, categoryId: null, personId: 'p1' });
  seedSplit(deps.db, { id: 'L3', transactionId: 'item', amountCents: -3000, categoryId: null });
  seedSplit(deps.db, { id: 'O1', transactionId: 'other', amountCents: -2000, categoryId: null });
  seedTxn(deps.db, { id: 'b1', accountId: 'a1', date: '2026-03-02', amountCents: 1000, personId: 'p1' });
  seedTxn(deps.db, { id: 'b2', accountId: 'a1', date: '2026-03-03', amountCents: 2000, personId: 'p1' });
  link('k1', 'b1', 'item', 1000, 'L1');
  link('k2', 'b2', 'item', 2000, 'L2');
  const put = (key: string, a: string, b: string, c?: string) => send('PUT', '/v1/transactions/item/splits', key, { lines: [
    { id: a, amountCents: -1000, categoryId: null, personId: 'p1', payee: null }, { id: b, amountCents: -2000, categoryId: null, personId: 'p1', payee: null },
    { ...(c ? { id: c } : {}), amountCents: -3000, categoryId: null, personId: null, payee: null }] });
  const dup = await put('bi-1', 'L1', 'L1');
  assert.equal(dup.statusCode, 400);
  assert.deepEqual([dup.json().field, dup.json().message], ['lines.1.id', 'lines.1.id: each line id once']);
  const links = () => deps.db.prepare(`SELECT k.payback_transaction_id AS p, (SELECT COUNT(*) FROM split_lines s WHERE s.transaction_id = 'item' AND s.id < k.item_line_id) AS pos
    FROM iou_links k ORDER BY p`).all();
  // swapped ids would swap the links; with a foreign id (and then an unknown one) they are ignored and the rank rule keeps each link at its rank
  assert.equal((await put('bi-2', 'L2', 'L1', 'O1')).statusCode, 200);
  assert.deepEqual(links(), [{ p: 'b1', pos: 0 }, { p: 'b2', pos: 1 }]);
  assert.equal((await put('bi-3', 'L2', 'L1', 'NOPE')).statusCode, 200);
  assert.deepEqual(links(), [{ p: 'b1', pos: 0 }, { p: 'b2', pos: 1 }]);
});
