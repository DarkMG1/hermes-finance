import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { buildApp } from '../src/app.ts';
import { decryptToken } from '../src/crypto.ts';
import { PlaidError } from '../src/plaid/port.ts';
import { syncItem } from '../src/sync/run.ts';
import { syncHoldings } from '../src/investments.ts';
import { makeTestDeps, AUTH, seedAccount, seedItem, seedTxn } from './helpers.ts';

const w = (key: string) => ({ ...AUTH, 'idempotency-key': key });

test('overlapping link-session retries call Plaid once and return the same session', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = plaid.createLinkToken.bind(plaid);
  let calls = 0;
  plaid.createLinkToken = async (opts) => {
    calls += 1;
    entered.resolve();
    await release.promise;
    return create(opts);
  };
  const post = () => app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('overlap'), payload: { mode: 'create' } }).then((r) => r);
  const first = post();
  await entered.promise;
  const second = post();
  await setImmediate();
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.statusCode, b.statusCode, calls], [201, 201, 1]);
  assert.deepEqual(a.json(), b.json());
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM link_sessions').get() as { n: number }).n, 1);
});

test('overlapping completions with distinct keys share one token exchange', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('start'), payload: { mode: 'create' } })).json();
  plaid.getLinkResult = async () => ({ status: 'complete', publicToken: 'pub', institutionName: 'Zorblax Bank' });
  const exchange = plaid.exchangePublicToken.bind(plaid);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  plaid.exchangePublicToken = async (token) => {
    entered.resolve();
    await release.promise;
    if (plaid.exchanged.length) throw new PlaidError('INVALID_PUBLIC_TOKEN');
    return exchange(token);
  };
  const finish = async (key: string) => app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w(key) });
  const first = finish('one');
  await entered.promise;
  const second = finish('two');
  await setImmediate();
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.statusCode, b.statusCode, plaid.exchanged], [200, 200, ['pub']]);
  assert.deepEqual(a.json(), b.json());
});

test('link expiration uses the earlier instant across offsets and month ends', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  deps.now = () => new Date('2028-02-29T23:50:00Z');
  const create = plaid.createLinkToken.bind(plaid);
  plaid.createLinkToken = async (opts) => ({ ...await create(opts), expiration: '2028-03-01T01:55:00+02:00' });
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('offset'), payload: { mode: 'create' } })).json();
  assert.equal(Date.parse(s.expiresAt), Date.parse('2028-02-29T23:55:00Z'));
  deps.now = () => new Date('2028-03-01T00:01:00Z');
  const done = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('poll') });
  assert.equal(done.statusCode, 410);
});

test('an unparseable link expiration falls back to the session TTL', async () => {
  const { deps, plaid } = makeTestDeps();
  const create = plaid.createLinkToken.bind(plaid);
  plaid.createLinkToken = async (opts) => ({ ...await create(opts), expiration: 'soon' });
  const res = await buildApp(deps).inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('bad-exp'), payload: { mode: 'create' } });
  assert.equal(res.statusCode, 201);
  assert.ok(Date.parse(res.json().expiresAt) > deps.now().getTime());
});

test('create session returns the hosted link url', async () => {
  const { deps } = makeTestDeps();
  const res = await buildApp(deps).inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('l-1'), payload: { mode: 'create' } });
  assert.equal(res.statusCode, 201);
  const s = res.json();
  assert.match(s.url, /^https:\/\/hosted\.plaid\.test\//);
  assert.ok(s.sessionId);
});

test('completing a create session stores an encrypted token and syncs', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('l-2'), payload: { mode: 'create' } })).json();
  const pending = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('l-3'), payload: {} });
  assert.equal(pending.statusCode, 202);
  const linkToken = (deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(s.sessionId) as { link_token: string }).link_token;
  plaid.linkResults.set(linkToken, { status: 'complete', publicToken: 'pub-1', institutionName: 'Synthetic Bank' });
  const done = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('l-4'), payload: {} });
  assert.equal(done.statusCode, 200);
  assert.equal(done.json().institutionName, 'Synthetic Bank');
  assert.equal(done.json().status, 'ok');
  const item = deps.db.prepare('SELECT * FROM items').get() as { access_token_enc: string; plaid_item_id: string };
  assert.equal(decryptToken(item.access_token_enc, deps.config.tokenKey), 'access-pub-1');
  assert.equal(item.plaid_item_id, 'plaid-item-pub-1');
  assert.deepEqual(plaid.exchanged, ['pub-1']);
  // completing again replays without a second exchange
  const again = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('l-5'), payload: {} });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(plaid.exchanged, ['pub-1']);
});

test('update session fixes login without a new item or exchange', async () => {
  const { deps, plaid } = makeTestDeps();
  seedItem(deps, { id: 'i1', plaidItemId: 'pi1', institutionName: 'Synthetic Bank', accessToken: 'tok', status: 'login_required' });
  const app = buildApp(deps);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('u-1'), payload: { mode: 'update', itemId: 'i1' } })).json();
  const linkToken = (deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(s.sessionId) as { link_token: string }).link_token;
  plaid.linkResults.set(linkToken, { status: 'complete', publicToken: null, institutionName: null });
  const done = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('u-2'), payload: {} });
  assert.equal(done.json().status, 'ok');
  assert.deepEqual(plaid.exchanged, []);
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 1);
});

test('update for an unknown item is 404; exited link is 409; expired session is 410', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('x-1'), payload: { mode: 'update', itemId: 'nope' } })).statusCode, 404);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('x-2'), payload: { mode: 'create' } })).json();
  const linkToken = (deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(s.sessionId) as { link_token: string }).link_token;
  plaid.linkResults.set(linkToken, { status: 'exited' });
  assert.equal((await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('x-3'), payload: {} })).statusCode, 409);
  deps.db.prepare("UPDATE link_sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('x-4'), payload: {} })).statusCode, 410);
});

test('both bank lists and update completion keep the same fields and clear only required consent', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  seedItem(deps, { id: 'i', plaidItemId: 'p', institutionName: 'Zorblax Bank', accessToken: 'tok', status: 'login_required' });
  deps.db.exec("UPDATE items SET investments_status = 'not_supported', last_error_code = 'ITEM_LOGIN_REQUIRED'");
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('start'), payload: { mode: 'update', itemId: 'i' } })).json();
  plaid.getLinkResult = async () => ({ status: 'complete', publicToken: null, institutionName: null });
  const done = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('finish') });
  const bank = { itemId: 'i', institutionName: 'Zorblax Bank', status: 'ok', lastSyncedAt: deps.now().toISOString(), lastErrorCode: null };
  assert.deepEqual(done.json(), bank);
  assert.equal(deps.db.prepare("SELECT investments_status FROM items WHERE id = 'i'").pluck().get(), 'not_supported');
  for (const url of ['/v1/banks', '/v1/sync/status']) assert.deepEqual((await app.inject({ url, headers: AUTH })).json(), [bank]);
});

test('banks list never exposes tokens', async () => {
  const { deps } = makeTestDeps();
  seedItem(deps, { id: 'i1', plaidItemId: 'pi1', institutionName: 'Synthetic Bank', accessToken: 'tok-secret' });
  const body = (await buildApp(deps).inject({ method: 'GET', url: '/v1/banks', headers: AUTH })).body;
  assert.ok(!body.includes('tok-secret'));
  assert.ok(!body.includes('access_token'));
});

test('expired session whose Plaid result is complete still completes; expired and pending is 410', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  const mk = async (key: string) => {
    const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w(key), payload: { mode: 'create' } })).json();
    const linkToken = (deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(s.sessionId) as { link_token: string }).link_token;
    deps.db.prepare("UPDATE link_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(s.sessionId);
    return { id: s.sessionId as string, linkToken };
  };
  const a = await mk('e-1');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${a.id}/complete`, headers: w('e-2'), payload: {} })).statusCode, 410);
  const b = await mk('e-3');
  plaid.linkResults.set(b.linkToken, { status: 'complete', publicToken: 'pub-e', institutionName: 'Synthetic Bank' });
  const done = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${b.id}/complete`, headers: w('e-4'), payload: {} });
  assert.equal(done.statusCode, 200);
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 1);
});

test('a pending completion is not cached: retrying the same key completes once', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('k-1'), payload: { mode: 'create' } })).json();
  const url = `/v1/plaid/link-sessions/${s.sessionId}/complete`;
  assert.equal((await app.inject({ method: 'POST', url, headers: w('k-2'), payload: {} })).statusCode, 202);
  const linkToken = (deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(s.sessionId) as { link_token: string }).link_token;
  plaid.linkResults.set(linkToken, { status: 'complete', publicToken: 'pub-k', institutionName: 'Synthetic Bank' });
  const done = await app.inject({ method: 'POST', url, headers: w('k-2'), payload: {} });
  assert.equal(done.statusCode, 200);
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 1);
  assert.deepEqual(plaid.exchanged, ['pub-k']);
});

test('replaying a completed session still requires an Idempotency-Key', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('r-1'), payload: { mode: 'create' } })).json();
  const url = `/v1/plaid/link-sessions/${s.sessionId}/complete`;
  const linkToken = (deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(s.sessionId) as { link_token: string }).link_token;
  plaid.linkResults.set(linkToken, { status: 'complete', publicToken: 'pub-r', institutionName: 'Synthetic Bank' });
  assert.equal((await app.inject({ method: 'POST', url, headers: w('r-2'), payload: {} })).statusCode, 200);
  const bare = await app.inject({ method: 'POST', url, headers: AUTH, payload: {} });
  assert.equal(bare.statusCode, 400);
  assert.equal(bare.json().code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal((await app.inject({ method: 'POST', url, headers: w('r-3'), payload: {} })).statusCode, 200);
  assert.deepEqual(plaid.exchanged, ['pub-r']);
});

test('an update link for a consent-required item also asks for Investments', async () => {
  const { deps, plaid } = makeTestDeps();
  seedItem(deps, { id: 'i1', plaidItemId: 'p1', institutionName: 'Synthetic Brokerage', accessToken: 'tok' });
  seedItem(deps, { id: 'i2', plaidItemId: 'p2', institutionName: 'Synthetic Bank', accessToken: 'tok2' });
  deps.db.prepare("UPDATE items SET investments_status = 'consent_required' WHERE id = 'i1'").run();
  const app = buildApp(deps);
  const post = (key: string, payload: object) =>
    app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: { ...AUTH, 'idempotency-key': key }, payload });
  assert.equal((await post('u1', { mode: 'update', itemId: 'i1' })).statusCode, 201);
  assert.equal((await post('u2', { mode: 'update', itemId: 'i2' })).statusCode, 201);
  assert.equal((await post('c1', { mode: 'create' })).statusCode, 201);
  assert.deepEqual(plaid.linkOpts.map((o) => (o.mode === 'update' ? { mode: o.mode, addInvestments: o.addInvestments ?? false } : { mode: o.mode })), [
    { mode: 'update', addInvestments: true },
    { mode: 'update', addInvestments: false },
    { mode: 'create' },
  ]);
});

test('completing an update link clears consent_required even when holdings are not ready yet', async () => {
  const { deps, plaid } = makeTestDeps();
  seedItem(deps, { id: 'i1', plaidItemId: 'p1', institutionName: 'Synthetic Brokerage', accessToken: 'tok' });
  plaid.accounts = [{ accountId: 'pinv', name: 'Synthetic Brokerage', mask: '0002', type: 'investment', subtype: 'brokerage', currentBalance: 0, availableBalance: null }];
  deps.db.prepare("UPDATE items SET investments_status = 'consent_required' WHERE id = 'i1'").run();
  const app = buildApp(deps);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('ic-1'), payload: { mode: 'update', itemId: 'i1' } })).json();
  const linkToken = (deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(s.sessionId) as { link_token: string }).link_token;
  plaid.linkResults.set(linkToken, { status: 'complete', publicToken: null, institutionName: null });
  plaid.failNextHoldings('PRODUCT_NOT_READY');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('ic-2'), payload: {} })).statusCode, 200);
  assert.equal(plaid.holdingsCalls, 1);
  assert.equal((deps.db.prepare("SELECT investments_status AS s FROM items WHERE id = 'i1'").get() as { s: string | null }).s, null);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/investments', headers: AUTH })).json().reconnect, []);
});

test('removing a bank calls Plaid once, hides its accounts, keeps its transactions and drops it from banks and sync', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  seedItem(deps, { id: 'item-1', plaidItemId: 'p-1', institutionName: 'Synthetic Bank', accessToken: 'tok-1', status: 'login_required' });
  seedAccount(deps.db, { id: 'acct-1', itemId: 'item-1' });
  seedTxn(deps.db, { id: 'txn-1', accountId: 'acct-1', date: '2026-03-01', amountCents: -500 });
  const del = (key: string, id = 'item-1') => app.inject({ method: 'DELETE', url: `/v1/banks/${id}`, headers: w(key) });
  assert.deepEqual([(await del('r-1')).statusCode, (await del('r-1')).statusCode, (await del('r-2')).statusCode], [200, 200, 200]);
  assert.deepEqual(plaid.removed, ['tok-1']);
  assert.equal(deps.db.prepare('SELECT hidden FROM accounts WHERE id = ?').pluck().get('acct-1'), 1);
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/banks', headers: AUTH })).json(), []);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/home', headers: AUTH })).json().reconnect, []);
  assert.deepEqual((await app.inject({ method: 'POST', url: '/v1/sync', headers: w('s-1') })).json().items, []);
  const update = await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('u-1'), payload: { mode: 'update', itemId: 'item-1' } });
  assert.equal(update.statusCode, 404);
  assert.equal((await del('r-3', 'missing')).statusCode, 404);
});

test('a new link is refused once the lifetime Item limit is used, removed Items included; reconnecting still works', async () => {
  const { deps } = makeTestDeps();
  deps.config.plaidItemLimit = 2;
  const app = buildApp(deps);
  const items = async () => (await app.inject({ method: 'GET', url: '/v1/plaid/items', headers: AUTH })).json();
  assert.deepEqual(await items(), { used: 0, limit: 2 });
  seedItem(deps, { id: 'item-1', plaidItemId: 'p-1', institutionName: 'Synthetic Bank', accessToken: 'tok-1' });
  seedItem(deps, { id: 'item-2', plaidItemId: 'p-2', institutionName: 'Synthetic Union', accessToken: 'tok-2' });
  await app.inject({ method: 'DELETE', url: '/v1/banks/item-2', headers: w('r-1') });
  assert.deepEqual(await items(), { used: 2, limit: 2 });
  const create = await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('l-1'), payload: { mode: 'create' } });
  assert.deepEqual([create.statusCode, create.json().code], [409, 'ITEM_LIMIT_REACHED']);
  const update = await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('l-2'), payload: { mode: 'update', itemId: 'item-1' } });
  assert.equal(update.statusCode, 201);
});

test('two links started below the Item limit cannot both finish: the second is refused and its new Plaid Item removed', async () => {
  const { deps, plaid } = makeTestDeps();
  deps.config.plaidItemLimit = 1;
  const app = buildApp(deps);
  const start = async (key: string) => {
    const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w(key), payload: { mode: 'create' } })).json();
    const linkToken = deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').pluck().get(s.sessionId) as string;
    plaid.linkResults.set(linkToken, { status: 'complete', publicToken: `pub-${key}`, institutionName: 'Synthetic Bank' });
    return s.sessionId as string;
  };
  const [a, b] = [await start('a'), await start('b')];
  const complete = (id: string, key: string) => app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${id}/complete`, headers: w(key), payload: {} });
  const [first, second] = await Promise.all([complete(a, 'ka'), complete(b, 'kb')]);
  assert.equal(first.statusCode, 200);
  assert.deepEqual([second.statusCode, second.json().code], [409, 'ITEM_LIMIT_REACHED']);
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM items').pluck().get(), 1);
  assert.deepEqual(plaid.removed, ['access-pub-b']);
});

test('a delayed removal retry cannot hide a newly relinked bank', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  seedItem(deps, { id: 'i', plaidItemId: 'plaid-item-pub', institutionName: 'Zorblax Bank', accessToken: 'old' });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  plaid.itemRemove = async () => { entered.resolve(); await release.promise; };
  const remove = async (key: string) => app.inject({ method: 'DELETE', url: '/v1/banks/i', headers: w(key) });
  const slow = remove('old');
  await entered.promise;
  plaid.itemRemove = async () => { throw new PlaidError('INVALID_ACCESS_TOKEN'); };
  assert.equal((await remove('retry')).statusCode, 200);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('start'), payload: { mode: 'create' } })).json();
  plaid.getLinkResult = async () => ({ status: 'complete', publicToken: 'pub', institutionName: 'Zorblax Bank' });
  const linked = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('finish') });
  assert.equal(linked.statusCode, 200);
  release.resolve();
  assert.equal((await slow).statusCode, 200);
  assert.equal(deps.db.prepare("SELECT removed_at FROM items WHERE id = 'i'").pluck().get(), null);
  assert.deepEqual(deps.db.prepare("SELECT hidden FROM accounts WHERE item_id = 'i'").pluck().all(), [0]);
});

test('removing a bank ends its Plaid bills at once', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  seedItem(deps, { id: 'item-1', plaidItemId: 'p-1', institutionName: 'Synthetic Bank', accessToken: 'tok-1' });
  seedItem(deps, { id: 'item-2', plaidItemId: 'p-2', institutionName: 'Synthetic Union', accessToken: 'tok-2' });
  const insert = deps.db.prepare("INSERT INTO recurring_streams VALUES (?, ?, 'Synthetic Wren', 'MONTHLY', 1400, 1400, ?, NULL, 1, 'mature', 'x', '[]')");
  const today = deps.now().toISOString().slice(0, 10);
  insert.run('s1', 'item-1', today);
  insert.run('s2', 'item-2', today);
  const bills = async () => (await app.inject({ method: 'GET', url: '/v1/recurring', headers: AUTH })).json().items as { ended: boolean; stopped: boolean }[];
  assert.deepEqual((await bills()).map((b) => b.ended), [false, false]);
  await app.inject({ method: 'DELETE', url: '/v1/banks/item-1', headers: w('r-1') });
  assert.deepEqual(deps.db.prepare('SELECT stream_id FROM recurring_streams WHERE is_active = 0').pluck().all(), ['s1']);
  assert.deepEqual((await bills()).map((b) => [b.ended, b.stopped]).sort(), [[false, false], [true, true]]);
});

test('a sync that started before its bank was removed brings back no visible account and no bills', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  plaid.recurring = [{ streamId: 's1', name: 'Synthetic Wren', frequency: 'MONTHLY', averageAmount: 14, lastAmount: 14, lastDate: '2026-03-01',
    nextDate: null, isActive: true, status: 'MATURE', category: null, transactionIds: [] }];
  const hold = () => {
    const entered = Promise.withResolvers<void>();
    const open = Promise.withResolvers<void>();
    return { entered: entered.promise, open: open.resolve, wait: async () => { entered.resolve(); await open.promise; } };
  };
  const removeDuring = async (id: string, gate: ReturnType<typeof hold>) => {
    const run = syncItem(deps, id);
    await gate.entered;
    await app.inject({ method: 'DELETE', url: `/v1/banks/${id}`, headers: w(`r-${id}`) });
    gate.open();
    return run;
  };
  const accounts = plaid.accountsGet.bind(plaid);
  const recurring = plaid.recurringGet.bind(plaid);
  seedItem(deps, { id: 'item-1', plaidItemId: 'p-1', institutionName: 'Synthetic Bank', accessToken: 'tok-1' });
  const a = hold();
  plaid.accountsGet = async () => { await a.wait(); return accounts(); };
  await removeDuring('item-1', a);
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM accounts WHERE item_id IS NOT NULL').pluck().get(), 0);
  plaid.accountsGet = accounts;
  seedItem(deps, { id: 'item-2', plaidItemId: 'p-2', institutionName: 'Synthetic Union', accessToken: 'tok-2' });
  const r = hold();
  plaid.recurringGet = async () => { await r.wait(); return recurring(); };
  await removeDuring('item-2', r);
  assert.deepEqual(deps.db.prepare('SELECT hidden FROM accounts WHERE item_id IS NOT NULL').pluck().all(), [1]);
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM recurring_streams').pluck().get(), 0);
});

test('a bank Plaid no longer knows is removed here; an over-limit Item that Plaid fails to remove is still refused; relinking a removed Item revives it', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  seedItem(deps, { id: 'item-1', plaidItemId: 'p-1', institutionName: 'Synthetic Bank', accessToken: 'tok-1' });
  seedAccount(deps.db, { id: 'shown', itemId: 'item-1' });
  seedAccount(deps.db, { id: 'kept-hidden', itemId: 'item-1', hidden: true });
  plaid.itemRemove = async () => { throw new PlaidError('ITEM_NOT_FOUND'); };
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/banks/item-1', headers: w('r-1') })).statusCode, 200);
  assert.ok(deps.db.prepare("SELECT removed_at FROM items WHERE id = 'item-1'").pluck().get());
  plaid.itemRemove = async () => { throw new PlaidError('INTERNAL_SERVER_ERROR'); };
  seedItem(deps, { id: 'item-2', plaidItemId: 'p-2', institutionName: 'Synthetic Union', accessToken: 'tok-2' });
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/banks/item-2', headers: w('r-2') })).statusCode, 502);
  const start = async (key: string) => {
    const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w(key), payload: { mode: 'create' } })).json();
    const linkToken = deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').pluck().get(s.sessionId) as string;
    plaid.linkResults.set(linkToken, { status: 'complete', publicToken: `pub-${key}`, institutionName: 'Synthetic Bank' });
    return () => app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w(`c-${key}`), payload: {} });
  };
  deps.db.prepare("UPDATE items SET plaid_item_id = 'plaid-item-pub-a' WHERE id = 'item-1'").run();
  deps.config.plaidItemLimit = 3;
  const [a, b] = [await start('a'), await start('b')];
  assert.equal((await a()).statusCode, 200);
  assert.equal(deps.db.prepare("SELECT removed_at FROM items WHERE id = 'item-1'").pluck().get(), null);
  assert.deepEqual(deps.db.prepare("SELECT id, hidden FROM accounts WHERE id IN ('shown', 'kept-hidden') ORDER BY id").raw().all(), [['kept-hidden', 1], ['shown', 0]]);
  deps.config.plaidItemLimit = 2;
  const over = await b();
  assert.deepEqual([over.statusCode, over.json().code], [409, 'ITEM_LIMIT_REACHED']);
});

test('holdings fetched before a bank was removed are not stored', async () => {
  const { deps, plaid } = makeTestDeps();
  seedItem(deps, { id: 'item-1', plaidItemId: 'p-1', institutionName: 'Synthetic Bank', accessToken: 'tok-1' });
  seedAccount(deps.db, { id: 'inv', itemId: 'item-1', plaidAccountId: 'pa-inv', type: 'investment' });
  plaid.holdings = { holdings: [{ accountId: 'pa-inv', securityId: 'sec', quantity: 1, price: 10, value: 10, costBasis: 5 }],
    securities: [{ securityId: 'sec', name: 'Synthetic Fund', ticker: 'SYNF', type: 'etf', isCash: false, closePrice: 10 }] };
  const real = plaid.investmentsHoldingsGet.bind(plaid);
  plaid.investmentsHoldingsGet = async () => {
    deps.db.prepare("UPDATE items SET removed_at = 'x' WHERE id = 'item-1'").run();
    return real();
  };
  await syncHoldings(deps, 'item-1', 'tok-1');
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM holdings').pluck().get(), 0);
});

test('completing a session again after its bank was removed is a 404, not a 500', async () => {
  const { deps, plaid } = makeTestDeps();
  const app = buildApp(deps);
  const s = (await app.inject({ method: 'POST', url: '/v1/plaid/link-sessions', headers: w('g-1'), payload: { mode: 'create' } })).json();
  const linkToken = deps.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').pluck().get(s.sessionId) as string;
  plaid.linkResults.set(linkToken, { status: 'complete', publicToken: 'pub-g', institutionName: 'Zorblax Bank' });
  const done = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('g-2'), payload: {} });
  assert.equal(done.statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/banks/${done.json().itemId}`, headers: w('g-3') })).statusCode, 200);
  const again = await app.inject({ method: 'POST', url: `/v1/plaid/link-sessions/${s.sessionId}/complete`, headers: w('g-4'), payload: {} });
  assert.deepEqual([again.statusCode, again.json().code], [404, 'NOT_FOUND']);
});
