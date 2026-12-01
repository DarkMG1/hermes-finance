import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PriceError, syncPrices, tiingoTicker } from '../src/prices.ts';
import { createTiingoClient } from '../src/prices/tiingo.ts';
import { makeTestDeps, seedAccount } from './helpers.ts';
import type { Deps } from '../src/deps.ts';

function seed(deps: Deps): void {
  const { db } = deps;
  seedAccount(db, { id: 'inv', type: 'investment', balanceCents: 0 });
  const sec = db.prepare("INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES (?, ?, ?, ?, ?, 'seed')");
  sec.run('sa', 'Synthetic A Fund', 'SYNA', 'etf', 0);
  sec.run('sb', 'Synthetic B Class', 'syn.b', 'equity', 0);
  sec.run('cash', 'Synthetic Dollar', null, 'cash', 1);
  sec.run('sold', 'Synthetic Sold Corp', 'SYNS', 'equity', 0);
  sec.run('idle', 'Synthetic Idle Corp', 'SYNI', 'equity', 0);
  const h = db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price_cents, value_cents, updated_at) VALUES ('inv', ?, 1, 100, 100, 'seed')");
  h.run('sa'); h.run('sb'); h.run('cash');
  db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, quantity, amount_cents, updated_at) VALUES ('t1', 'inv', 'sold', '2025-06-01', 'sell', -1, -100, 's')").run();
}

test('tiingo tickers use dashes for share classes', () => {
  assert.equal(tiingoTicker('brk.b'), 'BRK-B');
  assert.equal(tiingoTicker('SYNA'), 'SYNA');
});

test('prices are fetched for held and traded tickers, from 730 days back, then incrementally', async () => {
  const { deps, prices } = makeTestDeps();
  seed(deps);
  prices.series.set('SYNA', [{ date: '2026-03-13', close: 101.5, splitFactor: 1 }, { date: '2026-03-14', close: 102, splitFactor: 2 }]);
  await syncPrices(deps);
  assert.deepEqual(prices.calls.map((c) => c[0]).sort(), ['SYN.B', 'SYNA', 'SYNS']);
  assert.ok(prices.calls.every((c) => c[1] === '2024-03-15' && c[2] === '2026-03-15'));
  assert.deepEqual(deps.db.prepare("SELECT ticker, date, close_cents, split_factor FROM security_prices ORDER BY date").all(), [
    { ticker: 'SYNA', date: '2026-03-13', close_cents: 10150, split_factor: 1 },
    { ticker: 'SYNA', date: '2026-03-14', close_cents: 10200, split_factor: 2 },
  ]);
  prices.calls = [];
  await syncPrices(deps);
  // starts again at the latest stored day (03-14), so a provisional close is replaced
  assert.deepEqual(prices.calls.find((c) => c[0] === 'SYNA'), ['SYNA', '2026-03-14', '2026-03-15']);
});

test('errors never throw; not found skips, others stop the run', async () => {
  const { deps, prices } = makeTestDeps();
  seed(deps);
  prices.failWith.set('SYN.B', 'NOT_FOUND');
  prices.failWith.set('SYNA', 'HTTP_500');
  await syncPrices(deps);
  const asked = prices.calls.map((c) => c[0]);
  // tickers run in sorted order: SYN.B (skipped), SYNA (stops the run), SYNS never asked
  assert.deepEqual(asked, ['SYN.B', 'SYNA']);
});

test('price failures retain error codes without exposing tickers or provider messages', async (t) => {
  const { deps, prices } = makeTestDeps();
  seed(deps);
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args));
  prices.failWith.set('SYN.B', 'NOT_FOUND');
  await syncPrices(deps);
  assert.deepEqual(logs, [['[hermes] prices failed code=NOT_FOUND']]);
  deps.prices = { dailyPrices: async () => { throw new Error('SYNA private provider message'); } };
  await syncPrices(deps);
  assert.deepEqual(logs.at(-1), ['[hermes] prices failed code=PRICES_FAILED']);
});

test('no price port: nothing happens', async () => {
  const { deps, prices } = makeTestDeps();
  seed(deps);
  await syncPrices({ ...deps, prices: null });
  assert.deepEqual(prices.calls, []);
});

test('only stock-like securities are priced from Tiingo', async () => {
  const { deps, prices } = makeTestDeps();
  seed(deps);
  deps.db.prepare("INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES ('sx', 'Synthetic Coin', 'SYNX', 'cryptocurrency', 0, 'seed')").run();
  deps.db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price_cents, value_cents, updated_at) VALUES ('inv', 'sx', 1, 100, 100, 'seed')").run();
  await syncPrices(deps);
  assert.deepEqual(prices.calls.map((c) => c[0]).sort(), ['SYN.B', 'SYNA', 'SYNS']);
});

test('Tiingo rows with a bad date, a date outside the range, or a close that is not a positive number are dropped', async (t) => {
  const rows = [
    { date: '2026-03-02T00:00:00.000Z', close: 12.5, splitFactor: 1 }, { date: '2026-03-03T00:00:00.000Z', close: 10 },
    { date: 'soon', close: 1 }, { date: '2026-02-01T00:00:00.000Z', close: 1 }, { date: '2026-03-04T00:00:00.000Z', close: -1 },
    { date: '2026-03-05T00:00:00.000Z', close: '9' }, { date: '2026-03-06T00:00:00.000Z', close: 1, splitFactor: 0 }, null,
  ];
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(rows), { status: 200 }));
  assert.deepEqual(await createTiingoClient('k').dailyPrices('SYNA', '2026-03-01', '2026-03-15'),
    [{ date: '2026-03-02', close: 12.5, splitFactor: 1 }, { date: '2026-03-03', close: 10, splitFactor: 1 }]);
});

test('a Tiingo reply that is not a list counts as not found', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ detail: 'Error: Ticker not found' }), { status: 200 }));
  await assert.rejects(createTiingoClient('k').dailyPrices('SYNA', '2026-03-01', '2026-03-15'),
    (e: unknown) => e instanceof PriceError && e.code === 'NOT_FOUND');
});
