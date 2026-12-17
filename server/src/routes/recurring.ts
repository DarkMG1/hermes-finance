import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { CreateRecurringBody, PatchRecurringBody } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { ApiError } from '../errors.ts';
import { idempotentWrite } from '../idempotency.ts';
import { getTransaction } from '../ledger.ts';
import { localDay } from '../networth.ts';
import { getRecurring, normalizeName } from '../recurring.ts';
import { parseBody } from '../validate.ts';

export function recurringRoutes(app: FastifyInstance, deps: Deps): void {
  const { db } = deps;
  const today = () => localDay(deps.now());
  const isStream = (id: string) => db.prepare('SELECT 1 FROM recurring_streams WHERE stream_id = ?').get(id);
  // inside the write, so a tombstoned stream (or a manual item with no live charge) rolls back as 404
  const find = (id: string) => {
    const item = getRecurring(db, today(), true).items.find((i) => i.id === id);
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'recurring item not found');
    return item;
  };

  app.get<{ Querystring: { hidden?: string } }>('/v1/recurring', async (req) => getRecurring(db, today(), req.query.hidden === '1'));

  app.patch<{ Params: { id: string } }>('/v1/recurring/:id', async (req, reply) => {
    const body = parseBody(PatchRecurringBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const id = req.params.id;
      const stream = isStream(id);
      if (stream) db.prepare('INSERT OR IGNORE INTO recurring_overrides (stream_id) VALUES (?)').run(id);
      const set = (column: 'hidden' | 'name' | 'frequency' | 'ended_on', value: string | number | null) => db.prepare(stream
        ? `UPDATE recurring_overrides SET ${column} = ? WHERE stream_id = ?`
        : `UPDATE recurring_manual SET ${column} = ? WHERE id = ?`).run(value, id);
      if (body.hidden !== undefined) set('hidden', Number(body.hidden));
      if (body.name !== undefined && (stream || body.name !== null)) set('name', body.name);
      if (body.frequency !== undefined) set('frequency', body.frequency);
      // cancelled as of today (or a later last charge): only a charge dated after the cancel brings the bill back, never a pending one posting
      if (body.ended !== undefined) set('ended_on', body.ended ? [find(id).lastDate, today()].sort()[1]! : null);
      return { status: 200, body: find(id) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.post('/v1/recurring', async (req, reply) => {
    const body = parseBody(CreateRecurringBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const t = getTransaction(db, body.transactionId, today());
      if (!t) throw new ApiError(404, 'NOT_FOUND', 'transaction not found');
      if (t.amountCents >= 0) throw new ApiError(409, 'NOT_MONEY_OUT', 'only money out can recur');
      if (t.personId !== null || (t.splitLines.length && !t.splitLines.some((l) => l.personId === null && l.amountCents < 0))) {
        throw new ApiError(409, 'PERSON_TAGGED', "a charge for someone else can't be a bill");
      }
      const matchText = normalizeName(t.payee);
      if (!matchText) throw new ApiError(409, 'NO_NAME', 'this charge has no name to match');
      const streams = db.prepare(`SELECT s.name, o.name AS o_name FROM recurring_streams s LEFT JOIN recurring_overrides o ON o.stream_id = s.stream_id
        WHERE s.is_active = 1 AND s.status != 'tombstoned' AND COALESCE(o.hidden, 0) = 0`).all() as { name: string; o_name: string | null }[];
      if (db.prepare('SELECT 1 FROM recurring_manual WHERE hidden = 0 AND match_text = ?').get(matchText)
        || streams.some((s) => normalizeName(s.name) === matchText || (s.o_name && normalizeName(s.o_name) === matchText))) {
        throw new ApiError(409, 'ALREADY_RECURRING', 'this is already recurring');
      }
      const id = randomUUID();
      db.prepare('INSERT INTO recurring_manual (id, name, match_text, frequency, source_transaction_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, body.name ?? t.payee, matchText, body.frequency, t.id, deps.now().toISOString());
      return { status: 201, body: find(id) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.delete<{ Params: { id: string } }>('/v1/recurring/:id', async (req, reply) => {
    if (isStream(req.params.id)) {
      throw new ApiError(409, 'PLAID_RECURRING', 'hide a recurring item Plaid found instead of deleting it');
    }
    if (!db.prepare('DELETE FROM recurring_manual WHERE id = ?').run(req.params.id).changes) throw new ApiError(404, 'NOT_FOUND', 'recurring item not found');
    return reply.code(204).send();
  });
}
