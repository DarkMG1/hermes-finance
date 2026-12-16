import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { idempotentWrite } from '../src/idempotency.ts';
import { PlaidError } from '../src/plaid/port.ts';
import { makeTestDeps, AUTH } from './helpers.ts';

test('public health is minimal; only a valid token reveals sha and migration version', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  const res = await app.inject({ method: 'GET', url: '/v1/health' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  for (const authorization of ['Bearer nope', 'Basic synthetic', 'Bearer test-token']) {
    const wrong = await app.inject({ method: 'GET', url: '/v1/health', headers: { authorization } });
    assert.equal(wrong.statusCode, 200);
    assert.deepEqual(wrong.json(), { ok: true });
  }
  const detailed = await app.inject({ method: 'GET', url: '/v1/health', headers: AUTH });
  assert.equal(detailed.statusCode, 200);
  assert.deepEqual(detailed.json(), { ok: true, gitSha: 'test-sha', dbVersion: 42 });
});

test('other routes need the bearer token', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  const none = await app.inject({ method: 'GET', url: '/v1/accounts' });
  assert.equal(none.statusCode, 401);
  assert.equal(none.json().code, 'UNAUTHORIZED');
  const wrong = await app.inject({ method: 'GET', url: '/v1/accounts', headers: { authorization: 'Bearer nope' } });
  assert.equal(wrong.statusCode, 401);
});

test('unknown routes are JSON 404s', async () => {
  const { deps } = makeTestDeps();
  const res = await buildApp(deps).inject({ method: 'GET', url: '/v1/nope', headers: AUTH });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'NOT_FOUND');
});

// Exercise the idempotency helper through a throwaway route.
function appWithCounter() {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  let calls = 0;
  for (const url of ['/v1/test-write', '/v1/test-write-2']) {
    app.post(url, async (req, reply) => {
      const r = idempotentWrite(deps, req, () => { calls += 1; return { status: 201, body: { n: calls } }; });
      return reply.code(r.status).send(r.body);
    });
  }
  return { app, calls: () => calls };
}

test('a write without Idempotency-Key is rejected', async () => {
  const { app } = appWithCounter();
  const res = await app.inject({ method: 'POST', url: '/v1/test-write', headers: AUTH, payload: { a: 1 } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'IDEMPOTENCY_KEY_REQUIRED');
});

test('same key and body replays the saved response without re-running', async () => {
  const { app, calls } = appWithCounter();
  const h = { ...AUTH, 'idempotency-key': 'k-1' };
  const a = await app.inject({ method: 'POST', url: '/v1/test-write', headers: h, payload: { a: 1 } });
  const b = await app.inject({ method: 'POST', url: '/v1/test-write', headers: h, payload: { a: 1 } });
  assert.equal(a.statusCode, 201);
  assert.equal(b.statusCode, 201);
  assert.deepEqual(b.json(), { n: 1 });
  assert.equal(calls(), 1);
});

test('same key with a different body is 409', async () => {
  const { app } = appWithCounter();
  const h = { ...AUTH, 'idempotency-key': 'k-2' };
  await app.inject({ method: 'POST', url: '/v1/test-write', headers: h, payload: { a: 1 } });
  const res = await app.inject({ method: 'POST', url: '/v1/test-write', headers: h, payload: { a: 2 } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'IDEMPOTENCY_KEY_REUSED');
});

test('key reused on another route is 409', async () => {
  const { app } = appWithCounter();
  const h = { ...AUTH, 'idempotency-key': 'k-3' };
  await app.inject({ method: 'POST', url: '/v1/test-write', headers: h, payload: { a: 1 } });
  const res = await app.inject({ method: 'POST', url: '/v1/test-write-2', headers: h, payload: { a: 1 } });
  assert.equal(res.statusCode, 409);
});

test('a write that throws stores no key, so a retry runs again', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  let attempt = 0;
  app.post('/v1/flaky', async (req, reply) => {
    const r = idempotentWrite(deps, req, () => {
      attempt += 1;
      deps.db.prepare("INSERT INTO settings (key, value) VALUES ('probe', ?)").run(String(attempt));
      if (attempt === 1) throw new Error('boom');
      return { status: 200, body: { attempt } };
    });
    return reply.code(r.status).send(r.body);
  });
  const h = { ...AUTH, 'idempotency-key': 'k-4' };
  const first = await app.inject({ method: 'POST', url: '/v1/flaky', headers: h, payload: {} });
  assert.equal(first.statusCode, 500);
  assert.equal(first.json().code, 'INTERNAL');
  assert.equal((deps.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key='probe'").get() as { n: number }).n, 0); // rolled back
  const second = await app.inject({ method: 'POST', url: '/v1/flaky', headers: h, payload: {} });
  assert.equal(second.statusCode, 200);
});

test('a PlaidError from a route is a 502 with its code and a generic message', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  app.get('/v1/plaid-boom', async () => { throw new PlaidError('INSTITUTION_DOWN', 'secret detail'); });
  const res = await app.inject({ method: 'GET', url: '/v1/plaid-boom', headers: AUTH });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.json(), { code: 'INSTITUTION_DOWN', message: 'bank provider error' });
});

test('API responses are marked no-store', async () => {
  const { deps } = makeTestDeps();
  const app = buildApp(deps);
  for (const [url, headers] of [['/v1/accounts', AUTH], ['/v1/health', {}]] as const) {
    const res = await app.inject({ method: 'GET', url, headers });
    assert.equal(res.headers['cache-control'], 'no-store', url);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', url);
  }
});

test('ordinary errors carry both response headers and never echo parser details', async () => {
  const app = buildApp(makeTestDeps().deps);
  for (const [headers, status, body] of [
    [{}, 401, { code: 'UNAUTHORIZED', message: 'missing or invalid token' }],
    [AUTH, 400, { code: 'INVALID_REQUEST', message: 'invalid request' }],
  ] as const) {
    const res = await app.inject({ method: 'POST', url: '/v1/transactions', headers: { ...headers, 'content-type': 'application/json' }, payload: '{' });
    assert.equal(res.statusCode, status);
    assert.deepEqual(res.json(), body);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
});

test('a URL the router refuses is a logged 401 without the token, and keeps its own status with it; never echoing the path', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const app = buildApp(makeTestDeps().deps);
  for (const url of ['/v1/%', `/v1/transactions/${'x'.repeat(200)}`]) {
    const res = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer nope' } });
    assert.equal(res.statusCode, 401, url);
    assert.deepEqual(res.json(), { code: 'UNAUTHORIZED', message: 'missing or invalid token' });
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
  assert.equal((await app.inject({ method: 'GET', url: '/v1/%' })).statusCode, 401);
  assert.equal(logged.mock.callCount(), 3);
  const bad = await app.inject({ method: 'GET', url: '/v1/%', headers: AUTH });
  assert.deepEqual([bad.statusCode, bad.json()], [400, { code: 'INVALID_REQUEST', message: 'invalid request' }]);
});

test('a path parameter over the length limit keeps its 414, with the plain error and the API headers', async () => {
  const { deps } = makeTestDeps();
  const res = await buildApp(deps).inject({ method: 'GET', url: `/v1/transactions/${'x'.repeat(200)}`, headers: AUTH });
  assert.equal(res.statusCode, 414);
  assert.deepEqual(res.json(), { code: 'INVALID_REQUEST', message: 'invalid request' });
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('a wrong token on health is logged like any failed auth; no token is not', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const app = buildApp(makeTestDeps().deps);
  await app.inject({ method: 'GET', url: '/v1/health' });
  assert.equal(logged.mock.callCount(), 0);
  await app.inject({ method: 'GET', url: '/v1/health', headers: { authorization: 'Bearer nope' } });
  assert.deepEqual(logged.mock.calls.map((c) => c.arguments[0]), ['[hermes] auth failed']);
});
