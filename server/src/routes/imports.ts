import type { FastifyInstance } from 'fastify';
import { AppleCardImportBody, BrokerImportBody } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { parseBody } from '../validate.ts';
import { idempotentWrite } from '../idempotency.ts';
import { importAppleCard, parseAppleCardCsv } from '../applecard.ts';
import { localDay } from '../days.ts';
import { importBrokerHistory, parseBrokerCsv, valueReceived } from '../broker-import.ts';

export function importRoutes(app: FastifyInstance, deps: Deps): void {
  app.post('/v1/imports/apple-card', { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const body = parseBody(AppleCardImportBody, req.body);
    const rows = parseAppleCardCsv(body.csv, localDay(deps.now()));
    const r = idempotentWrite(deps, req, () => ({ status: 200, body: importAppleCard(deps.db, rows, deps.now().toISOString()) }));
    return reply.code(r.status).send(r.body);
  });
  // the JSON-escaped CSV runs over its 2 MB schema limit
  app.post('/v1/imports/broker-activity', { bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
    const body = parseBody(BrokerImportBody, req.body);
    const today = localDay(deps.now());
    const file = parseBrokerCsv(body.csv, today);
    const run = () => importBrokerHistory(deps.db, body.accountId, file, today, deps.now().toISOString(), body.dryRun ?? false);
    // a dry run leaves no trace, not even an idempotency key
    if (body.dryRun) return run();
    const r = idempotentWrite(deps, req, () => ({ status: 200, body: run() }));
    if (deps.prices) await valueReceived(deps.db, deps.prices, body.accountId, today);
    return reply.code(r.status).send(r.body);
  });
}
