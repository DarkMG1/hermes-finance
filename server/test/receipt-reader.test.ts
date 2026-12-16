import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropicReader } from '../src/receipt-reader/anthropic.ts';
import { ReaderError, readReceipt } from '../src/receipt-reader.ts';
import { ApiError } from '../src/errors.ts';
import { loadConfig } from '../src/config.ts';
import { createClaude } from '../src/chat/anthropic.ts';
import { makeTestDeps } from './helpers.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const makeReader = (key: string, model: string, fetchFn: typeof fetch) => {
  const { deps } = makeTestDeps();
  deps.config.anthropicApiKey = key;
  return createAnthropicReader(createClaude(deps, fetchFn)!, model);
};
const toolReply = (input: unknown, status = 200) => async () =>
  new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'record_receipt', input }], usage: { input_tokens: 1, output_tokens: 2 } }), { status });

test('sends the photo with the tool, without forcing it, and returns the validated result', async () => {
  let sent: { url: string; init: RequestInit } | undefined;
  const reader = makeReader('synthetic-key', 'claude-sonnet-5-5', async (url, init) => {
    sent = { url: String(url), init: init! };
    return toolReply({ items: [{ name: ' Synthetic Bread ', amountCents: 350 }, { name: 'Free Bag', amountCents: 0 }], taxCents: 20, tipCents: 0, feesCents: 0, totalCents: 370,
      merchant: ' Synthetic Grocer ', purchaseDate: '2026-03-14' })();
  });
  const r = await reader.read(JPEG);
  assert.deepEqual(r, { items: [{ name: 'Synthetic Bread', amountCents: 350 }], taxCents: 20, tipCents: 0, feesCents: 0, totalCents: 370,
    merchant: 'Synthetic Grocer', purchaseDate: '2026-03-14', model: 'claude-sonnet-5-5' });
  assert.equal(sent!.url, 'https://api.anthropic.com/v1/messages');
  const headers = sent!.init.headers as Record<string, string>;
  assert.equal(headers['x-api-key'], 'synthetic-key');
  assert.equal(headers['anthropic-version'], '2023-06-01');
  const body = JSON.parse(String(sent!.init.body)) as { model: string; tool_choice: unknown; messages: { content: { type: string; source?: { data: string; media_type: string } }[] }[] };
  assert.equal(body.model, 'claude-sonnet-5-5');
  assert.equal(body.tool_choice, undefined);
  const image = body.messages[0]!.content.find((c) => c.type === 'image')!;
  assert.equal(image.source!.media_type, 'image/jpeg');
  assert.equal(image.source!.data, JPEG.toString('base64'));
  // a deposit follows its item to whoever gets it; bill-wide fees would spread it across everyone
  assert.match(String(sent!.init.body), /deposit or recycling fee printed under it\) is added to that item's amountCents/);
  assert.ok(sent!.init.signal);
  assert.equal((body as unknown as { max_tokens: number }).max_tokens, 8192);
});

test('merchant and purchase date are optional and a bad date becomes null', async () => {
  const read = (extra: object) => makeReader('k', 'm', toolReply({ items: [{ name: 'X', amountCents: 100 }], taxCents: 0, tipCents: 0, feesCents: 0, totalCents: 100, ...extra })).read(JPEG);
  const none = await read({});
  assert.deepEqual([none.merchant, none.purchaseDate], [null, null]);
  const bad = await read({ merchant: '  ', purchaseDate: 'March 14' });
  assert.deepEqual([bad.merchant, bad.purchaseDate], [null, null]);
});

test('a non-2xx answer, a missing tool call, invalid input or a network failure is a ReaderError', async () => {
  const bad = [
    toolReply({ items: [] , taxCents: 0, tipCents: 0, feesCents: 0, totalCents: null }),
    toolReply({ items: [{ name: 'X', amountCents: 1.5 }], taxCents: 0, tipCents: 0, feesCents: 0, totalCents: null }),
    toolReply({ items: [{ name: 'X', amountCents: 100 }], taxCents: -1, tipCents: 0, feesCents: 0, totalCents: null }),
    toolReply({}, 529),
    async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'no' }] }), { status: 200 }),
    async () => { throw new TypeError('fetch failed'); },
    async () => new Response('null', { status: 200 }),
    async () => new Response(JSON.stringify({ content: 'no' }), { status: 200 }),
    async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400 }),
  ];
  for (const f of bad) await assert.rejects(makeReader('k', 'm', f).read(JPEG), ReaderError);
});

test('a null content block is invalid reader output', async () => {
  const reader = makeReader('k', 'm', async () => Response.json({ content: [null] }));
  await assert.rejects(reader.read(JPEG), { name: 'ReaderError', code: 'INVALID_OUTPUT' });
});

test('a timeout is TIMEOUT; other fetch failures are UNREACHABLE; a null body is INVALID_OUTPUT', async () => {
  const code = async (f: () => Promise<Response>) => {
    try { await makeReader('k', 'm', f).read(JPEG); } catch (e) { return (e as ReaderError).code; }
  };
  assert.equal(await code(async () => { throw new DOMException('timed out', 'TimeoutError'); }), 'TIMEOUT');
  assert.equal(await code(async () => { throw new TypeError('fetch failed'); }), 'UNREACHABLE');
  assert.equal(await code(async () => new Response('null', { status: 200 })), 'INVALID_OUTPUT');
  assert.equal(await code(async () => new Response('{}', { status: 529 })), 'HTTP_529');
  assert.equal(await code(async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400 })), 'AI_CREDITS_EXHAUSTED');
});

test('a read at the monthly AI cap is a 402 AI_BUDGET_REACHED without calling Claude', async () => {
  const { deps } = makeTestDeps();
  deps.config.aiMonthlyCapUsd = 0;
  let calls = 0;
  deps.receiptReader = createAnthropicReader(createClaude(deps, async () => { calls += 1; return toolReply({})(); })!, 'm');
  await assert.rejects(readReceipt(deps, 'transaction:t1', JPEG), (e: ApiError) => e.status === 402 && e.code === 'AI_BUDGET_REACHED' && e.message === 'monthly AI budget reached');
  assert.equal(calls, 0);
});

test('the daily read limit counts reads recorded in ai_usage, so a restart does not reset it', async () => {
  const { deps } = makeTestDeps();
  let calls = 0;
  deps.receiptReader = { read: async () => { calls += 1; throw new Error('unreachable'); } };
  const at = new Date(deps.now().getTime() - 3_600_000).toISOString();
  const add = deps.db.prepare(`INSERT INTO ai_usage (at, month, key, feature, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_microdollars)
    VALUES (?, 'x', 'main', 'receipt', 'm', 0, 0, 0, 0, 0)`);
  for (let i = 0; i < 200; i += 1) add.run(at);
  await assert.rejects(readReceipt(deps, 'transaction:t1', JPEG), (e: ApiError) => e.status === 429 && e.code === 'READ_LIMIT');
  assert.equal(calls, 0);
});

test('two running plus twenty waiting fill the queue and queued keys cannot repeat', async () => {
  const { deps, reader } = makeTestDeps();
  const gate = Promise.withResolvers<void>();
  const read = reader.read.bind(reader);
  reader.read = async () => { await gate.promise; return read(); };
  const run = (id: number) => readReceipt(deps, `inbox:${id}`, JPEG, true);
  const pending = Array.from({ length: 22 }, (_, i) => run(i));
  await assert.rejects(run(21), { code: 'READ_IN_PROGRESS' });
  await assert.rejects(run(22), { code: 'READ_BUSY' });
  gate.resolve();
  await Promise.all(pending);
  await run(21);
  assert.equal(reader.calls, 23);
});

test('reads that fail or time out free their slots: queued reads run and the queue empties', async () => {
  const { deps } = makeTestDeps();
  const failures = ['TIMEOUT', 'UNREACHABLE', 'HTTP_500'];
  let calls = 0;
  deps.receiptReader = { read: async () => {
    calls += 1;
    await new Promise((r) => setImmediate(r));
    const code = failures.shift();
    if (code) throw new ReaderError(code);
    return { items: [{ name: 'Synthetic Pear', amountCents: 100 }], taxCents: 0, tipCents: 0, feesCents: 0, totalCents: 100, merchant: null, purchaseDate: null, model: 'm' };
  } };
  const results = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => readReceipt(deps, `transaction:t${i}`, JPEG, true)));
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected', 'rejected', 'fulfilled', 'fulfilled']);
  assert.equal(calls, 5);
  await readReceipt(deps, 'transaction:t6', JPEG, true);
  assert.equal(calls, 6, 'both slots were free again');
});

const base = { HERMES_API_TOKEN: 'x'.repeat(32), HERMES_TOKEN_KEY: Buffer.alloc(32).toString('base64'), HERMES_DB_PATH: '/tmp/x.db', PLAID_CLIENT_ID: 'a', PLAID_SECRET: 'b' };

test('config: the key turns reading on; the model defaults to Sonnet 5.5', () => {
  assert.equal(loadConfig(base).anthropicApiKey, null);
  assert.equal(loadConfig(base).anthropicModel, 'claude-sonnet-5-5');
  const c = loadConfig({ ...base, ANTHROPIC_API_KEY: ' synthetic ', ANTHROPIC_MODEL: 'claude-opus-5-5' });
  assert.equal(c.anthropicApiKey, 'synthetic');
  assert.equal(c.anthropicModel, 'claude-opus-5-5');
});
