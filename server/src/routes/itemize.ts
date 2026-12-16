import type { FastifyInstance } from 'fastify';
import { SaveItemsBody } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { ApiError } from '../errors.ts';
import { idempotentWrite } from '../idempotency.ts';
import { applyItems, currentLines, getItemization, ME, replaceItems } from '../itemize.ts';
import { readFailure, readReceipt } from '../receipt-reader.ts';
import { parseBody } from '../validate.ts';

export function itemizeRoutes(app: FastifyInstance, deps: Deps): void {
  const { db } = deps;
  const assertReceipt = (id: string) => {
    const txn = db.prepare(`SELECT t.amount_cents, t.paid_by_person_id FROM receipts r JOIN transactions t ON t.id = r.transaction_id
      WHERE r.transaction_id = ? AND t.removed_at IS NULL`).get(id) as { amount_cents: number; paid_by_person_id: string | null } | undefined;
    if (!txn) throw new ApiError(404, 'NOT_FOUND', 'receipt not found');
    return txn;
  };
  const moneyOut = (id: string) => {
    const txn = assertReceipt(id);
    if (txn.amount_cents >= 0) throw new ApiError(409, 'NOT_MONEY_OUT', 'only money out can be itemized');
    return txn.paid_by_person_id;
  };

  // no idempotency key: reading again replaces the items
  app.post<{ Params: { id: string } }>('/v1/transactions/:id/receipt/read', async (req) => {
    const id = req.params.id;
    const payer = moneyOut(id);
    const { jpeg, created_at: photoAt } = db.prepare('SELECT jpeg, created_at FROM receipts WHERE transaction_id = ?').get(id) as { jpeg: Buffer; created_at: string };
    const state = () => JSON.stringify([getItemization(db, id), currentLines(db, id), db.prepare('SELECT applied_lines FROM receipts WHERE transaction_id = ?').pluck().get(id)]);
    const before = state();
    const inboxId = db.prepare('SELECT id FROM inbox_receipts WHERE linked_transaction_id = ?').pluck().get(id) as string | undefined;
    const result = await readReceipt(deps, inboxId ? `inbox:${inboxId}` : `transaction:${id}`, jpeg).catch((e) => readFailure(e, 'receipt'));
    db.transaction(() => {
      // the photo may have been replaced or deleted while Claude was reading
      const current = assertReceipt(id);
      if (!db.prepare('SELECT 1 FROM receipts WHERE transaction_id = ? AND created_at = ? AND jpeg = ?').get(id, photoAt, jpeg)) {
        throw new ApiError(409, 'RECEIPT_CHANGED', 'the receipt photo changed while it was being read');
      }
      if (payer !== current.paid_by_person_id || state() !== before) throw new ApiError(409, 'CHANGED', 'the items or payer changed while reading');
      db.prepare('UPDATE receipts SET tax_cents = ?, tip_cents = ?, fees_cents = ?, total_cents = ?, read_at = ?, model = ?, applied_lines = NULL WHERE transaction_id = ?')
        .run(result.taxCents, result.tipCents, result.feesCents, result.totalCents, deps.now().toISOString(), result.model, id);
      // on a "they paid" row nobody is assumed: Save waits until the owner has said who had each item
      const people = payer ? [] : [ME];
      replaceItems(db, id, result.items.map((i) => ({ ...i, people })));
      db.prepare('UPDATE inbox_receipts SET tagged = 0 WHERE linked_transaction_id = ?').run(id);
    })();
    return getItemization(db, id);
  });

  app.get<{ Params: { id: string } }>('/v1/transactions/:id/receipt/items', async (req) => {
    assertReceipt(req.params.id);
    return getItemization(db, req.params.id);
  });

  app.put<{ Params: { id: string } }>('/v1/transactions/:id/receipt/items', async (req, reply) => {
    const body = parseBody(SaveItemsBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const id = req.params.id;
      moneyOut(id);
      return { status: 200, body: applyItems(db, id, body, deps.now().toISOString()) };
    });
    return reply.code(r.status).send(r.body);
  });
}
