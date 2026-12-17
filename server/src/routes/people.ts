import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { CreatePersonBody, ForgiveBody, ListPeopleQuery, PatchPersonBody, PaybackBody, PaybackQuery, PeopleSettings } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { localDay } from '../days.ts';
import { ApiError } from '../errors.ts';
import { assertOwnerDate, parseBody } from '../validate.ts';
import { idempotentWrite } from '../idempotency.ts';
import { REIMBURSEMENT } from '../cashflow.ts';
import { memberships } from '../recurring.ts';
import { TXN_COLS, assertCategoryExists, getTransaction, lookups, rowToTransaction, type TxnRow } from '../ledger.ts';
import { INSERT_LINK, dropLinks, entryKey, linkOrder, openItems, personEntries, personLinks, receiptIds, settle, settlePerson, type Link } from '../ious.ts';
import { assertPersonTaggable, getPerson, listPeople, peopleSettings, suggestions } from '../people.ts';

export function peopleRoutes(app: FastifyInstance, deps: Deps): void {
  const { db } = deps;

  app.get('/v1/people', async (req) => listPeople(db, parseBody(ListPeopleQuery, req.query).all === '1'));

  app.get('/v1/people/suggestions', async () => suggestions(db, deps.now()));

  app.get('/v1/people/reimbursements-cleanup', async () => {
    const rows = db.prepare(`SELECT ${TXN_COLS} FROM transactions t WHERE removed_at IS NULL AND t.forgiven = 0 AND t.paid_by_person_id IS NULL AND (
        EXISTS (SELECT 1 FROM categories c WHERE c.id = t.category_id AND ${REIMBURSEMENT})
        OR EXISTS (SELECT 1 FROM split_lines sl JOIN categories c ON c.id = sl.category_id WHERE sl.transaction_id = t.id AND ${REIMBURSEMENT}))
      ORDER BY date DESC, created_at DESC, rowid DESC`).all() as TxnRow[];
    const l = lookups(db, rows, memberships(db, localDay(deps.now())));
    const cats = new Set(db.prepare(`SELECT id FROM categories c WHERE ${REIMBURSEMENT}`).pluck().all());
    // one entry per unsplit row or per split line in the category
    return { rows: rows.map((r) => rowToTransaction(r, l)).flatMap((transaction) => (transaction.splitLines.length
      ? transaction.splitLines.filter((sl) => cats.has(sl.categoryId ?? '')).map((sl) => sl.id) : [null]).map((lineId) => ({ transaction, lineId }))) };
  });

  app.post<{ Params: { id: string } }>('/v1/people/suggestions/:id/dismiss', async (req, reply) => {
    const r = idempotentWrite(deps, req, () => {
      const res = db.prepare('UPDATE transactions SET repayment_dismissed = 1, updated_at = ? WHERE id = ? AND removed_at IS NULL')
        .run(deps.now().toISOString(), req.params.id);
      if (!res.changes) throw new ApiError(404, 'NOT_FOUND', 'transaction not found');
      return { status: 200, body: { ok: true } };
    });
    return reply.code(r.status).send(r.body);
  });

  app.post<{ Params: { id: string } }>('/v1/people/:id/forgive', async (req, reply) => {
    const body = parseBody(ForgiveBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const name = db.prepare('SELECT name FROM people WHERE id = ?').pluck().get(req.params.id) as string | undefined;
      if (name === undefined) throw new ApiError(404, 'NOT_FOUND', 'person not found');
      assertOwnerDate(body.date, localDay(deps.now()));
      const entries = personEntries(db, req.params.id);
      const owed = entries.reduce((sum, t) => sum - t.amount, 0);
      if (owed === 0) throw new ApiError(409, 'NOTHING_OWED', 'nothing is owed either way');
      if (body.amountCents > Math.abs(owed)) throw new ApiError(400, 'INVALID_REQUEST', 'amountCents: more than the balance', 'amountCents');
      // The person line offsets their debt when positive and writes off what the owner owes when negative.
      const sign = Math.sign(owed);
      let categoryId = body.categoryId;
      // Reduce the newest bill only if all remaining credit comes from bills they paid. Overpayments default to Gifts.
      if (!categoryId && owed < 0) {
        const { credit } = settle(entries, personLinks(db, entries));
        const rest = entries.filter((t) => credit.get(entryKey(t.transaction_id, t.line_id)));
        const last = rest.at(-1);
        if (last && rest.every((t) => t.paid_by)) categoryId = db.prepare(`SELECT c.id FROM transactions t JOIN categories c ON c.id = t.category_id
          WHERE t.id = ? AND c.is_income = 0 AND c.is_transfer = 0`).pluck().get(last.transaction_id) as string | undefined;
      }
      if (categoryId) assertCategoryExists(db, categoryId, 'categoryId');
      else {
        categoryId = (db.prepare("SELECT id FROM categories WHERE lower(name) = 'gifts'").pluck().get() as string | undefined) ?? randomUUID();
        db.prepare("INSERT OR IGNORE INTO categories (id, name, group_name) VALUES (?, 'Gifts', 'Gifts')").run(categoryId);
      }
      const c = db.prepare('SELECT is_income, is_transfer FROM categories WHERE id = ?').get(categoryId) as { is_income: number; is_transfer: number };
      if (c.is_income || c.is_transfer) throw new ApiError(400, 'INVALID_REQUEST', 'categoryId: pick a spending category', 'categoryId');
      const id = randomUUID();
      const now = deps.now().toISOString();
      db.prepare(`INSERT INTO transactions (id, account_id, source, date, amount_cents, bank_description, payee, notes, forgiven, created_at, updated_at)
        VALUES (?, 'manual', 'manual', ?, 0, '', ?, ?, 1, ?, ?)`).run(id, body.date, `${sign > 0 ? 'Forgave' : 'Called it even with'} ${name}`,
        body.notes ?? null, now, now);
      // opposite-sign lines on a $0 row: writeSplit's same-sign check would refuse them
      const line = db.prepare('INSERT INTO split_lines (id, transaction_id, amount_cents, category_id, person_id) VALUES (?, ?, ?, ?, ?)');
      line.run(`00-${randomUUID()}`, id, sign * body.amountCents, null, req.params.id);
      line.run(`01-${randomUUID()}`, id, -sign * body.amountCents, categoryId, null);
      return { status: 201, body: getTransaction(db, id, localDay(deps.now())) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.get('/v1/people/settings', async () => peopleSettings(db));

  app.put('/v1/people/settings', async (req, reply) => {
    const body = parseBody(PeopleSettings, req.body);
    const r = idempotentWrite(deps, req, () => {
      if (body.repaymentAccountId === null) {
        db.prepare("DELETE FROM settings WHERE key = 'repayment_account_id'").run();
      } else {
        if (!db.prepare("SELECT 1 FROM accounts WHERE id = ? AND type = 'depository'").get(body.repaymentAccountId)) {
          throw new ApiError(400, 'INVALID_REQUEST', 'repaymentAccountId: not a bank account', 'repaymentAccountId');
        }
        db.prepare("INSERT INTO settings (key, value) VALUES ('repayment_account_id', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(body.repaymentAccountId);
      }
      return { status: 200, body };
    });
    return reply.code(r.status).send(r.body);
  });

  app.get<{ Params: { id: string } }>('/v1/people/:id', async (req) => {
    const detail = getPerson(db, req.params.id);
    if (!detail) throw new ApiError(404, 'NOT_FOUND', 'person not found');
    return detail;
  });

  app.post('/v1/people', async (req, reply) => {
    const body = parseBody(CreatePersonBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const id = randomUUID();
      db.prepare('INSERT INTO people (id, name, match_text, created_at) VALUES (?, ?, ?, ?)')
        .run(id, body.name, body.matchText ?? null, deps.now().toISOString());
      return { status: 201, body: { id, name: body.name, matchText: body.matchText ?? null, archived: false, balanceCents: 0 } };
    });
    return reply.code(r.status).send(r.body);
  });

  app.patch<{ Params: { id: string } }>('/v1/people/:id', async (req, reply) => {
    const body = parseBody(PatchPersonBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const current = getPerson(db, req.params.id);
      if (!current) throw new ApiError(404, 'NOT_FOUND', 'person not found');
      if (body.archived && current.person.balanceCents !== 0) {
        throw new ApiError(409, 'PERSON_HAS_BALANCE', 'archive a person once they are settled up', 'archived');
      }
      const person = { ...current.person, ...body };
      db.prepare('UPDATE people SET name = ?, match_text = ?, archived = ? WHERE id = ?')
        .run(person.name, person.matchText, Number(person.archived), person.id);
      return { status: 200, body: person };
    });
    return reply.code(r.status).send(r.body);
  });

  const paybackTarget = (id: string, { personId, lineId = null }: Pick<PaybackBody, 'personId' | 'lineId'>) => {
    const txn = getTransaction(db, id, localDay(deps.now()));
    if (!txn) throw new ApiError(404, 'NOT_FOUND', 'transaction not found');
    if (txn.forgiven) throw new ApiError(409, 'FORGIVENESS_LOCKED', 'delete the forgiveness to change it');
    if (txn.splitLines.length && !lineId) throw new ApiError(409, 'SPLIT_TRANSACTION', 'tag a split transaction through its lines', 'lineId');
    const target = lineId ? txn.splitLines.find((l) => l.id === lineId) : txn;
    if (!target) throw new ApiError(404, 'NOT_FOUND', 'split line not found');
    if (target.amountCents <= 0 || txn.paidByPersonId) throw new ApiError(400, 'INVALID_REQUEST', 'personId: a payback is money in', 'personId');
    const settled = settlePerson(db, personId, entryKey(id, lineId));
    return { id, lineId, personId: target.personId, settled, capacityCents: Math.max(0, target.amountCents - settled.shortCents) };
  };

  app.get<{ Params: { id: string } }>('/v1/transactions/:id/payback', async (req) => {
    const q = parseBody(PaybackQuery, req.query);
    const t = paybackTarget(req.params.id, q);
    const linked = t.personId === q.personId ? (db.prepare('SELECT * FROM iou_links WHERE payback_transaction_id = ? AND payback_line_id IS ?')
      .all(t.id, t.lineId) as Link[]).sort(linkOrder).map((k) => ({ transactionId: k.item_transaction_id, lineId: k.item_line_id, amountCents: k.amount_cents })) : [];
    return { items: openItems(t.settled, receiptIds(db)), linked, capacityCents: t.capacityCents };
  });

  app.put<{ Params: { id: string } }>('/v1/transactions/:id/payback', async (req, reply) => {
    const body = parseBody(PaybackBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const t = paybackTarget(req.params.id, body);
      assertPersonTaggable(db, body.personId, 'personId', t.id);
      body.items.forEach((it, i) => {
        const k = entryKey(it.transactionId, it.lineId ?? null);
        const item = t.settled.items.get(k);
        if (!item?.leftCents) throw new ApiError(400, 'INVALID_REQUEST', `items.${i}.transactionId: not an open item of this person`, `items.${i}.transactionId`);
        if (it.amountCents > item.leftCents) throw new ApiError(400, 'INVALID_REQUEST', `items.${i}.amountCents: more than is left`, `items.${i}.amountCents`);
        t.settled.items.delete(k);
      });
      if (body.items.reduce((sum, it) => sum + it.amountCents, 0) > t.capacityCents) throw new ApiError(400, 'INVALID_REQUEST', 'items: more than the payback', 'items');
      const now = deps.now().toISOString();
      // tag exactly like the person PATCH: the person clears the category and the owner decided
      if (t.lineId) {
        db.prepare('UPDATE split_lines SET person_id = ?, category_id = NULL WHERE id = ?').run(body.personId, t.lineId);
        db.prepare('UPDATE transactions SET updated_at = ? WHERE id = ?').run(now, t.id);
      } else {
        db.prepare('UPDATE transactions SET person_id = ?, category_id = NULL, category_owner_set = 1, updated_at = ? WHERE id = ?').run(body.personId, now, t.id);
      }
      // a new person drops both sides (a bank sign flip can leave links where this row was the item); else only its own paybacks
      if (t.personId !== body.personId) dropLinks(db, t.id, t.lineId);
      else db.prepare('DELETE FROM iou_links WHERE payback_transaction_id = ? AND payback_line_id IS ?').run(t.id, t.lineId);
      const ins = db.prepare(INSERT_LINK);
      body.items.forEach((it, i) => ins.run(randomUUID(), t.id, t.lineId, it.transactionId, it.lineId ?? null, it.amountCents, `${now}#${String(i).padStart(2, '0')}`));
      return { status: 200, body: getTransaction(db, t.id, localDay(deps.now())) };
    });
    return reply.code(r.status).send(r.body);
  });
}
