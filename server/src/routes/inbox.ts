import type { FastifyInstance, FastifyRequest } from 'fastify';
import { InboxForBody, LinkInboxBody, SaveItemsBody } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { localDay } from '../days.ts';
import { ApiError } from '../errors.ts';
import { idempotentWrite } from '../idempotency.ts';
import { getInboxRow, inboxItemization, linkInbox, listInbox, matchInbox, saveInboxItems, storeRead, waitingRow } from '../inbox.ts';
import { readFailure, readReceipt, ReaderError } from '../receipt-reader.ts';
import { assertPersonTaggable } from '../people.ts';
import { parseBody } from '../validate.ts';
import { MAX_BYTES, receiptJpeg } from './receipts.ts';

/** Registered after receiptRoutes, which adds the image/jpeg body parser. */
export function inboxRoutes(app: FastifyInstance, deps: Deps): void {
  const { db } = deps;
  // runs after a committed write: a matching error must not turn it into a 500
  const rematch = (id?: string) => {
    try {
      matchInbox(deps, id);
    } catch {
      console.error('[hermes] inbox matching failed');
    }
  };
  const writeAndMatch = (req: FastifyRequest, write: () => unknown, id?: string) => {
    let written = false;
    const result = idempotentWrite(deps, req, () => {
      written = true;
      return { status: 200, body: write() };
    });
    if (written) rematch(id);
    return result.body;
  };
  const entry = (id: string) => listInbox(db, localDay(deps.now())).waiting.find((w) => w.id === id)!;

  async function readInBackground(id: string, jpeg: Buffer): Promise<void> {
    if (!deps.receiptReader) { db.prepare('UPDATE inbox_receipts SET read_failed = 1 WHERE id = ?').run(id); return; }
    try {
      const r = await readReceipt(deps, `inbox:${id}`, jpeg, true);
      // tags the owner saved while the read ran win over it
      const current = getInboxRow(db, id);
      if (current?.tagged || !current?.jpeg?.equals(jpeg)) return;
      if (storeRead(db, id, r, deps.now().toISOString())) rematch(id);
    } catch (e) {
      console.error(`[hermes] inbox read failed code=${e instanceof ReaderError || e instanceof ApiError ? e.code : 'UNKNOWN'}`);
      db.prepare('UPDATE inbox_receipts SET read_failed = 1 WHERE id = ? AND read_at IS NULL AND jpeg = ?').run(id, jpeg);
    }
  }

  app.put<{ Params: { id: string } }>('/v1/receipts/inbox/:id', { bodyLimit: MAX_BYTES }, async (req) => {
    const id = req.params.id;
    if (id.length < 1 || id.length > 100) throw new ApiError(400, 'INVALID_REQUEST', 'id: 1 to 100 characters', 'id');
    const jpeg = receiptJpeg(req);
    const bytes = db.prepare('SELECT bytes FROM inbox_receipts WHERE id = ?').pluck().get(id);
    if (bytes !== undefined) return { id, bytes };
    const now = deps.now().getTime();
    const sent = Date.parse(String(req.headers['x-captured-at'] ?? ''));
    const captured = sent <= now + 5 * 60_000 && sent >= now - 60 * 86_400_000 ? sent : now;
    db.transaction(() => {
      const count = db.prepare('SELECT COUNT(*) FROM inbox_receipts WHERE linked_at IS NULL').pluck().get() as number;
      if (count >= 200) throw new ApiError(409, 'INBOX_FULL', 'the receipt inbox is full (200 waiting); link or delete a receipt before uploading another');
      db.prepare('INSERT INTO inbox_receipts (id, jpeg, bytes, captured_at) VALUES (?, ?, ?, ?)').run(id, jpeg, jpeg.length, new Date(captured).toISOString());
    })();
    void readInBackground(id, jpeg).catch(() => console.error('[hermes] inbox read failed code=UNKNOWN'));
    return { id, bytes: jpeg.length };
  });

  app.get('/v1/receipts/inbox', async () => listInbox(db, localDay(deps.now())));

  app.get<{ Params: { id: string } }>('/v1/receipts/inbox/:id/photo', async (req, reply) => {
    const row = waitingRow(db, req.params.id);
    return reply.type('image/jpeg').send(row.jpeg);
  });

  app.post<{ Params: { id: string } }>('/v1/receipts/inbox/:id/read', async (req) => {
    const row = waitingRow(db, req.params.id);
    const state = (r: typeof row) => JSON.stringify([r.items, r.tagged, r.tax_cents, r.tip_cents, r.fees_cents]);
    const r = await readReceipt(deps, `inbox:${row.id}`, row.jpeg).catch((e) => readFailure(e, 'inbox'));
    const now = waitingRow(db, row.id);
    if (!now.jpeg.equals(row.jpeg)) throw new ApiError(409, 'RECEIPT_CHANGED', 'the receipt photo changed while it was being read');
    if (now.tagged === 1 && state(now) !== state(row)) throw new ApiError(409, 'CHANGED', 'the items changed while reading');
    if (!storeRead(db, row.id, r, deps.now().toISOString())) throw new ApiError(404, 'NOT_FOUND', 'inbox receipt not found');
    rematch(row.id);
    const after = getInboxRow(db, row.id)!;
    if (after.linked_at !== null) throw new ApiError(409, 'LINKED', 'the receipt was linked to its charge');
    return entry(row.id);
  });

  app.get<{ Params: { id: string } }>('/v1/receipts/inbox/:id/items', async (req) => inboxItemization(waitingRow(db, req.params.id)));

  app.put<{ Params: { id: string } }>('/v1/receipts/inbox/:id/for', async (req, reply) => {
    const body = parseBody(InboxForBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      waitingRow(db, req.params.id);
      assertPersonTaggable(db, body.personId, 'personId', '');
      db.prepare('UPDATE inbox_receipts SET for_person_id = ? WHERE id = ?').run(body.personId, req.params.id);
      return { status: 200, body: entry(req.params.id) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.put<{ Params: { id: string } }>('/v1/receipts/inbox/:id/items', async (req) => {
    const body = parseBody(SaveItemsBody, req.body);
    return writeAndMatch(req, () => saveInboxItems(db, req.params.id, body), req.params.id);
  });

  app.post<{ Params: { id: string } }>('/v1/receipts/inbox/:id/link', async (req) => {
    const body = parseBody(LinkInboxBody, req.body);
    return writeAndMatch(req, () => linkInbox(deps, req.params.id, body.transactionId));
  });

  app.post<{ Params: { id: string } }>('/v1/receipts/inbox/:id/dismiss', async (req, reply) => {
    db.prepare('UPDATE inbox_receipts SET dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ? AND linked_at IS NOT NULL').run(deps.now().toISOString(), req.params.id);
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: string } }>('/v1/receipts/inbox/:id', async (req, reply) => {
    db.prepare('DELETE FROM inbox_receipts WHERE id = ?').run(req.params.id);
    return reply.code(204).send();
  });
}
