import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProfileDrafts } from '@hermes/shared';
import { buildApp } from '../src/app.ts';
import { getReimbursements, getSpending } from '../src/cashflow.ts';
import { fillFromMemory } from '../src/ledger.ts';
import { getPerson } from '../src/people.ts';
import { getJob } from '../src/profile.ts';
import { project } from '../src/tax/projection.ts';
import { AUTH, makeTestDeps, seedAccount, seedCategory, seedPerson, seedSplit, seedTxn } from './helpers.ts';

const STUB = { payDate: '2026-03-13', grossCents: 300000, federalCents: 30000, otherPayCents: 6000, reimbursementCents: 6000, netCents: 276000 };

/** The plan's seed: Synthetic Quill owes 9000 over two charges; one job reimbursed by them; one stub with a 6000 reimbursement; its deposit. */
async function seed(o: { reimburser?: string | null; stub?: object | null; deposit?: Partial<Parameters<typeof seedTxn>[1]> | null } = {}) {
  const { deps } = makeTestDeps();
  const { db } = deps;
  const app = buildApp(deps);
  let n = 0;
  const get = async (url: string) => app.inject({ method: 'GET', url, headers: AUTH });
  const send = (method: 'POST' | 'PUT' | 'PATCH', url: string, payload?: object, key = `k${(n += 1)}`) =>
    app.inject({ method, url, headers: { ...AUTH, 'idempotency-key': key }, ...(payload ? { payload } : {}) });
  seedAccount(db, { id: 'acct-checking' });
  seedCategory(db, { id: 'cat-pay', name: 'Pay', isIncome: true });
  seedCategory(db, { id: 'cat-reimb', name: 'Reimbursement', isTransfer: true });
  seedPerson(db, { id: 'p-quill', name: 'Synthetic Quill' });
  seedPerson(db, { id: 'p-wren', name: 'Synthetic Wren' });
  seedTxn(db, { id: 'txn-c1', accountId: 'acct-checking', date: '2026-02-01', amountCents: -5000, personId: 'p-quill' });
  seedTxn(db, { id: 'txn-c2', accountId: 'acct-checking', date: '2026-02-10', amountCents: -4000, personId: 'p-quill' });
  seedTxn(db, { id: 'txn-r', accountId: 'acct-checking', date: '2026-03-02', amountCents: -2000, categoryId: 'cat-reimb' });
  const reimburser = o.reimburser === undefined ? 'p-quill' : o.reimburser;
  const jobId = (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current', ...(reimburser && { reimburserPersonId: reimburser }) })).json().id as string;
  const post = async (body: object) => (await send('POST', '/v1/pay-stubs', { jobId, ...STUB, ...body })).json().id as string;
  const stubId = o.stub === null ? '' : await post(o.stub ?? {});
  if (o.deposit !== null) seedTxn(db, { id: 'txn-d', accountId: 'acct-checking', date: '2026-03-13', amountCents: 276000, source: 'plaid', categoryId: 'cat-pay', ...o.deposit });
  const stub = async (id = stubId) => (await get(`/v1/pay-stubs/${id}`)).json();
  return { deps, db, get, send, jobId, stubId, post, stub };
}

test('a stub keeps its reimbursement; a write that omits it keeps it', async () => {
  const { send, stub, stubId, post } = await seed();
  assert.equal((await stub()).reimbursementCents, 6000);
  assert.equal((await send('PATCH', `/v1/pay-stubs/${stubId}`, { federalCents: 30000 })).json().reimbursementCents, 6000);
  assert.equal((await send('PATCH', `/v1/pay-stubs/${stubId}`, { reimbursementCents: null })).json().reimbursementCents, null);
  assert.equal((await stub()).reimbursementCents, null);
  assert.equal((await stub(await post({ payDate: '2026-02-27', reimbursementCents: undefined }))).reimbursementCents, null);
  assert.equal((await stub(await post({ payDate: '2026-02-13', reimbursementCents: 0 }))).reimbursementCents, 0);
});

test('a reimbursement above other pay is refused', async () => {
  const { send, stubId, jobId, stub } = await seed();
  const over = await send('POST', '/v1/pay-stubs', { jobId, ...STUB, payDate: '2026-02-27', reimbursementCents: 6001 });
  assert.deepEqual([over.statusCode, over.json().field, over.json().message], [400, 'reimbursementCents', 'reimbursementCents: must be at most otherPayCents']);
  const patched = await send('PATCH', `/v1/pay-stubs/${stubId}`, { reimbursementCents: 6001 });
  assert.deepEqual([patched.statusCode, patched.json().field], [400, 'reimbursementCents']);
  // no other pay at all: any reimbursement is above it
  assert.equal((await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-27', grossCents: 300000, netCents: 300000, reimbursementCents: 1 })).statusCode, 400);
  assert.equal((await stub()).reimbursementCents, 6000);
});

test('an older build lowering other pay below the reimbursement clears it', async () => {
  const { send, stubId, post } = await seed();
  const lowered = await send('PATCH', `/v1/pay-stubs/${stubId}`, { otherPayCents: 2000, netCents: 272000 });
  assert.equal(lowered.statusCode, 200);
  assert.deepEqual([lowered.json().otherPayCents, lowered.json().reimbursementCents], [2000, null]);
  const fresh = await post({ payDate: '2026-02-27' });
  const raised = await send('PATCH', `/v1/pay-stubs/${fresh}`, { otherPayCents: 7000, netCents: 277000 });
  assert.deepEqual([raised.statusCode, raised.json().otherPayCents, raised.json().reimbursementCents], [200, 7000, 6000]);
  // a build that knows the field and sends both is checked, not cleared
  assert.equal((await send('PATCH', `/v1/pay-stubs/${fresh}`, { otherPayCents: 2000, netCents: 272000, reimbursementCents: 6000 })).statusCode, 400);
  // an older build clearing other pay (null is 0) clears it too
  const cleared = await send('PATCH', `/v1/pay-stubs/${fresh}`, { otherPayCents: null, netCents: 270000 });
  assert.deepEqual([cleared.statusCode, cleared.json().otherPayCents, cleared.json().reimbursementCents], [200, 0, null]);
});

test('a job names who reimburses it; a write that omits it keeps it', async () => {
  const { send, get, jobId } = await seed({ reimburser: null, stub: null, deposit: null });
  assert.equal((await get(`/v1/jobs/${jobId}`)).json().reimburserPersonId, null);
  assert.equal((await send('PATCH', `/v1/jobs/${jobId}`, { reimburserPersonId: 'p-quill' })).json().reimburserPersonId, 'p-quill');
  assert.equal((await get(`/v1/jobs/${jobId}`)).json().reimburserPersonId, 'p-quill');
  assert.equal((await get('/v1/jobs')).json()[0].reimburserPersonId, 'p-quill');
  const titled = (await send('PATCH', `/v1/jobs/${jobId}`, { title: 'Synthetic Engineer' })).json();
  assert.deepEqual([titled.title, titled.reimburserPersonId], ['Synthetic Engineer', 'p-quill']);
  assert.equal((await send('PATCH', `/v1/jobs/${jobId}`, { reimburserPersonId: null })).json().reimburserPersonId, null);
  const made = await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER TWO', status: 'current', reimburserPersonId: 'p-wren' });
  assert.deepEqual([made.statusCode, made.json().reimburserPersonId], [201, 'p-wren']);
});

test('the reimburser must be a live person', async () => {
  const { send, db, jobId } = await seed({ stub: null, deposit: null });
  db.prepare("INSERT INTO people (id, name, archived, created_at) VALUES ('p-moss', 'Synthetic Moss', 1, 'seed')").run();
  for (const [id, message] of [['nobody', 'reimburserPersonId: unknown person'], ['p-moss', 'reimburserPersonId: person is archived']] as const) {
    for (const r of [await send('PATCH', `/v1/jobs/${jobId}`, { reimburserPersonId: id }), await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER TWO', status: 'current', reimburserPersonId: id })]) {
      assert.deepEqual([r.statusCode, r.json().message, r.json().field], [400, message, 'reimburserPersonId']);
    }
  }
  db.prepare("UPDATE people SET archived = 1 WHERE id = 'p-quill'").run();
  const kept = await send('PATCH', `/v1/jobs/${jobId}`, { title: 'x' });
  assert.deepEqual([kept.statusCode, kept.json().reimburserPersonId], [200, 'p-quill']);
  // an app that sends every field back unchanged is not refused either
  assert.equal((await send('PATCH', `/v1/jobs/${jobId}`, { title: 'y', reimburserPersonId: 'p-quill' })).statusCode, 200);
});

test('the offer draft has no reimburser', () => {
  assert.ok(!('reimburserPersonId' in ProfileDrafts.offer.shape));
  assert.ok('reimbursementCents' in ProfileDrafts.pay_stub.shape);
});

const MESSAGES = {
  no_job: 'assign the stub to a job first', mismatch: "the deposit no longer matches the stub's net pay",
  none: 'the stub has no reimbursement', no_reimburser: 'pick who reimburses you on the job', archived: 'the reimburser is archived: pick another',
  unlinked: 'link the stub to its deposit first', several: 'the paycheck is in several deposits: split it by hand', pending: 'the deposit is still pending',
  split: 'the deposit is already split', tagged: 'the deposit is tagged to someone, paid by someone, or forgiven: clear that first',
  too_large: 'the reimbursement is the whole deposit or more: mark the deposit by hand',
};
type S = Awaited<ReturnType<typeof seed>>;
const link = (s: S, ids: string[], split?: boolean, id = s.stubId) =>
  s.send('PUT', `/v1/pay-stubs/${id}/link`, { transactionIds: ids, ...(split !== undefined && { splitReimbursement: split }) });
const apply = (s: S, id = s.stubId) => s.send('POST', `/v1/pay-stubs/${id}/split-reimbursement`);
const deposit = async (s: S, id = 'txn-d') => (await s.get(`/v1/transactions/${id}`)).json();
const lines = async (s: S, id = 'txn-d') => ((await deposit(s, id)).splitLines as { amountCents: number; categoryId: string | null; personId: string | null }[])
  .map(({ amountCents, categoryId, personId }) => ({ amountCents, categoryId, personId }));
const PAY = { amountCents: 270000, categoryId: 'cat-pay', personId: null };
const REPAID = { amountCents: 6000, categoryId: null, personId: 'p-quill' };
const balance = (s: S, id = 'p-quill') => getPerson(s.db, id)!.person.balanceCents;
const income = (s: S) => getSpending(s.db, { period: 'month', date: '2026-03' }).inCents;
const TODAY = '2026-03-15';
/** what a refusal must leave as it was: the deposits' rows and lines, and the stub's links */
const state = (s: S, id: string) => JSON.stringify([
  s.db.prepare("SELECT id, amount_cents, category_id, person_id, category_owner_set, updated_at FROM transactions WHERE id LIKE 'txn-d%' ORDER BY id").all(),
  s.db.prepare('SELECT transaction_id, amount_cents, category_id, person_id FROM split_lines ORDER BY id').all(),
  s.db.prepare('SELECT transaction_id FROM pay_stub_deposits WHERE stub_id = ? ORDER BY transaction_id').all(id)]);
async function refused(s: S, call: () => ReturnType<S['send']>, reason: keyof typeof MESSAGES, id = s.stubId) {
  const before = state(s, id);
  const r = await call();
  assert.deepEqual([r.statusCode, r.json()], [409, { code: 'NO_REIMBURSEMENT_SPLIT', message: MESSAGES[reason] }], reason);
  assert.equal(state(s, id), before, `${reason}: nothing written`);
}
const ok = async (r: ReturnType<S['send']>) => assert.equal((await r).statusCode, 200);

test('linking with the split writes pay and a payback', async () => {
  const s = await seed();
  const r = await link(s, ['txn-d'], true);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), await s.stub());
  assert.deepEqual(r.json().transactionIds, ['txn-d']);
  const t = await deposit(s);
  assert.deepEqual([t.categoryId, t.personId, t.payStub, t.amountCents], [null, null, { id: s.stubId }, 276000]);
  assert.deepEqual(await lines(s), [PAY, REPAID]);
});

test('money after the split', async () => {
  const s = await seed();
  const reimbursements = getReimbursements(s.db, TODAY);
  const projected = [project(s.deps, 2026, TODAY), project(s.deps, 2027, TODAY)];
  assert.deepEqual([income(s), balance(s)], [276000, 9000]);
  await ok(link(s, ['txn-d'], true));
  assert.deepEqual([income(s), balance(s)], [270000, 3000], 'income and what Quill owes both drop by the 6000');
  assert.deepEqual(getPerson(s.db, 'p-quill')!.openItems.map((i) => [i.transactionId, i.leftCents]), [['txn-c2', 3000]], 'oldest first');
  assert.deepEqual(getReimbursements(s.db, TODAY), reimbursements, 'the Reimbursement category is untouched');
  assert.deepEqual([project(s.deps, 2026, TODAY), project(s.deps, 2027, TODAY)], projected, 'invariant: the projection does not read split lines');
  const line = (await deposit(s)).splitLines[1];
  const picker = await s.get(`/v1/transactions/txn-d/payback?personId=p-quill&lineId=${line.id}`);
  assert.equal(picker.statusCode, 200);
  assert.deepEqual(picker.json().items.map((i: { transactionId: string; leftCents: number }) => [i.transactionId, i.leftCents]), [['txn-c1', 5000], ['txn-c2', 4000]]);
  assert.equal(picker.json().capacityCents, 6000);
});

test('invariant: the projection reads neither other pay nor the reimbursement', async () => {
  const s = await seed();
  const withIt = [project(s.deps, 2026, TODAY), project(s.deps, 2027, TODAY)];
  assert.ok(JSON.stringify(withIt).includes('300000'), 'the stub is in the projection');
  assert.equal((await s.send('PATCH', `/v1/pay-stubs/${s.stubId}`, { otherPayCents: 0, reimbursementCents: 0, netCents: 270000 })).statusCode, 200);
  assert.deepEqual([project(s.deps, 2026, TODAY), project(s.deps, 2027, TODAY)], withIt);
});

test('an older build links as before', async () => {
  for (const flag of [undefined, false]) {
    const s = await seed();
    const before = await deposit(s);
    await ok(link(s, ['txn-d'], flag));
    assert.deepEqual(await deposit(s), { ...before, payStub: { id: s.stubId } });
    assert.equal(balance(s), 9000);
  }
});

test('reimbursed more than they owe shows as overpaid', async () => {
  const s = await seed();
  s.db.prepare("DELETE FROM transactions WHERE id = 'txn-c2'").run();
  assert.equal(balance(s), 5000);
  await ok(link(s, ['txn-d'], true));
  assert.equal(balance(s), -1000);
  assert.deepEqual(getPerson(s.db, 'p-quill')!.openItems, []);
});

test('an uncategorized deposit', async () => {
  const s = await seed({ deposit: { categoryId: null } });
  assert.equal(income(s), 0);
  await ok(link(s, ['txn-d'], true));
  assert.deepEqual(await lines(s), [{ ...PAY, categoryId: null }, REPAID]);
  assert.equal(income(s), 0, 'an uncategorized pay line is not income');
  assert.equal(balance(s), 3000);
});

test('refusals: a deposit already split by hand', async () => {
  const s = await seed();
  seedSplit(s.db, { id: 'l1', transactionId: 'txn-d', amountCents: 270000, categoryId: 'cat-pay' });
  seedSplit(s.db, { id: 'l2', transactionId: 'txn-d', amountCents: 6000, categoryId: 'cat-reimb' });
  const byHand = await lines(s);
  await refused(s, () => link(s, ['txn-d'], true), 'split');
  await ok(link(s, ['txn-d']));
  await refused(s, () => apply(s), 'split');
  assert.deepEqual(await lines(s), byHand);
  assert.equal(balance(s), 9000);
});

test('refusals: splitting twice, and linking again after an unlink', async () => {
  const s = await seed();
  await ok(link(s, ['txn-d'], true));
  await refused(s, () => apply(s), 'split');
  await refused(s, () => link(s, ['txn-d'], true), 'split');
  assert.deepEqual(await lines(s), [PAY, REPAID]);
  assert.equal(balance(s), 3000);
  await ok(link(s, []));
  assert.deepEqual([(await s.stub()).transactionIds, await lines(s), balance(s)], [[], [PAY, REPAID], 3000], 'unlinking keeps the split');
  await ok(link(s, ['txn-d']));
  assert.deepEqual([(await s.stub()).transactionIds, await lines(s), balance(s)], [['txn-d'], [PAY, REPAID], 3000]);
});

test('refusals: a paycheck in several deposits', async () => {
  const s = await seed({ deposit: { amountCents: 200000 } });
  seedTxn(s.db, { id: 'txn-d2', accountId: 'acct-checking', date: '2026-03-13', amountCents: 76000, source: 'plaid', categoryId: 'cat-pay' });
  await refused(s, () => link(s, ['txn-d', 'txn-d2'], true), 'several');
  await ok(link(s, ['txn-d', 'txn-d2']));
  await refused(s, () => apply(s), 'several');
});

test('refusals: no reimburser, an archived one', async () => {
  const s = await seed();
  const loose = await s.post({ jobId: null });
  await refused(s, () => link(s, ['txn-d'], true, loose), 'no_job', loose);
  await ok(link(s, ['txn-d'], undefined, loose));
  await refused(s, () => apply(s, loose), 'no_job', loose);
  await ok(link(s, [], undefined, loose));
  await ok(s.send('PATCH', `/v1/jobs/${s.jobId}`, { reimburserPersonId: null }));
  await refused(s, () => link(s, ['txn-d'], true), 'no_reimburser');
  await ok(link(s, ['txn-d']));
  await refused(s, () => apply(s), 'no_reimburser');
  await ok(s.send('PATCH', `/v1/jobs/${s.jobId}`, { reimburserPersonId: 'p-quill' }));
  s.db.prepare("UPDATE people SET archived = 1 WHERE id = 'p-quill'").run();
  await refused(s, () => apply(s), 'archived');
  await ok(link(s, []));
  await refused(s, () => link(s, ['txn-d'], true), 'archived');
});

test('refusals: no reimbursement on the stub; a stub that states none uses other pay', async () => {
  const zero = await seed({ stub: { reimbursementCents: 0 } });
  await refused(zero, () => link(zero, ['txn-d'], true), 'none');
  const nothing = await seed({ stub: { otherPayCents: 0, reimbursementCents: undefined, netCents: 270000 }, deposit: { amountCents: 270000 } });
  assert.equal((await nothing.stub()).reimbursementCents, null);
  await refused(nothing, () => link(nothing, ['txn-d'], true), 'none');
  const old = await seed({ stub: { reimbursementCents: undefined } });
  assert.deepEqual([(await old.stub()).reimbursementCents, (await old.stub()).otherPayCents], [null, 6000]);
  // the link step splits only a reimbursement the stub states; other pay is offered in the job's list alone
  await refused(old, () => link(old, ['txn-d'], true), 'none');
  await ok(link(old, ['txn-d']));
  await ok(apply(old));
  assert.deepEqual(await lines(old), [PAY, REPAID]);
});

test('refusals: the reimbursement is the whole deposit or more', async () => {
  const whole = await seed({ stub: { grossCents: 0, federalCents: 0, netCents: 6000 }, deposit: { amountCents: 6000 } });
  await refused(whole, () => link(whole, ['txn-d'], true), 'too_large');
  const cent = await seed({ stub: { grossCents: 1, federalCents: 0, netCents: 6001 }, deposit: { amountCents: 6001 } });
  await ok(link(cent, ['txn-d'], true));
  assert.deepEqual(await lines(cent), [{ ...PAY, amountCents: 1 }, REPAID], 'one cent of pay is still two lines');
});

test('refusals: the deposit no longer equals the stub net', async () => {
  const s = await seed();
  await ok(link(s, ['txn-d']));
  assert.equal('reimbursementSplits' in (await s.get(`/v1/jobs/${s.jobId}`)).json(), true);
  for (const amount of [200000, 5000, 6001, 276001]) {
    s.db.prepare("UPDATE transactions SET amount_cents = ? WHERE id = 'txn-d'").run(amount);
    assert.equal('reimbursementSplits' in (await s.get(`/v1/jobs/${s.jobId}`)).json(), false, `${amount} is not offered`);
    await refused(s, () => apply(s), 'mismatch');
  }
  s.db.prepare("UPDATE transactions SET amount_cents = 276000 WHERE id = 'txn-d'").run();
  await ok(apply(s));
  assert.deepEqual(await lines(s), [PAY, REPAID]);

  // a paycheck linked to two deposits stays one in two deposits after the bank removes a half
  const two = await seed({ deposit: { amountCents: 200000 } });
  seedTxn(two.db, { id: 'txn-d2', accountId: 'acct-checking', date: '2026-03-13', amountCents: 76000, source: 'plaid', categoryId: 'cat-pay' });
  await ok(link(two, ['txn-d', 'txn-d2']));
  two.db.prepare("UPDATE transactions SET removed_at = 'x' WHERE id = 'txn-d2'").run();
  assert.deepEqual((await two.stub()).transactionIds, ['txn-d']);
  assert.equal('reimbursementSplits' in (await two.get(`/v1/jobs/${two.jobId}`)).json(), false);
  await refused(two, () => apply(two), 'several');
});

test('unlinking ignores the split flag', async () => {
  const s = await seed();
  await ok(link(s, ['txn-d']));
  const r = await link(s, [], true);
  assert.deepEqual([r.statusCode, r.json().transactionIds, await lines(s)], [200, [], []]);
});

test('a retry under the same key replays the answer and splits once', async () => {
  const s = await seed();
  const body = { transactionIds: ['txn-d'], splitReimbursement: true };
  const first = await s.send('PUT', `/v1/pay-stubs/${s.stubId}/link`, body, 'same');
  const again = await s.send('PUT', `/v1/pay-stubs/${s.stubId}/link`, body, 'same');
  assert.deepEqual([first.statusCode, again.statusCode, again.json()], [200, 200, first.json()]);
  assert.deepEqual([await lines(s), balance(s)], [[PAY, REPAID], 3000]);

  const past = await seed();
  await ok(link(past, ['txn-d']));
  const one = await past.send('POST', `/v1/pay-stubs/${past.stubId}/split-reimbursement`, undefined, 'same');
  const two = await past.send('POST', `/v1/pay-stubs/${past.stubId}/split-reimbursement`, undefined, 'same');
  assert.deepEqual([one.statusCode, two.statusCode, two.json()], [200, 200, one.json()]);
  assert.deepEqual([await lines(past), balance(past)], [[PAY, REPAID], 3000]);
});

test('a reimburser with a linked payback and a forgiven amount', async () => {
  const s = await seed();
  // c1 8000, c2 4000; a 3000 payback pointed at c2; 1000 forgiven: 12000 - 3000 - 1000 = 8000 owed
  s.db.prepare("UPDATE transactions SET amount_cents = -8000 WHERE id = 'txn-c1'").run();
  seedTxn(s.db, { id: 'txn-p', accountId: 'acct-checking', date: '2026-02-15', amountCents: 3000, personId: 'p-quill' });
  await ok(s.send('PUT', '/v1/transactions/txn-p/payback', { personId: 'p-quill', items: [{ transactionId: 'txn-c2', amountCents: 3000 }] }));
  assert.equal((await s.send('POST', '/v1/people/p-quill/forgive', { amountCents: 1000, date: '2026-02-20' })).statusCode, 201);
  const open = () => getPerson(s.db, 'p-quill')!.openItems.map((i) => [i.transactionId, i.leftCents]);
  // the link leaves c2 1000; the forgiven 1000 comes off the oldest, c1
  assert.deepEqual([balance(s), open()], [8000, [['txn-c1', 7000], ['txn-c2', 1000]]]);
  await ok(link(s, ['txn-d']));
  assert.equal((await s.get(`/v1/jobs/${s.jobId}`)).json().reimbursementSplits[0].balanceAfterCents, 2000);
  await ok(apply(s));
  // the 6000 is unlinked, so it goes to the oldest: c1 7000 - 6000; c2 keeps its 1000
  assert.deepEqual([balance(s), open()], [2000, [['txn-c1', 1000], ['txn-c2', 1000]]]);
  assert.deepEqual(s.db.prepare('SELECT payback_transaction_id AS p, item_transaction_id AS i, amount_cents AS c FROM iou_links').all(), [{ p: 'txn-p', i: 'txn-c2', c: 3000 }]);
});

test('a job read looks up balances once, however many stubs it lists', async () => {
  const s = await seed();
  const second = await s.post({ payDate: '2026-02-27' });
  seedTxn(s.db, { id: 'txn-d2', accountId: 'acct-checking', date: '2026-02-27', amountCents: 276000, source: 'plaid', categoryId: 'cat-pay' });
  await ok(link(s, ['txn-d']));
  await ok(link(s, ['txn-d2'], undefined, second));
  const prepare = s.db.prepare.bind(s.db);
  let reads = 0;
  s.db.prepare = ((sql: string) => { if (sql.includes('match_text, archived FROM people')) reads += 1; return prepare(sql); }) as typeof s.db.prepare;
  assert.equal((await s.get(`/v1/jobs/${s.jobId}`)).json().reimbursementSplits.length, 2);
  assert.equal(reads, 1);
});

test('refusals: not linked, a removed deposit, a pending one, one marked as from a person, an unknown stub', async () => {
  const s = await seed();
  await refused(s, () => apply(s), 'unlinked');
  await ok(link(s, ['txn-d']));
  s.db.prepare("UPDATE transactions SET removed_at = 'x' WHERE id = 'txn-d'").run();
  await refused(s, () => apply(s), 'unlinked');

  const pending = await seed({ deposit: { pending: true } });
  await refused(pending, () => link(pending, ['txn-d'], true), 'pending');
  await ok(link(pending, ['txn-d']));
  await refused(pending, () => apply(pending), 'pending');
  pending.db.prepare("UPDATE transactions SET pending = 0 WHERE id = 'txn-d'").run();
  const applied = await apply(pending);
  assert.deepEqual([applied.statusCode, applied.json()], [200, await pending.stub()]);
  assert.deepEqual(await lines(pending), [PAY, REPAID]);

  const tagged = await seed({ deposit: { categoryId: null, personId: 'p-quill' } });
  await refused(tagged, () => link(tagged, ['txn-d'], true), 'tagged');
  assert.equal((await deposit(tagged)).personId, 'p-quill');
  // what a hand-made split refuses too: a row someone else paid, a forgiveness
  const paidBy = await seed({ deposit: { paidByPersonId: 'p-wren' } });
  await refused(paidBy, () => link(paidBy, ['txn-d'], true), 'tagged');
  await ok(link(paidBy, ['txn-d']));
  await refused(paidBy, () => apply(paidBy), 'tagged');
  const forgiven = await seed();
  await ok(link(forgiven, ['txn-d']));
  forgiven.db.prepare("UPDATE transactions SET forgiven = 1 WHERE id = 'txn-d'").run();
  await refused(forgiven, () => apply(forgiven), 'tagged');
  assert.equal('reimbursementSplits' in (await forgiven.get(`/v1/jobs/${forgiven.jobId}`)).json(), false);

  const missing = await apply(s, 'missing');
  assert.deepEqual([missing.statusCode, missing.json().message], [404, 'pay stub not found']);
});

test('a deposit re-dated after linking still splits', async () => {
  const s = await seed();
  await ok(link(s, ['txn-d']));
  s.db.prepare("UPDATE transactions SET date = '2026-03-20' WHERE id = 'txn-d'").run();
  assert.equal((await link(s, ['txn-d'], true)).statusCode, 400, 'no longer a link candidate');
  await ok(apply(s));
  assert.deepEqual(await lines(s), [PAY, REPAID]);
  assert.deepEqual((await s.stub()).transactionIds, ['txn-d']);
});

test('what the split leaves alone', async () => {
  const s = await seed({ deposit: { merchantName: 'Synthetic Employer' } });
  s.db.prepare("UPDATE transactions SET reconciled_at = 'x', reconciled_cents = 276000, notes = 'Synthetic note' WHERE id = 'txn-d'").run();
  const { reconciled, notes, date, amountCents, payee } = await deposit(s);
  assert.equal(reconciled, true);
  await ok(link(s, ['txn-d'], true));
  const t = await deposit(s);
  assert.deepEqual([t.reconciled, t.notes, t.date, t.amountCents, t.payee], [reconciled, notes, date, amountCents, payee]);
  assert.equal(s.db.prepare("SELECT category_owner_set FROM transactions WHERE id = 'txn-d'").pluck().get(), 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) FROM iou_links').pluck().get(), 0);
  const next = () => s.db.prepare("SELECT category_id FROM transactions WHERE id = 'txn-next'").pluck().get();
  seedTxn(s.db, { id: 'txn-next', accountId: 'acct-checking', date: '2026-03-27', amountCents: 270000, source: 'plaid', merchantName: 'Synthetic Employer' });
  fillFromMemory(s.db, 'now');
  assert.equal(next(), null, 'the split paycheck was the only one: nothing to learn from');
  assert.equal(s.db.prepare("SELECT category_id FROM transactions WHERE id = 'txn-d'").pluck().get(), null, 'and memory never recategorizes the split row');
  seedTxn(s.db, { id: 'txn-prev', accountId: 'acct-checking', date: '2026-02-27', amountCents: 270000, source: 'plaid', categoryId: 'cat-pay', merchantName: 'Synthetic Employer' });
  fillFromMemory(s.db, 'now');
  assert.equal(next(), 'cat-pay', 'an earlier unsplit paycheck still teaches');
});

const job = async (s: S) => (await s.get(`/v1/jobs/${s.jobId}`)).json();
const matches = async (s: S, id = s.stubId) => (await s.get(`/v1/pay-stubs/${id}/matches`)).json();
const offer = (s: S, over: object = {}) => ({ stubId: s.stubId, payDate: '2026-03-13', transactionId: 'txn-d', personId: 'p-quill', personName: 'Synthetic Quill',
  payCents: 270000, reimbursementCents: 6000, categoryId: 'cat-pay', fromOtherPay: false, balanceAfterCents: 3000, ...over });

test('the job lists past stubs to split', async () => {
  const s = await seed();
  assert.ok(!('reimbursementSplits' in await job(s)), 'not linked yet');
  await ok(link(s, ['txn-d']));
  const j = await job(s);
  assert.deepEqual(j.reimburser, { id: 'p-quill', name: 'Synthetic Quill', matchText: null, archived: false, balanceCents: 9000 });
  assert.deepEqual(j.reimbursementSplits, [offer(s)]);
  // every route that answers with the job carries them
  assert.deepEqual((await s.send('PATCH', `/v1/jobs/${s.jobId}`, { title: 'Synthetic Engineer' })).json().reimbursementSplits, [offer(s)]);
  s.db.prepare("UPDATE transactions SET category_id = NULL WHERE id = 'txn-d'").run();
  assert.deepEqual((await job(s)).reimbursementSplits, [offer(s, { categoryId: null })], 'an uncategorized deposit says so before it is applied');
  await ok(apply(s));
  const after = await job(s);
  assert.ok(!('reimbursementSplits' in after));
  assert.equal(after.reimburser.balanceCents, 3000);
});

test('a stub saved before this ships uses other pay', async () => {
  const s = await seed();
  s.db.prepare('UPDATE pay_stubs SET reimbursement_cents = NULL').run();
  await ok(link(s, ['txn-d']));
  assert.deepEqual((await job(s)).reimbursementSplits, [offer(s, { fromOtherPay: true })]);
  s.db.prepare('UPDATE pay_stubs SET reimbursement_cents = 0').run();
  assert.ok(!('reimbursementSplits' in await job(s)), 'a stub that states no reimbursement is not listed');
});

test('what the job does not list', async () => {
  const listed = async (s: S) => 'reimbursementSplits' in await job(s);
  const two = await seed({ deposit: { amountCents: 200000 } });
  seedTxn(two.db, { id: 'txn-d2', accountId: 'acct-checking', date: '2026-03-13', amountCents: 76000, source: 'plaid', categoryId: 'cat-pay' });
  await ok(link(two, ['txn-d', 'txn-d2']));
  assert.equal(await listed(two), false, 'two deposits');

  const s = await seed();
  await ok(link(s, ['txn-d']));
  assert.equal(await listed(s), true);
  const sql = (q: string) => s.db.prepare(q).run();
  for (const [what, change, undo] of [
    ['split by hand', "INSERT INTO split_lines (id, transaction_id, amount_cents, category_id) VALUES ('l1', 'txn-d', 270000, 'cat-pay'), ('l2', 'txn-d', 6000, 'cat-reimb')", 'DELETE FROM split_lines'],
    ['pending', 'UPDATE transactions SET pending = 1', 'UPDATE transactions SET pending = 0'],
    ['removed', "UPDATE transactions SET removed_at = 'x' WHERE id = 'txn-d'", "UPDATE transactions SET removed_at = NULL WHERE id = 'txn-d'"],
    ['unlinked', 'DELETE FROM pay_stub_deposits', "INSERT INTO pay_stub_deposits SELECT id, 'txn-d' FROM pay_stubs"],
  ] as const) {
    sql(change);
    assert.equal(await listed(s), false, what);
    sql(undo);
    assert.equal(await listed(s), true, `${what} undone`);
  }
  await ok(s.send('PATCH', `/v1/jobs/${s.jobId}`, { reimburserPersonId: null }));
  const none = await job(s);
  assert.deepEqual(['reimbursementSplits' in none, 'reimburser' in none], [false, false], 'no reimburser');
});

test('changing the reimburser', async () => {
  const s = await seed();
  const second = await s.post({ payDate: '2026-02-27' });
  seedTxn(s.db, { id: 'txn-d2', accountId: 'acct-checking', date: '2026-02-27', amountCents: 276000, source: 'plaid', categoryId: 'cat-pay' });
  await ok(link(s, ['txn-d']));
  await ok(link(s, ['txn-d2'], undefined, second));
  const older = { stubId: second, payDate: '2026-02-27', transactionId: 'txn-d2' };
  // each preview is that one split alone: both start from the 9000 owed
  assert.deepEqual((await job(s)).reimbursementSplits, [offer(s), offer(s, older)], 'newest first');
  await ok(apply(s));
  await ok(s.send('PATCH', `/v1/jobs/${s.jobId}`, { reimburserPersonId: 'p-wren' }));
  assert.deepEqual(await lines(s), [PAY, REPAID], 'a split keeps the person it was written with');
  const j = await job(s);
  assert.deepEqual(j.reimbursementSplits, [offer(s, { ...older, personId: 'p-wren', personName: 'Synthetic Wren', balanceAfterCents: -6000 })]);
  assert.deepEqual([j.reimburser.id, j.reimburser.balanceCents, balance(s)], ['p-wren', 0, 3000]);
  s.db.prepare("UPDATE people SET archived = 1 WHERE id = 'p-wren'").run();
  const archived = await job(s);
  assert.deepEqual([archived.reimburser.archived, 'reimbursementSplits' in archived], [true, false]);
});

test('the link step offers the split', async () => {
  const keys = (m: object) => ['reimbursementSplits' in m, 'reimbursementHint' in m];
  const s = await seed();
  const m = await matches(s);
  assert.deepEqual(m.suggestions, [['txn-d']]);
  assert.deepEqual(m.reimbursementSplits, [offer(s)]);
  assert.ok(!('reimbursementHint' in m));
  // an older stub that states none gets no offer here, only in the job's list once linked; neither does one that states zero
  s.db.prepare('UPDATE pay_stubs SET reimbursement_cents = NULL').run();
  assert.deepEqual(keys(await matches(s)), [false, false]);
  s.db.prepare('UPDATE pay_stubs SET reimbursement_cents = 0').run();
  assert.deepEqual(keys(await matches(s)), [false, false]);
  s.db.prepare('UPDATE pay_stubs SET reimbursement_cents = 6000').run();
  s.db.prepare('UPDATE transactions SET pending = 1').run();
  assert.deepEqual([(await matches(s)).suggestions, keys(await matches(s)), (await matches(s)).reimbursementHint], [[['txn-d']], [false, true], 'pending'], 'pending');
  s.db.prepare('UPDATE transactions SET pending = 0').run();
  // Review Focus 3: split, unlinked, about to be linked again: no toggle
  await ok(link(s, ['txn-d'], true));
  await ok(link(s, []));
  assert.deepEqual([(await matches(s)).suggestions, keys(await matches(s))], [[['txn-d']], [false, false]], 'already split');

  const none = await seed({ reimburser: null });
  const pick = await matches(none);
  assert.deepEqual([pick.suggestions, keys(pick), pick.reimbursementHint], [[['txn-d']], [false, true], 'pick']);
  none.db.prepare('UPDATE pay_stubs SET reimbursement_cents = NULL').run();
  assert.deepEqual(keys(await matches(none)), [false, false], 'no hint for a stub that states no reimbursement');
  const loose = await matches(none, await none.post({ jobId: null }));
  assert.deepEqual([loose.suggestions, keys(loose)], [[['txn-d']], [false, false]], 'a stub with no job has no job to pick a reimburser on');
  none.db.prepare('UPDATE pay_stubs SET reimbursement_cents = 6000').run();
  none.db.prepare('UPDATE transactions SET pending = 1').run();
  assert.equal((await matches(none)).reimbursementHint, 'pick', 'no reimburser comes before a pending deposit');

  const gone = await seed({ deposit: null });
  gone.db.prepare("UPDATE people SET archived = 1 WHERE id = 'p-quill'").run();
  const archived = await matches(gone);
  assert.deepEqual([archived.suggestions, keys(archived), archived.reimbursementHint], [[], [false, true], 'archived'], 'the hint needs no deposit');

  const two = await seed({ deposit: { amountCents: 200000 } });
  seedTxn(two.db, { id: 'txn-d2', accountId: 'acct-checking', date: '2026-03-13', amountCents: 76000, source: 'plaid', categoryId: 'cat-pay' });
  assert.deepEqual([(await matches(two)).suggestions, keys(await matches(two))], [[['txn-d', 'txn-d2']], [false, false]], 'a paycheck in two deposits');
});

test('the projection and Ask do not carry the previews', async () => {
  const s = await seed();
  await ok(link(s, ['txn-d']));
  const j = getJob(s.db, s.jobId, TODAY)!;
  assert.deepEqual([j.reimburserPersonId, 'reimburser' in j, 'reimbursementSplits' in j], ['p-quill', false, false]);
});

test('the job names the stubs to split by hand', async () => {
  const s = await seed();
  const dep = (id: string, date: string, amountCents: number) => seedTxn(s.db, { id, accountId: 'acct-checking', date, amountCents, source: 'plaid', categoryId: 'cat-pay' });
  await ok(link(s, ['txn-d']));
  const fresh = await job(s);
  assert.deepEqual(['reimbursementSplits' in fresh, 'reimbursementByHand' in fresh], [true, false], 'an offered stub is not by hand; no key when empty');
  // a paycheck in two deposits (200000 + 76000 = 276000), and a stub with no reimbursement whose deposit will change
  const two = await s.post({ payDate: '2026-02-27' });
  dep('txn-e1', '2026-02-27', 200000);
  dep('txn-e2', '2026-02-27', 76000);
  await ok(link(s, ['txn-e1', 'txn-e2'], undefined, two));
  const plain = await s.post({ payDate: '2026-02-13', reimbursementCents: 0 });
  dep('txn-f', '2026-02-13', 276000);
  await ok(link(s, ['txn-f'], undefined, plain));
  s.db.prepare("UPDATE transactions SET amount_cents = 200000 WHERE id = 'txn-f'").run();
  let j = await job(s);
  assert.deepEqual([j.reimbursementByHand, j.reimbursementSplits.map((x: { stubId: string }) => x.stubId)], [[two], [s.stubId]]);
  s.db.prepare("UPDATE transactions SET amount_cents = 200000 WHERE id = 'txn-d'").run();
  j = await job(s);
  assert.deepEqual([j.reimbursementByHand, 'reimbursementSplits' in j], [[s.stubId, two], false], 'a changed deposit; newest first');
  s.db.prepare("UPDATE transactions SET amount_cents = 276000 WHERE id = 'txn-d'").run();
  await ok(apply(s));
  j = await job(s);
  assert.deepEqual([j.reimbursementByHand, 'reimbursementSplits' in j], [[two], false], 'a stub already split is neither');
  assert.ok(!('reimbursementByHand' in getJob(s.db, s.jobId, TODAY)!), 'not in the read the projection and Ask use');
  await ok(s.send('PATCH', `/v1/jobs/${s.jobId}`, { reimburserPersonId: null }));
  assert.ok(!('reimbursementByHand' in await job(s)), 'no reimburser, nothing to split');
});
