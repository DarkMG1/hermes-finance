import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyUsage, claudeUsage, codexUsage, price, table } from '../review-tokens.ts';

const ev = (o: object) => JSON.stringify(o);

test('claude reads usage and total_cost_usd', () => {
  const u = claudeUsage('opus', ev({ total_cost_usd: 1.5, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 } }));
  assert.deepEqual(u, { seat: 'opus', input: 10, output: 20, cacheRead: 30, cacheWrite: 40, usd: 1.5 });
});

test('agy counts thinking as output', () => {
  const u = agyUsage('hydrogen', ev({ usage: { input_tokens: 100, output_tokens: 5, thinking_tokens: 7, cache_read_tokens: 3 } }));
  assert.deepEqual(u, { seat: 'hydrogen', input: 100, output: 12, cacheRead: 3, cacheWrite: 0, usd: null });
});

test('codex takes the last per thread', () => {
  const t = (i: number, c: number, o: number) => ev({ type: 'turn.completed', usage: { input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 10, output_tokens: o, reasoning_output_tokens: 99 } });
  const jsonl = [
    ev({ type: 'thread.started', thread_id: 'a' }),
    t(100, 40, 10), t(200, 80, 20), t(300, 120, 30),
    ev({ type: 'thread.started', thread_id: 'b' }),
    t(50, 10, 5), t(60, 20, 6), t(70, 30, 7),
  ].join('\n');
  assert.deepEqual(codexUsage('astra', jsonl), { seat: 'astra', input: 170 + 30, output: 37, cacheRead: 150, cacheWrite: 20, usd: null });
});

test('price fills usd', () => {
  const u = price({ seat: 'astra', input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 0, usd: null }, { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 3 });
  assert.equal(u.usd, 2 + 5 + 1);
  const kept = price({ seat: 'x', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 9 }, { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 3 });
  assert.equal(kept.usd, 9);
  assert.equal(price({ seat: 'x', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: null }).usd, null);
});

test('table totals', () => {
  const out = table([
    { seat: 'opus', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, usd: 1.25 },
    { seat: 'astra', input: 10, output: 20, cacheRead: 30, cacheWrite: 0, usd: null },
  ]);
  const lines = out.split('\n') as [string, string, string, string, string];
  assert.equal(lines.length, 5);
  assert.match(lines[0], /seat/);
  assert.match(lines[3], /astra.*\?/);
  assert.match(lines[4], /total \| 11 \| 22 \| 33 \| 4 \| 1\.25/);
});

test('table has no +? suffix when every seat is priced', () => {
  const out = table([{ seat: 'a', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 1 }, { seat: 'b', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 2 }]);
  assert.match(out.split('\n').at(-1) ?? '', /\| 3\.00 \|$/);
});

test('codex input floors at 0', () => {
  const jsonl = ev({ type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 9, cache_write_input_tokens: 3, output_tokens: 1 } });
  assert.equal(codexUsage('astra', jsonl).input, 0);
});

const cli = (setup: (d: string) => void, prices?: string) => {
  const d = mkdtempSync(join(tmpdir(), 'rt-'));
  setup(d);
  const args = [fileURLToPath(new URL('../review-tokens.ts', import.meta.url)), d];
  if (prices !== undefined) { writeFileSync(join(d, 'prices.json'), prices); args.push(join(d, 'prices.json')); }
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { ...r, d };
};
const opus = (d: string) => writeFileSync(join(d, 'opus.json'), ev({ total_cost_usd: 2, usage: { input_tokens: 7 } }));
const astra = (d: string) => writeFileSync(join(d, 'astra.jsonl'), ev({ type: 'turn.completed', usage: { input_tokens: 1000000, output_tokens: 0 } }));

test('cli prints the table with prices and exits 0', () => {
  const r = cli((d) => { opus(d); astra(d); }, JSON.stringify({ _note: 'x', astra: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 } }));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /\| opus \| 7 \| 0 \| 0 \| 0 \| 2\.00 \|/);
  assert.match(r.stdout, /\| total \| 1000007 .* \| 5\.00 \|/);
});

test('cli rejects bad prices json and incomplete seat prices', () => {
  for (const p of ['{bad', JSON.stringify({ astra: { input: 1, output: 1, cacheRead: 1 } }), JSON.stringify({ astra: { input: 1, output: 1, cacheRead: 1, cacheWrite: '1' } })]) {
    const r = cli(opus, p);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^pipeline: .*prices\.json: unreadable/);
  }
});

test('cli fails when a seat has both .json and .jsonl', () => {
  const r = cli((d) => { astra(d); writeFileSync(join(d, 'astra.json'), '{}'); });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^pipeline: .*: astra has both \.json and \.jsonl/);
});

test('claude sums every model in modelUsage, helper models included', () => {
  const m = (i: number) => ({ inputTokens: i, outputTokens: 2 * i, cacheReadInputTokens: 3 * i, cacheCreationInputTokens: 4 * i });
  const u = claudeUsage('opus', ev({ total_cost_usd: 1, usage: { input_tokens: 1 }, modelUsage: { main: m(10), helper: m(1) } }));
  assert.deepEqual(u, { seat: 'opus', input: 11, output: 22, cacheRead: 33, cacheWrite: 44, usd: 1 });
});

test('a codex log with no turn.completed is unreadable, not $0', () => {
  assert.throws(() => codexUsage('astra', ev({ type: 'thread.started', thread_id: 'a' })), /no turn\.completed/);
  const r = cli((d) => writeFileSync(join(d, 'astra.jsonl'), ev({ type: 'thread.started' })));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /astra\.jsonl: unreadable/);
});
