import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import type { Deps } from './deps.ts';
import { ApiError } from './errors.ts';
import { PlaidError } from './plaid/port.ts';
import { ledgerRoutes } from './routes/ledger.ts';
import { peopleRoutes } from './routes/people.ts';
import { syncRoutes } from './routes/sync.ts';
import { bankRoutes } from './routes/banks.ts';
import { importRoutes } from './routes/imports.ts';
import { investmentRoutes } from './routes/investments.ts';
import { reconcileRoutes } from './routes/reconcile.ts';
import { receiptRoutes } from './routes/receipts.ts';
import { inboxRoutes } from './routes/inbox.ts';
import { itemizeRoutes } from './routes/itemize.ts';
import { recurringRoutes } from './routes/recurring.ts';
import { chatRoutes } from './routes/chat.ts';
import { profileRoutes } from './routes/profile.ts';

const responseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const unauthorized = { code: 'UNAUTHORIZED', message: 'missing or invalid token' };
const invalid = { code: 'INVALID_REQUEST', message: 'invalid request' };
const internal = { code: 'INTERNAL', message: 'Internal error' };

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function buildApp(deps: Deps): FastifyInstance {
  // errors the router raises (a URL it can't parse, an overlong path parameter) skip the hooks: the token is checked here, and the path never echoed
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, frameworkErrors: (e, req, reply: FastifyReply) => {
    const authed = tokenMatches(req.headers.authorization, deps.config.apiToken);
    if (!authed) console.error('[hermes] auth failed');
    const status = authed ? e.statusCode ?? 500 : 401;
    return reply.code(status).headers(responseHeaders).send(status === 401 ? unauthorized : status < 500 ? invalid : internal);
  } });

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/v1/health') return;
    if (!tokenMatches(req.headers.authorization, deps.config.apiToken)) {
      console.error('[hermes] auth failed');
      return reply.code(401).send(unauthorized);
    }
  });

  app.addHook('onSend', async (_req, reply, payload) => { reply.headers(responseHeaders); return payload; });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ code: err.code, message: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    if (err instanceof PlaidError) {
      console.error(`[hermes] plaid error ${err.name} ${err.code}`);
      return reply.code(502).send({ code: err.code, message: 'bank provider error' });
    }
    const e = err as { name?: string; code?: string; statusCode?: number };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) return reply.code(e.statusCode).send(invalid);
    console.error(`[hermes] internal error ${e.name}${e.code ? ` ${e.code}` : ''}`);
    return reply.code(500).send(internal);
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ code: 'NOT_FOUND', message: 'not found' }));

  app.get('/v1/health', async (req) => {
    if (!tokenMatches(req.headers.authorization, deps.config.apiToken)) {
      if (req.headers.authorization) console.error('[hermes] auth failed');
      return { ok: true };
    }
    return { ok: true, gitSha: deps.config.gitSha, dbVersion: deps.db.prepare('SELECT MAX(version) FROM migrations').pluck().get() };
  });

  ledgerRoutes(app, deps);
  peopleRoutes(app, deps);
  syncRoutes(app, deps);
  bankRoutes(app, deps);
  importRoutes(app, deps);
  investmentRoutes(app, deps);
  reconcileRoutes(app, deps);
  receiptRoutes(app, deps);
  inboxRoutes(app, deps);
  itemizeRoutes(app, deps);
  recurringRoutes(app, deps);
  chatRoutes(app, deps);
  profileRoutes(app, deps);

  return app;
}
