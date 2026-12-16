import { test, mock } from 'node:test';
import v8 from 'node:v8';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { encryptToken } from '../src/crypto.ts';
import { startScheduler } from '../src/scheduler.ts';
import { syncAll, syncItem } from '../src/sync/run.ts';
import { getNetWorth } from '../src/networth.ts';
import { liveNetWorthCents } from '../src/ledger.ts';
import { txn } from './fake-plaid.ts';
import { makeTestDeps, AUTH, seedAccount, seedItem } from './helpers.ts';

function setup() {
  const { deps, plaid } = makeTestDeps();
  seedItem(deps, { id: 'i1', plaidItemId: 'pi1', institutionName: 'Synthetic Bank', accessToken: 'tok-1' });
  const item = () => deps.db.prepare("SELECT * FROM items WHERE id = 'i1'").get() as Record<string, unknown>;
  const count = () => (deps.db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE removed_at IS NULL').get() as { n: number }).n;
  return { deps, plaid, item, count };
}

test('multi-page sync applies everything and stores the final cursor', async () => {
  const { deps, plaid, item, count } = setup();
  plaid.queueSync([
    { added: [txn({ transactionId: 'p1' })], modified: [], removed: [], nextCursor: 'c1', hasMore: true },
    { added: [txn({ transactionId: 'p2' })], modified: [], removed: [], nextCursor: 'c2', hasMore: false },
  ]);
  const r = await syncItem(deps, 'i1');
  assert.equal(r.result, 'ok');
  assert.equal(r.added, 2);
  assert.equal(item().cursor, 'c2');
  assert.equal(count(), 2);
  assert.ok(item().last_synced_at);
});

test('a cycling pagination cursor cannot commit partial data or keep the item busy', async () => {
  const { deps, plaid, item, count } = setup();
  const page = { added: [txn({ transactionId: 'partial' })], modified: [], removed: [], hasMore: true };
  plaid.queueSync(['a', 'b', 'a', 'end'].map((nextCursor) => ({ ...page, nextCursor, hasMore: nextCursor !== 'end' })));
  assert.equal((await syncItem(deps, 'i1')).result, 'error');
  assert.deepEqual([plaid.syncCalls, item().cursor, count()], [[null, 'a', 'b'], null, 0]);
  plaid.runs = [];
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
});

test('a removed bank ignores a late login error and skips queued fetches', async () => {
  const { deps, plaid, item } = setup();
  plaid.failNextSync('ITEM_LOGIN_REQUIRED');
  const run = syncItem(deps, 'i1');
  deps.db.prepare("UPDATE items SET removed_at = 'gone' WHERE id = 'i1'").run();
  await run;
  await syncItem(deps, 'i1');
  assert.deepEqual([item().status, item().last_error_code, plaid.syncCalls], ['ok', null, [null]]);
});

test('a replacement token can sync while the previous fetch drains without reverting its cursor', async () => {
  const { deps, plaid, item, count } = setup();
  const old = Promise.withResolvers<void>();
  plaid.transactionsSync = async (token) => {
    if (token === 'tok-1') await old.promise;
    const cursor = token === 'tok-1' ? 'old' : 'new';
    return { added: [txn({ transactionId: cursor })], modified: [], removed: [], nextCursor: cursor, hasMore: false };
  };
  const run = syncItem(deps, 'i1');
  deps.db.prepare("UPDATE items SET access_token_enc = ? WHERE id = 'i1'").run(encryptToken('tok-2', deps.config.tokenKey));
  const fresh = await syncItem(deps, 'i1');
  old.resolve();
  await run;
  assert.deepEqual([fresh.result, item().cursor, count()], ['ok', 'new', 1]);
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM sync_runs WHERE finished_at IS NULL').pluck().get(), 0);
});

test('a sync straddling local midnight snapshots the day of the fetched balance', async () => {
  const { deps, item } = setup();
  const end = new Date(2028, 1, 29, 23, 59, 59, 999);
  let calls = 0;
  deps.now = () => ++calls <= 2 ? end : new Date(end.getTime() + 1);
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.equal(item().last_synced_at, end.toISOString());
  assert.equal(deps.db.prepare('SELECT date FROM balance_snapshots').pluck().get(), '2028-02-29');
});

test('mutation during pagination restarts from the stored cursor', async () => {
  const { deps, plaid, count } = setup();
  plaid.queueSync([{ added: [txn({ transactionId: 'p1' })], modified: [], removed: [], nextCursor: 'c1', hasMore: true }]);
  // first run: page 1 ok, page 2 fails with the mutation error
  const origSync = plaid.transactionsSync.bind(plaid);
  let call = 0;
  plaid.transactionsSync = async (tok, cursor) => {
    call += 1;
    if (call === 2) { plaid.runs = [[{ added: [txn({ transactionId: 'p1' }), txn({ transactionId: 'p2' })], modified: [], removed: [], nextCursor: 'c9', hasMore: false }]]; plaid.failNextSync('TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION'); }
    return origSync(tok, cursor);
  };
  const r = await syncItem(deps, 'i1');
  assert.equal(r.result, 'ok');
  assert.deepEqual(plaid.syncCalls, [null, 'c1', null]);
  assert.equal(count(), 2);
});

test('a crash before commit leaves no data and the old cursor', async () => {
  const { deps, plaid, item, count } = setup();
  plaid.queueSync([{ added: [txn({ transactionId: 'p1' })], modified: [], removed: [], nextCursor: 'c1', hasMore: false }]);
  deps.db.exec('DROP TABLE sync_pages'); // the page insert inside the transaction fails after the rows were written
  const r = await syncItem(deps, 'i1');
  assert.equal(r.result, 'error');
  assert.equal(count(), 0);
  assert.equal(item().cursor, null);
  assert.equal(item().status, 'error');
});

for (const perAccount of [false, true]) test(`a pre-cutover correction retires both source and pending rows atomically (account cutover: ${perAccount})`, async () => {
  const { deps, plaid, item, count } = setup();
  const queue = (added: ReturnType<typeof txn>[], modified: ReturnType<typeof txn>[], cursor: string) =>
    plaid.queueSync([{ added, modified, removed: [], nextCursor: cursor, hasMore: false }]);
  queue([txn({ transactionId: 'pending', pending: true, date: '2026-03-01' }),
    txn({ transactionId: 'posted', pendingTransactionId: 'pending', date: '2026-03-01' })], [], 'before');
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  if (perAccount) deps.db.prepare("UPDATE accounts SET cutover_date = '2026-03-01'").run();
  else deps.db.prepare("INSERT INTO settings (key, value) VALUES ('cutover_date', '2026-03-01')").run();
  // Include a predecessor that an older ingestion path left active.
  deps.db.prepare("UPDATE transactions SET removed_at = NULL WHERE source_id = 'pending'").run();
  deps.db.exec("CREATE TRIGGER fail_page BEFORE INSERT ON sync_pages BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  const corrected = txn({ transactionId: 'posted', pendingTransactionId: perAccount ? null : 'pending', date: '2026-02-28', amount: 9.5 });
  queue([], [corrected], 'after');
  assert.equal((await syncItem(deps, 'i1')).result, 'error');
  assert.equal(item().cursor, 'before');
  assert.equal(count(), 2);
  deps.db.exec('DROP TRIGGER fail_page');
  queue([], [corrected], 'after');
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.equal(item().cursor, 'after');
  assert.equal(count(), 0);
  assert.equal((deps.db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n, 2);
});

test('a missing account loses its balance and net-worth contribution, keeps history and returns when reported again', async () => {
  const { deps, plaid } = setup();
  const { db } = deps;
  seedItem(deps, { id: 'i2', plaidItemId: 'pi2', institutionName: 'Synthetic Other Bank', accessToken: 'tok-2' });
  seedAccount(db, { id: 'other', itemId: 'i2', plaidAccountId: 'pa-other', balanceCents: 800 });
  const reported = plaid.accounts;
  plaid.queueSync([{ added: [txn({ transactionId: 'kept' })], modified: [], removed: [], nextCursor: 'c1', hasMore: false }]);
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  deps.now = () => new Date('2026-03-16T12:00:00Z');
  const account = () => db.prepare("SELECT id, hidden, balance_current_cents, balance_available_cents FROM accounts WHERE plaid_account_id = 'pa1'").get() as
    { id: string; hidden: number; balance_current_cents: number | null; balance_available_cents: number | null };
  const originalId = account().id;
  const accountsGet = plaid.accountsGet.bind(plaid);
  plaid.accountsGet = async () => { throw new Error('synthetic failure'); };
  assert.equal((await syncItem(deps, 'i1')).result, 'error');
  assert.equal(account().balance_current_cents, 10000);
  plaid.accountsGet = accountsGet;
  plaid.accounts = [];
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.deepEqual(account(), { id: originalId, hidden: 0, balance_current_cents: null, balance_available_cents: null });
  assert.equal(liveNetWorthCents(db), 800);
  const history = getNetWorth(db, 'all', '2026-03-16');
  assert.deepEqual(history.points.slice(-2), [{ date: '2026-03-15', netWorthCents: 10800 }, { date: '2026-03-16', netWorthCents: 800 }]);
  assert.equal(history.currentCents, 800);
  assert.equal((db.prepare("SELECT removed_at FROM transactions WHERE source_id = 'kept'").get() as { removed_at: string | null }).removed_at, null);
  deps.now = () => new Date('2026-03-17T12:00:00Z');
  plaid.accounts = reported;
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.equal(account().id, originalId);
  assert.equal(account().balance_current_cents, 10000);
  assert.deepEqual(getNetWorth(db, 'all', '2026-03-17').points.slice(-3).map((p) => p.netWorthCents), [10800, 800, 10800]);
});

test('login required marks only that item, others still sync', async () => {
  const { deps, plaid, item } = setup();
  seedItem(deps, { id: 'i2', plaidItemId: 'pi2', institutionName: 'Zeta Synthetic Bank', accessToken: 'tok-2' });
  plaid.failNextSync('ITEM_LOGIN_REQUIRED');
  plaid.queueSync([{ added: [txn({ transactionId: 'p1' })], modified: [], removed: [], nextCursor: 'c1', hasMore: false }]);
  const results = await syncAll(deps);
  assert.deepEqual(results.map((r) => r.result).sort(), ['login_required', 'ok']);
  assert.equal(item().status, 'login_required');
  assert.equal(item().last_error_code, 'ITEM_LOGIN_REQUIRED');
});

test('a second concurrent sync of the same item reports already_running', async () => {
  const { deps } = setup();
  const [a, b] = await Promise.all([syncItem(deps, 'i1'), syncItem(deps, 'i1')]);
  assert.deepEqual([a.result, b.result].sort(), ['already_running', 'ok']);
});

test('the access token is decrypted for plaid and never stored in plain text', async () => {
  const { deps, plaid } = setup();
  const seen: string[] = [];
  const orig = plaid.transactionsSync.bind(plaid);
  plaid.transactionsSync = async (tok, cursor) => { seen.push(tok); return orig(tok, cursor); };
  await syncItem(deps, 'i1');
  assert.deepEqual(seen, ['tok-1']);
  const enc = (deps.db.prepare("SELECT access_token_enc FROM items WHERE id = 'i1'").get() as { access_token_enc: string }).access_token_enc;
  assert.ok(!enc.includes('tok-1'));
});

test('POST /v1/sync runs all items and GET /v1/sync/status lists banks', async () => {
  const { deps, plaid } = setup();
  plaid.queueSync([{ added: [txn({ transactionId: 'p1' })], modified: [], removed: [], nextCursor: 'c1', hasMore: false }]);
  const app = buildApp(deps);
  const res = await app.inject({ method: 'POST', url: '/v1/sync', headers: { ...AUTH, 'idempotency-key': 's-1' }, payload: {} });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().items[0].result, 'ok');
  const status = (await app.inject({ method: 'GET', url: '/v1/sync/status', headers: AUTH })).json();
  assert.equal(status[0].institutionName, 'Synthetic Bank');
  assert.equal(status[0].status, 'ok');
});

test('a failing sync_runs insert returns an error result and releases the item lock', async () => {
  const { deps } = setup();
  deps.db.exec('DROP TABLE sync_pages; DROP TABLE sync_runs');
  const a = await syncItem(deps, 'i1');
  const b = await syncItem(deps, 'i1');
  assert.equal(a.result, 'error');
  assert.equal(b.result, 'error');
});

test('stop() before the first tick prevents any scheduled sync', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { deps, plaid } = setup();
    const stop = startScheduler(deps);
    await stop();
    mock.timers.tick(10 * 60 * 1000);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(plaid.syncCalls, []);
  } finally {
    mock.timers.reset();
  }
});

test('stop() drains a slow scheduled sync even after later ticks finish', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { deps, plaid, item } = setup();
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const orig = plaid.transactionsSync.bind(plaid);
    plaid.transactionsSync = async (tok, cursor) => { await gate; return orig(tok, cursor); };
    const stop = startScheduler(deps);
    mock.timers.tick(5_000);
    mock.timers.tick(2 * deps.config.syncIntervalMs);
    await new Promise((r) => setImmediate(r));
    assert.equal(plaid.syncCalls.length, 0); // blocked inside the fake
    let stopped = false;
    const done = stop().then(() => { stopped = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(stopped, false);
    release();
    await done;
    assert.ok(item().last_synced_at);
  } finally {
    mock.timers.reset();
  }
});

test('finished scheduled ticks are not kept alive until stop()', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { deps } = makeTestDeps();
    const arrays = () => v8.queryObjects(Array, { format: 'count' }) as number;
    const stop = startScheduler(deps);
    mock.timers.tick(5_000);
    await new Promise((r) => setImmediate(r));
    const before = arrays();
    mock.timers.tick(2000 * deps.config.syncIntervalMs);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.ok(arrays() - before < 1000);
    await stop();
  } finally {
    mock.timers.reset();
  }
});

test('prices are fetched by the scheduled tick, not by syncAll', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { deps } = setup();
    const prices = deps.prices as unknown as { calls: unknown[] };
    deps.db.prepare("INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES ('sa', 'Synthetic A Fund', 'SYNA', 'etf', 0, 'seed')").run();
    deps.db.prepare("INSERT INTO accounts (id, name, type) VALUES ('inv', 'Synthetic Brokerage', 'investment')").run();
    deps.db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price_cents, value_cents, updated_at) VALUES ('inv', 'sa', 1, 100, 100, 'seed')").run();
    await syncAll(deps);
    assert.deepEqual(prices.calls, []);
    const stop = startScheduler(deps);
    mock.timers.tick(5_000);
    await stop();
    assert.equal(prices.calls.length, 1);
  } finally {
    mock.timers.reset();
  }
});

test('a successful sync prunes idempotency keys and link sessions older than 30 days', async () => {
  const { deps } = setup();
  const old = '2026-02-01T00:00:00.000Z';
  const recent = '2026-03-01T00:00:00.000Z';
  const key = deps.db.prepare("INSERT INTO idempotency_keys (key, request_hash, status_code, response_json, created_at) VALUES (?, 'h', 200, '{}', ?)");
  key.run('k-old', old);
  key.run('k-new', recent);
  const sess = deps.db.prepare("INSERT INTO link_sessions (id, link_token, mode, expires_at) VALUES (?, 'link-synthetic', 'create', ?)");
  sess.run('ls-old', old);
  sess.run('ls-new', recent);
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.deepEqual(deps.db.prepare('SELECT key FROM idempotency_keys').all(), [{ key: 'k-new' }]);
  assert.deepEqual(deps.db.prepare('SELECT id FROM link_sessions').all(), [{ id: 'ls-new' }]);
});

test('an already_running reply is not saved under the idempotency key', async () => {
  const { deps, plaid } = setup();
  const app = buildApp(deps);
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const orig = plaid.transactionsSync.bind(plaid);
  plaid.transactionsSync = async (tok, cursor) => { await gate; return orig(tok, cursor); };
  const first = syncItem(deps, 'i1');
  const post = () => app.inject({ method: 'POST', url: '/v1/sync', headers: { ...AUTH, 'idempotency-key': 'sync-k' }, payload: {} });
  const busy = await post();
  assert.deepEqual(busy.json().items.map((i: { result: string }) => i.result), ['already_running']);
  release();
  await first;
  const again = await post();
  assert.deepEqual(again.json().items.map((i: { result: string }) => i.result), ['ok']);
});

test('a failed recurring refresh never fails the sync; a good one stores the streams', async () => {
  const { deps, plaid } = setup();
  const n = () => (deps.db.prepare('SELECT COUNT(*) AS n FROM recurring_streams').get() as { n: number }).n;
  plaid.recurring = [{ streamId: 's1', name: 'Synthetic Stream', frequency: 'MONTHLY', averageAmount: 5, lastAmount: 5, lastDate: '2026-03-01', nextDate: null, isActive: true, status: 'MATURE', category: null, transactionIds: [] }];
  plaid.failNextRecurring('X');
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.equal(n(), 0);
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.equal(n(), 1);
});

test('a newly reported null balance never becomes a zero snapshot anchor', async () => {
  const { deps, plaid } = setup();
  plaid.accounts[0]!.currentBalance = null;
  plaid.accounts[0]!.availableBalance = null;
  plaid.queueSync([{ added: [txn({ transactionId: 'unknown-balance', amount: 20 })], modified: [], removed: [], nextCursor: 'c1', hasMore: false }]);
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.deepEqual(deps.db.prepare('SELECT * FROM balance_snapshots').all(), []);
  assert.deepEqual(getNetWorth(deps.db, 'all', '2026-03-15').points, []);
});

test('a reported null balance writes a zero snapshot when the account already has history', async () => {
  const { deps, plaid } = setup();
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  deps.now = () => new Date('2026-03-16T12:00:00Z');
  plaid.accounts[0]!.currentBalance = null;
  plaid.accounts[0]!.availableBalance = null;
  assert.equal((await syncItem(deps, 'i1')).result, 'ok');
  assert.deepEqual(deps.db.prepare('SELECT date, balance_cents FROM balance_snapshots ORDER BY date').all(), [
    { date: '2026-03-15', balance_cents: 10000 },
    { date: '2026-03-16', balance_cents: 0 },
  ]);
});
