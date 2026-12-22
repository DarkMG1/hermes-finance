import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { setImmediate as tick } from 'node:timers/promises';
import { ChatDetail } from '@hermes/shared';
import { buildApp } from '../src/app.ts';
import { addUserMessage, createChat, getChat, startAssistant } from '../src/chat/store.ts';
import { FakeClaude, end, start, text, tool, type Ev } from './fake-claude.ts';
import { runTool } from '../src/chat/tools.ts';
import { createClaude } from '../src/chat/anthropic.ts';
import { AUTH, makeTestDeps } from './helpers.ts';

const NOW = '2026-03-15T12:00:00.000Z';
const answerRound = (...parts: string[]) => [start(), ...text(0, ...parts), ...end('end_turn')];
const toolRound = () => [start(), ...tool(0, 'tu1', 'categories', {}), ...end('tool_use')];

function setup(rounds: Ev[][] = []) {
  const { deps } = makeTestDeps();
  const fake = new FakeClaude(rounds);
  deps.claude = fake;
  const app = buildApp(deps);
  let n = 0;
  const create = async () => (await app.inject({ method: 'POST', url: '/v1/chats', headers: { ...AUTH, 'idempotency-key': `c${(n += 1)}` } })).json().id as string;
  const send = (chatId: string, clientId: string, t = 'How much did I spend?') =>
    app.inject({ method: 'POST', url: `/v1/chats/${chatId}/messages`, headers: AUTH, payload: { clientId, text: t } });
  return { deps, db: deps.db, fake, app, create, send };
}

const events = (payload: string) => payload.split('\n\n').filter((b) => b.startsWith('event: ')).map((b) => {
  const [ev, data] = b.split('\n');
  const e = JSON.parse(data!.slice('data: '.length)) as { type: string; [k: string]: unknown };
  assert.equal(ev, `event: ${e.type}`);
  return e;
});
const until = async (cond: () => boolean) => {
  for (let i = 0; !cond(); i++) { if (i > 100_000) throw new Error('timed out'); await tick(); }
};

test('create, list newest first, get, delete (usage rows kept)', async () => {
  const s = setup();
  const res = await s.app.inject({ method: 'POST', url: '/v1/chats', headers: { ...AUTH, 'idempotency-key': 'k1' } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.json(), { id: res.json().id, title: '', createdAt: NOW, updatedAt: NOW });
  s.deps.now = () => new Date('2026-03-15T13:00:00Z');
  const second = await s.create();
  assert.deepEqual((await s.app.inject({ method: 'GET', url: '/v1/chats', headers: AUTH })).json().chats.map((c: { id: string }) => c.id), [second, res.json().id]);
  const got = await s.app.inject({ method: 'GET', url: `/v1/chats/${second}`, headers: AUTH });
  assert.deepEqual(got.json().messages, []);
  s.db.prepare("INSERT INTO ai_usage (at, month, key, feature, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_microdollars) VALUES ('x', '2026-03', 'main', 'chat', 'm', 1, 1, 0, 0, 50000)").run();
  assert.equal((await s.app.inject({ method: 'DELETE', url: `/v1/chats/${second}`, headers: AUTH })).statusCode, 204);
  assert.equal((await s.app.inject({ method: 'GET', url: `/v1/chats/${second}`, headers: AUTH })).json().code, 'NOT_FOUND');
  assert.equal((await s.app.inject({ method: 'DELETE', url: `/v1/chats/${second}`, headers: AUTH })).statusCode, 404);
  assert.equal(s.db.prepare('SELECT COUNT(*) FROM ai_usage').pluck().get(), 1);
});

test("rename: the owner's title, trimmed, at most 60 characters, shown even while the profile is locked", async () => {
  const s = setup();
  const id = await s.create();
  const rename = (chatId: string, payload: object) => s.app.inject({ method: 'PATCH', url: `/v1/chats/${chatId}`, headers: AUTH, payload });
  const listed = async () => (await s.app.inject({ method: 'GET', url: '/v1/chats', headers: AUTH })).json().chats[0].title;
  s.db.prepare("UPDATE chat_conversations SET title = 'Written from the profile', profile_title = 1 WHERE id = ?").run(id);
  assert.notEqual(await listed(), 'Written from the profile', 'a profile title is hidden while locked');
  assert.equal((await rename(id, { title: '  Taxes 2026  ' })).statusCode, 204);
  assert.equal(await listed(), 'Taxes 2026');
  for (const payload of [{ title: '   ' }, { title: 'x'.repeat(61) }, { title: 'Ok', extra: 1 }, {}]) {
    assert.equal((await rename(id, payload)).statusCode, 400, JSON.stringify(payload));
  }
  assert.equal((await rename('missing', { title: 'Ok' })).statusCode, 404);
});

test('chat routes need the token', async () => {
  const s = setup([answerRound('x')]);
  const id = await s.create();
  for (const [method, url] of [['GET', '/v1/chats'], ['POST', `/v1/chats/${id}/messages`], ['POST', `/v1/chats/${id}/stop`], ['GET', '/v1/ai/usage']] as const) {
    assert.equal((await s.app.inject({ method, url, payload: method === 'POST' ? { clientId: 'a', text: 'hi' } : undefined })).statusCode, 401);
  }
  assert.equal(s.fake.requests.length, 0);
});

test('send streams events in order', async () => {
  const s = setup([toolRound(), answerRound('You spent ', '$12.34.')]);
  const id = await s.create();
  const res = await s.send(id, 'a');
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /^text\/event-stream/);
  assert.equal(res.headers['x-accel-buffering'], 'no');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  const ev = events(res.payload);
  assert.deepEqual(ev.map((e) => e.type), ['tool', 'text', 'text', 'done']);
  assert.deepEqual(ev[0], { type: 'tool', name: 'categories', label: 'Categories', input: {} });
  const chat = getChat(s.db, id)!;
  assert.deepEqual([ev[3]!.messageId, ev[3]!.status], [chat.messages[1]!.id, 'done']);
  assert.deepEqual(chat.messages.map((m) => [m.role, m.status, m.text]), [['user', 'done', 'How much did I spend?'], ['assistant', 'done', 'You spent $12.34.']]);
  assert.equal(chat.title, 'How much did I spend?');
});

test('chat detail identifies repeated questions by clientId through the shared contract', async () => {
  const s = setup([answerRound('Synthetic Moss'), answerRound('Synthetic Fern')]);
  const id = await s.create();
  await s.send(id, 'a');
  await s.send(id, 'b');
  const res = await s.app.inject({ method: 'GET', url: `/v1/chats/${id}`, headers: AUTH });
  assert.deepEqual(ChatDetail.parse(res.json()).messages.map((m) => m.clientId), ['a', undefined, 'b', undefined]);
});

test('same clientId after done replays without calling Claude', async () => {
  const s = setup([toolRound(), answerRound('You spent ', '$12.34.')]);
  const id = await s.create();
  const first = events((await s.send(id, 'a')).payload);
  const again = events((await s.send(id, 'a')).payload);
  assert.equal(s.fake.requests.length, 2);
  assert.deepEqual(again, [first[0], { type: 'text', text: 'You spent $12.34.' }, { ...first[3]!, costCents: 0, status: 'done' }]);
  assert.equal(getChat(s.db, id)!.messages.length, 2);
});

test('retrying an earlier answer after a later failure preserves both pairs and all tool inputs', async () => {
  const s = setup([toolRound(), answerRound('Synthetic Quill'), []]);
  const id = await s.create();
  const live = (await s.send(id, 'a')).payload;
  const first = events(live);
  await s.send(id, 'b', 'Synthetic Wren');
  const before = getChat(s.db, id);
  const replay = (await s.send(id, 'a')).payload;
  assert.equal(replay.split('\n\n')[0], live.split('\n\n')[0]);
  assert.deepEqual(events(replay), [first[0], first[1], { ...first[2], costCents: 0 }]);
  assert.deepEqual(getChat(s.db, id), before);
  assert.equal(s.fake.requests.length, 3);
});

test('same clientId after failed reruns', async () => {
  const s = setup([[], answerRound('Fine.')]);
  s.fake.fail = { round: 0, code: 'HTTP_500' };
  const id = await s.create();
  assert.deepEqual(events((await s.send(id, 'a')).payload), [{ type: 'error', code: 'HTTP_500' }]);
  assert.equal(getChat(s.db, id)!.messages[1]!.status, 'failed');
  assert.deepEqual(events((await s.send(id, 'a')).payload).map((e) => e.type), ['text', 'done']);
  assert.deepEqual(getChat(s.db, id)!.messages.map((m) => [m.role, m.status]), [['user', 'done'], ['assistant', 'done']]);
});

test('replacing a failed first question keeps an owner rename, even during the failed stream', async () => {
  const s = setup([[start()], answerRound('Synthetic Moss')]);
  const id = await s.create();
  let release!: () => void;
  s.fake.hold = { event: 0, until: new Promise<void>((r) => { release = r; }) };
  const first = s.send(id, 'a', 'Synthetic Quill');
  await until(() => s.fake.requests.length === 1);
  const title = 'Synthetic Wren';
  const renamed = await s.app.inject({ method: 'PATCH', url: `/v1/chats/${id}`, headers: AUTH, payload: { title } });
  release();
  assert.equal(renamed.statusCode, 204);
  assert.deepEqual(events((await first).payload), [{ type: 'error', code: 'INCOMPLETE' }]);
  await s.send(id, 'b', 'Synthetic Fern');
  assert.equal(getChat(s.db, id)!.title, title);
  assert.equal(s.fake.messageRequests.length, 0);
});

test('registering routes twice on the same database leaves a live answer streaming and busy', async () => {
  const s = setup([answerRound('Synthetic Wren')]);
  const id = await s.create();
  let release!: () => void;
  s.fake.hold = { event: 0, until: new Promise<void>((r) => { release = r; }) };
  const first = s.send(id, 'a');
  await until(() => s.fake.requests.length === 1);
  const other = buildApp(s.deps);
  const busy = await other.inject({ method: 'DELETE', url: `/v1/chats/${id}`, headers: AUTH });
  const status = getChat(s.db, id)!.messages[1]!.status;
  release();
  await first;
  assert.deepEqual([busy.statusCode, status], [409, 'streaming']);
});

test('a failed answer dropped by a later send: resending its clientId asks again as a new question', async () => {
  const s = setup([[], answerRound('B.'), answerRound('A.')]);
  s.fake.fail = { round: 0, code: 'HTTP_500' };
  const id = await s.create();
  await s.send(id, 'a', 'Question A');
  await s.send(id, 'b', 'Question B');
  assert.deepEqual(events((await s.send(id, 'a', 'Question A')).payload).map((e) => e.type), ['text', 'done']);
  assert.deepEqual(getChat(s.db, id)!.messages.map((m) => [m.role, m.status, m.text]),
    [['user', 'done', 'Question B'], ['assistant', 'done', 'B.'], ['user', 'done', 'Question A'], ['assistant', 'done', 'A.']]);
});

test('an unexpected throw ends the stream with INTERNAL and a failed row', async () => {
  const s = setup();
  Object.defineProperty(s.deps.config, 'chatModel', { get() { throw new Error('boom'); } });
  const id = await s.create();
  assert.deepEqual(events((await s.send(id, 'a')).payload), [{ type: 'error', code: 'INTERNAL' }]);
  const m = getChat(s.db, id)!.messages[1]!;
  assert.deepEqual([m.status, m.errorCode], ['failed', 'INTERNAL']);
});

test('a throw after the answer was saved leaves the saved answer as it is', async () => {
  const s = setup([answerRound('Kept.')]);
  const id = await s.create();
  const stringify = JSON.stringify;
  mock.method(JSON, 'stringify', (v: unknown, ...rest: []) => {
    if ((v as { type?: string } | null)?.type === 'done') throw new Error('boom');
    return stringify(v, ...rest);
  });
  let payload: string;
  try { payload = (await s.send(id, 'a')).payload; } finally { mock.restoreAll(); }
  assert.deepEqual(events(payload).map((e) => e.type), ['text', 'error']);
  const m = getChat(s.db, id)!.messages[1]!;
  assert.deepEqual([m.status, m.text], ['done', 'Kept.']);
});

test('second send while one is streaming → 409 CHAT_BUSY', async () => {
  const s = setup([answerRound('Slow ', 'answer.')]);
  let release!: () => void;
  s.fake.hold = { event: 3, until: new Promise<void>((r) => { release = r; }) };
  const id = await s.create();
  const first = s.send(id, 'a');
  await until(() => s.fake.requests.length === 1);
  for (const busy of [await s.send(id, 'b'), await s.send(id, 'a'), await s.app.inject({ method: 'DELETE', url: `/v1/chats/${id}`, headers: AUTH })]) {
    assert.equal(busy.statusCode, 409);
    assert.equal(busy.json().code, 'CHAT_BUSY');
  }
  release();
  assert.deepEqual(events((await first).payload).map((e) => e.type), ['text', 'text', 'done']);
  assert.equal((await s.send(id, 'b')).statusCode, 200);
});

test('a third answer while two chats are answering → 409 CHAT_BUSY', async () => {
  const s = setup([answerRound('One.'), answerRound('Two.'), answerRound('Three.')]);
  let release!: () => void;
  s.fake.hold = { event: 1, until: new Promise<void>((r) => { release = r; }) };
  const [a, b, c] = [await s.create(), await s.create(), await s.create()];
  const running = [s.send(a, 'a'), s.send(b, 'b')];
  await until(() => s.fake.requests.length === 2);
  const third = await s.send(c, 'c');
  assert.deepEqual([third.statusCode, third.json().code, s.fake.requests.length], [409, 'CHAT_BUSY', 2]);
  release();
  await Promise.all(running);
  assert.equal((await s.send(c, 'c')).statusCode, 200);
});

test('clientId reused in another chat → 409 IDEMPOTENCY_KEY_REUSED', async () => {
  const s = setup([answerRound('One.')]);
  const a = await s.create();
  const b = await s.create();
  await s.send(a, 'same');
  const res = await s.send(b, 'same');
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'IDEMPOTENCY_KEY_REUSED');
});

test('bad requests are JSON errors before streaming', async () => {
  const s = setup();
  const id = await s.create();
  const long = await s.send(id, 'a', 'x'.repeat(4001));
  assert.deepEqual([long.statusCode, long.json().code], [400, 'INVALID_REQUEST']);
  const missing = await s.send('missing', 'a');
  assert.deepEqual([missing.statusCode, missing.json().code], [404, 'NOT_FOUND']);
  s.deps.claude = null;
  const off = await s.send(id, 'a');
  assert.deepEqual([off.statusCode, off.json().code], [503, 'AI_NOT_CONFIGURED']);
  assert.equal(getChat(s.db, id)!.messages.length, 0);
});

test('credits exhausted → error event AI_CREDITS_EXHAUSTED and failed row', async () => {
  const s = setup();
  s.fake.fail = { round: 0, code: 'AI_CREDITS_EXHAUSTED' };
  const id = await s.create();
  assert.deepEqual(events((await s.send(id, 'a')).payload), [{ type: 'error', code: 'AI_CREDITS_EXHAUSTED' }]);
  const m = getChat(s.db, id)!.messages[1]!;
  assert.deepEqual([m.status, m.errorCode], ['failed', 'AI_CREDITS_EXHAUSTED']);
});

test('at the monthly AI cap a question ends in AI_BUDGET_REACHED without calling Claude', async () => {
  const s = setup();
  s.deps.config.aiMonthlyCapUsd = 0;
  s.deps.claude = createClaude(s.deps, async () => { throw new Error('called Claude'); });
  const id = await s.create();
  assert.deepEqual(events((await s.send(id, 'a')).payload), [{ type: 'error', code: 'AI_BUDGET_REACHED' }]);
  assert.equal(getChat(s.db, id)!.messages[1]!.errorCode, 'AI_BUDGET_REACHED');
});

test('GET /v1/ai/usage sums this month only and reports backupActive, with or without a configured key', async () => {
  const s = setup();
  const usage = async () => (await s.app.inject({ method: 'GET', url: '/v1/ai/usage', headers: AUTH })).json();
  s.deps.claude = null;
  assert.deepEqual(await usage(), { month: '2026-03', costCents: 0, backupActive: false, capCents: 10_000 });
  const ins = s.db.prepare("INSERT INTO ai_usage (at, month, key, feature, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_microdollars) VALUES ('x', ?, 'main', 'chat', 'm', 1, 1, 0, 0, ?)");
  ins.run('2026-02', 5_000_000);
  ins.run('2026-03', 300_000);
  ins.run('2026-03', 120_000);
  s.db.prepare("INSERT INTO ai_key_state (month, backup_active) VALUES ('2026-03', 1)").run();
  assert.deepEqual(await usage(), { month: '2026-03', costCents: 42, backupActive: true, capCents: 10_000 });
});

test('startup marks streaming rows INTERRUPTED', () => {
  const { deps } = makeTestDeps();
  const chat = createChat(deps.db, NOW);
  addUserMessage(deps.db, chat.id, 'a', 'Hi', NOW);
  startAssistant(deps.db, chat.id, NOW);
  buildApp(deps);
  const m = getChat(deps.db, chat.id)!.messages[1]!;
  assert.deepEqual([m.status, m.errorCode], ['failed', 'INTERRUPTED']);
});

test('keepalive comment written while waiting', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const s = setup([answerRound('Late.')]);
    let release!: () => void;
    s.fake.hold = { event: 0, until: new Promise<void>((r) => { release = r; }) };
    const id = await s.create();
    const set = mock.method(globalThis, 'setInterval');
    const clear = mock.method(globalThis, 'clearInterval');
    const res = s.send(id, 'a');
    await until(() => s.fake.requests.length === 1);
    await tick();
    mock.timers.tick(15_000);
    release();
    const payload = (await res).payload;
    assert.equal(payload.match(/^: keepalive\n\n/gm)?.length, 1);
    // the keepalive interval is cleared once the stream ends
    assert.equal(clear.mock.calls.some((c) => c.arguments[0] === set.mock.calls[0]!.result), true);
  } finally {
    mock.restoreAll();
    mock.timers.reset();
  }
});

test('a client that goes away mid-answer does not stop it: the answer finishes and is saved done', async () => {
  const s = setup([answerRound('Partial ', 'and the rest.')]);
  let release!: () => void;
  s.fake.hold = { event: 3, until: new Promise<void>((r) => { release = r; }) };
  const id = await s.create();
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const { port } = s.app.server.address() as { port: number };
    await new Promise<void>((resolve, reject) => {
      const req = request({ port, method: 'POST', path: `/v1/chats/${id}/messages`, headers: { ...AUTH, 'content-type': 'application/json' } }, (res) => {
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', () => {});
      req.once('error', reject);
      req.end(JSON.stringify({ clientId: 'a', text: 'Hi' }));
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getChat(s.db, id)!.messages[1]!.status, 'streaming');
    release();
    await until(() => getChat(s.db, id)!.messages[1]!.status !== 'streaming');
    const m = getChat(s.db, id)!.messages[1]!;
    assert.deepEqual([m.status, m.text], ['done', 'Partial and the rest.']);
    const replayed = events((await s.send(id, 'a')).payload);
    assert.deepEqual(replayed.map((e) => e.type), ['text', 'done']);
  } finally {
    await s.app.close();
  }
});

test('POST /v1/chats/:id/stop stops the answer, saves it stopped and frees the chat; idle → 204; unknown → 404', async () => {
  const s = setup([answerRound('Partial ', 'never sent.'), answerRound('Next.')]);
  s.fake.hold = { event: 3, until: new Promise(() => {}) };
  const id = await s.create();
  const stop = () => s.app.inject({ method: 'POST', url: `/v1/chats/${id}/stop`, headers: AUTH });
  const first = s.send(id, 'a');
  await until(() => s.fake.requests.length === 1);
  await tick();
  assert.equal((await stop()).statusCode, 204);
  const m = getChat(s.db, id)!.messages[1]!;
  assert.deepEqual([m.status, m.text], ['stopped', 'Partial ']);
  assert.deepEqual(events((await first).payload).map((e) => e.type), ['text']);
  s.fake.hold = undefined;
  assert.deepEqual(events((await s.send(id, 'b')).payload).map((e) => e.type), ['text', 'done']);
  assert.equal((await stop()).statusCode, 204);
  const missing = await s.app.inject({ method: 'POST', url: '/v1/chats/missing/stop', headers: AUTH });
  assert.deepEqual([missing.statusCode, missing.json().code], [404, 'NOT_FOUND']);
});

test('a delayed Stop for a local or reopened answer leaves the next answer running', async () => {
  const s = setup([answerRound('Synthetic Quill'), answerRound('Synthetic Wren')]);
  const id = await s.create();
  const first = events((await s.send(id, 'a')).payload).at(-1)!;
  let release!: () => void;
  s.fake.hold = { event: 1, until: new Promise<void>((r) => { release = r; }) };
  const second = s.send(id, 'b');
  await until(() => s.fake.requests.length === 2);
  for (const target of ['clientId=a', `messageId=${first.messageId}`]) {
    const stop = await s.app.inject({ method: 'POST', url: `/v1/chats/${id}/stop?${target}`, headers: AUTH });
    assert.equal(stop.statusCode, 204);
    assert.equal(getChat(s.db, id)!.messages.at(-1)!.status, 'streaming');
  }
  release();
  assert.equal(events((await second).payload).at(-1)!.status, 'done');
});

test('Stop accepts the active client id and the saved answer id', async () => {
  const s = setup([answerRound('Synthetic Moss'), answerRound('Synthetic Fern')]);
  const id = await s.create();
  for (const i of [1, 2]) {
    const { promise, resolve } = Promise.withResolvers<void>();
    s.fake.hold = { event: 1, until: promise };
    const pending = s.send(id, String(i));
    try {
      await until(() => s.fake.requests.length === i);
      const answer = () => getChat(s.db, id)!.messages.at(-1)!;
      const key = i === 1 ? 'clientId' : 'messageId';
      const stop = async (value: string) => {
        // If Stop waits for the held stream without aborting it, cleanup must still release it.
        const timeout = Promise.withResolvers<never>();
        const timer = setTimeout(() => timeout.reject(new Error(`Stop timed out for ${key}`)), 2_000);
        try {
          const request = s.app.inject({ method: 'POST', url: `/v1/chats/${id}/stop?${key}=${value}`, headers: AUTH });
          return await Promise.race([request, timeout.promise]);
        } finally {
          clearTimeout(timer);
        }
      };
      assert.equal((await stop('other')).statusCode, 204);
      assert.equal(answer().status, 'streaming');
      assert.equal((await stop(i === 1 ? String(i) : answer().id)).statusCode, 204);
      assert.equal(answer().status, 'stopped');
    } finally {
      resolve();
      await pending;
    }
  }
});

test('no message text in logs', async () => {
  const s = setup([toolRound(), answerRound('SYNTHETIC ANSWER TEXT')]);
  const id = await s.create();
  const lines: string[] = [];
  const saved = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    await s.send(id, 'a', 'SYNTHETIC QUESTION TEXT');
  } finally {
    [console.log, console.error, console.warn] = saved as [typeof console.log, typeof console.error, typeof console.warn];
  }
  assert.equal(lines.some((l) => l.includes('SYNTHETIC QUESTION TEXT') || l.includes('SYNTHETIC ANSWER TEXT')), false);
});

const profileRound = () => [start(), ...tool(0, 'tu1', 'profile', {}), ...end('tool_use')];
const PROFILE_ANSWER = 'You file as single in XA.';

test("Ask's profile lock: a locked question's profile tools refuse, and its date block says so", async () => {
  const s = setup([profileRound(), answerRound('Unlock the profile to see that.')]);
  const id = await s.create();
  const ev = events((await s.send(id, 'a', 'What is my filing status?')).payload);
  assert.deepEqual(ev.map((e) => e.type), ['tool', 'text', 'done']);
  const question = (s.fake.requests[0]!.messages as { content: { text: string }[] }[])[0]!.content;
  assert.match(question[1]!.text, /financial profile is locked for this question/);
  const result = (s.fake.requests[1]!.messages as { content: { type: string; content: string; is_error: boolean }[] }[]).at(-1)!.content[0]!;
  assert.deepEqual([result.is_error, /financial profile is locked/.test(result.content)], [true, true]);
  assert.equal((await s.app.inject({ method: 'GET', url: `/v1/chats/${id}`, headers: AUTH })).json().messages[1].text, 'Unlock the profile to see that.',
    'a refused profile call holds no profile data');
});

test("Ask's profile lock: an unlocked answer is hidden from a locked read, and the chat can't go on locked", async () => {
  const s = setup([profileRound(), answerRound(PROFILE_ANSWER), answerRound('Still single.')]);
  s.fake.reply = { content: [{ type: 'text', text: 'Filing status' }], stop_reason: 'end_turn' };
  const id = await s.create();
  const unlocked = (clientId: string, text: string, profileUnlocked?: boolean) =>
    s.app.inject({ method: 'POST', url: `/v1/chats/${id}/messages`, headers: AUTH, payload: { clientId, text, ...(profileUnlocked === undefined ? {} : { profileUnlocked }) } });
  const ev = events((await unlocked('a', 'What is my filing status?', true)).payload);
  assert.deepEqual(ev.map((e) => e.type), ['tool', 'text', 'done']);
  assert.doesNotMatch(JSON.stringify(s.fake.requests[0]!.messages), /locked/, 'no lock note on an unlocked question');
  const result = (s.fake.requests[1]!.messages as { content: { is_error: boolean }[] }[]).at(-1)!.content[0]!;
  assert.equal(result.is_error, false);
  const read = async (q = '') => (await s.app.inject({ method: 'GET', url: `/v1/chats/${id}${q}`, headers: AUTH })).json().messages[1];
  assert.deepEqual(await read(), { ...(await read('?profileUnlocked=1')), text: '', tools: [], profileLocked: true });
  assert.equal((await read('?profileUnlocked=1')).text, PROFILE_ANSWER);
  assert.equal((await read('?profileUnlocked=0')).text, '');
  for (const flag of [undefined, false]) {
    const r = await unlocked('b', 'And last year?', flag);
    assert.deepEqual([r.statusCode, r.json().code], [403, 'PROFILE_LOCKED']);
  }
  assert.equal((await unlocked('a', 'What is my filing status?')).statusCode, 403, 'a resend of the answered question is refused too');
  assert.equal(s.fake.requests.length, 2);
  assert.deepEqual(events((await unlocked('b', 'And last year?', true)).payload).map((e) => e.type), ['text', 'done']);
  await until(() => s.fake.messageRequests.length > 0);
  const titled = JSON.stringify(s.fake.messageRequests[0]!.body.messages);
  assert.ok(!titled.includes(PROFILE_ANSWER), 'a title never comes from an answer that read the profile');
});

test("Ask's profile lock: a follow-up answer from history is hidden too, and a title written after the profile shows as Locked chat", async () => {
  const s = setup([profileRound(), answerRound(PROFILE_ANSWER), answerRound('That is XA again.')]);
  s.fake.reply = { content: [{ type: 'text', text: 'Filing in XA' }], stop_reason: 'end_turn' };
  const id = await s.create();
  const ask = (clientId: string, text: string) =>
    s.app.inject({ method: 'POST', url: `/v1/chats/${id}/messages`, headers: AUTH, payload: { clientId, text, profileUnlocked: true } });
  await ask('a', 'What is my filing status?');
  await until(() => s.fake.messageRequests.length > 0);
  await ask('b', 'Which state was that?');
  const read = async (q = '') => (await s.app.inject({ method: 'GET', url: `/v1/chats/${id}${q}`, headers: AUTH })).json();
  const locked = await read();
  assert.deepEqual(locked.messages.map((m: { role: string; text: string; profileLocked?: boolean }) => [m.role, m.text, m.profileLocked ?? false]),
    [['user', 'What is my filing status?', false], ['assistant', '', true], ['user', 'Which state was that?', false], ['assistant', '', true]]);
  assert.equal((await read('?profileUnlocked=1')).messages[3].text, 'That is XA again.');
  const list = async (q = '') => (await s.app.inject({ method: 'GET', url: `/v1/chats${q}`, headers: AUTH })).json().chats[0].title;
  assert.deepEqual([locked.title, await list(), await list('?profileUnlocked=1')], ['Locked chat', 'Locked chat', 'Filing in XA']);
});

test("Ask's profile lock: profile data another chat copies through read_chat or search_chats makes that chat locked too", async () => {
  const s = setup([profileRound(), answerRound(PROFILE_ANSWER)]);
  const a = await s.create();
  await s.app.inject({ method: 'POST', url: `/v1/chats/${a}/messages`, headers: AUTH, payload: { clientId: 'a', text: 'What is my filing status?', profileUnlocked: true } });
  const untouched = await s.create();
  for (const [name, input] of [['read_chat', { id: a }], ['search_chats', { query: 'single' }]] as const) {
    s.fake = new FakeClaude([[start(), ...tool(0, 'tu1', name, input), ...end('tool_use')], answerRound('Earlier: single in XA.')]);
    s.deps.claude = s.fake;
    const b = await s.create();
    await s.app.inject({ method: 'POST', url: `/v1/chats/${b}/messages`, headers: AUTH, payload: { clientId: `b-${name}`, text: 'What did we say?', profileUnlocked: true } });
    const res = (s.fake.requests[1]!.messages as { content: { content: string }[] }[]).at(-1)!.content[0]!.content;
    assert.match(res, /single/, `${name} returned the profile answer`);
    const got = (await s.app.inject({ method: 'GET', url: `/v1/chats/${b}`, headers: AUTH })).json().messages[1];
    assert.deepEqual([got.text, got.profileLocked], ['', true], name);
    const post = await s.app.inject({ method: 'POST', url: `/v1/chats/${b}/messages`, headers: AUTH, payload: { clientId: `c-${name}`, text: 'And?' } });
    assert.deepEqual([post.statusCode, post.json().code], [403, 'PROFILE_LOCKED'], name);
    assert.equal(runTool(s.deps, 'read_chat', { id: b }).isError, true, name);
    const hits = JSON.parse(runTool(s.deps, 'search_chats', {}).content).results.map((h: { chatId: string }) => h.chatId);
    assert.ok(!hits.includes(b) && !hits.includes(a), name);
  }
  assert.equal((await s.app.inject({ method: 'GET', url: `/v1/chats/${untouched}`, headers: AUTH })).statusCode, 200);
  assert.deepEqual(JSON.parse(runTool(s.deps, 'search_chats', {}).content).results, [], 'an empty chat has no first question to list');
});

test("Ask's profile lock: a failed answer's profile data leaves with it, but an earlier answer's stays", async () => {
  const s = setup([profileRound(), [], answerRound('Ask me again.'), profileRound(), answerRound(PROFILE_ANSWER), profileRound(), [], answerRound('Fine.')]);
  const id = await s.create();
  const ask = (clientId: string, text: string, profileUnlocked: boolean) =>
    s.app.inject({ method: 'POST', url: `/v1/chats/${id}/messages`, headers: AUTH, payload: { clientId, text, profileUnlocked } });
  s.fake.fail = { round: 1, code: 'HTTP_500' };
  assert.deepEqual(events((await ask('a', 'What is my filing status?', true)).payload).map((e) => e.type), ['tool', 'error']);
  const retry = await ask('a', 'What is my filing status?', false);
  assert.deepEqual([retry.statusCode, events(retry.payload).map((e) => e.type)], [200, ['text', 'done']], 'a locked retry is allowed');
  const read = async () => (await s.app.inject({ method: 'GET', url: `/v1/chats/${id}`, headers: AUTH })).json().messages;
  assert.deepEqual((await read()).map((m: { text: string; profileLocked?: boolean }) => [m.text, m.profileLocked ?? false]),
    [['What is my filing status?', false], ['Ask me again.', false]], 'and shown, since it used no profile tool');
  await ask('b', 'Unlocked now: my filing status?', true);
  s.fake.fail = { round: 6, code: 'HTTP_500' };
  await ask('c', 'And again?', true);
  const locked = await ask('d', 'Locked follow-up', false);
  assert.deepEqual([locked.statusCode, locked.json().code], [403, 'PROFILE_LOCKED'], 'the earlier profile answer keeps the chat locked');
  assert.equal((await read())[3].profileLocked, true);
  await ask('e', 'Unlocked again', true);
  assert.deepEqual((await read()).map((m: { profileLocked?: boolean }) => m.profileLocked ?? false), [false, false, false, true, false, true],
    'dropping a later failed answer keeps the earlier mark');
  assert.equal((await ask('f', 'Locked', false)).statusCode, 403);
});
