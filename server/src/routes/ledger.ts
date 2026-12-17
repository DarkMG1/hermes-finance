import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { CreateTransactionBody, ExpensesQuery, HistoryExclusionBody, ListTransactionsQuery, NetWorthQuery, PatchAccountBody, PatchSplitLineBody, PatchTransactionBody, PayeeHistoryQuery, PutSplitsBody, SpendingQuery } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { ApiError } from '../errors.ts';
import { writeSplit } from '../splits.ts';
import { assertOwnerDate, parseBody } from '../validate.ts';
import { idempotentWrite } from '../idempotency.ts';
import { assertPersonTaggable, homePeople } from '../people.ts';
import { excludedBy, getExpenses, getPayeeHistory, getReimbursements, getSpending } from '../cashflow.ts';
import { linkInbox, restoreToInbox } from '../inbox.ts';
import { dropLinks } from '../ious.ts';
import { normalizeName } from '../recurring.ts';
import { getNetWorth, inTransit, localDay } from '../networth.ts';
import { oldestOpenBefore, reconcileIfMovedIntoClosedMonth } from '../reconcile.ts';
import { assertCategoryExists, getHome, getTransaction, learnCategory, listAccounts, listCategories, listTransactions, merchantMemory } from '../ledger.ts';

export { writeSplit };

export function ledgerRoutes(app: FastifyInstance, deps: Deps): void {
  const { db } = deps;

  function transaction(id: string) {
    const txn = getTransaction(db, id, localDay(deps.now()));
    if (!txn) throw new ApiError(404, 'NOT_FOUND', 'transaction not found');
    return txn;
  }

  function edits(id: string, body: PatchSplitLineBody, personId: string | null) {
    assertCategoryExists(db, body.categoryId, 'categoryId');
    assertPersonTaggable(db, body.personId, 'personId', id);
    const sets: string[] = [];
    const args: unknown[] = [];
    const set = (column: string, value: string | number | null) => { sets.push(column + ' = ?'); args.push(value); };
    // Only assigning a tag clears its counterpart.
    if (body.categoryId !== undefined || body.personId) set('category_id', body.categoryId ?? null);
    if (body.personId !== undefined || body.categoryId) {
      personId = body.personId ?? null;
      set('person_id', personId);
    }
    if (body.payee !== undefined) set('payee', body.payee || null);
    if (body.notes !== undefined) set('notes', body.notes);
    return { sets, args, set, personAfter: personId };
  }

  app.get('/v1/accounts', async () => listAccounts(db));
  app.get('/v1/categories', async () => listCategories(db));

  app.patch<{ Params: { id: string } }>('/v1/accounts/:id', async (req, reply) => {
    const body = parseBody(PatchAccountBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      if (db.prepare('UPDATE accounts SET display_name = ? WHERE id = ?').run(body.name, req.params.id).changes === 0) {
        throw new ApiError(404, 'NOT_FOUND', 'account not found');
      }
      return { status: 200, body: listAccounts(db).find((a) => a.id === req.params.id) };
    });
    return reply.code(r.status).send(r.body);
  });
  app.get('/v1/transactions', async (req) => listTransactions(db, parseBody(ListTransactionsQuery, req.query), localDay(deps.now())));
  // people.ts and networth.ts read through ledger.ts, so Home's Who Owes Me fields and card payments in transit are applied here, not in getHome
  app.get('/v1/home', async () => {
    const today = localDay(deps.now());
    const home = getHome(db, today);
    return { ...home, netWorthCents: home.netWorthCents - inTransit(db, today)(today), ...homePeople(db, deps.now()), toReconcile: oldestOpenBefore(db, today.slice(0, 7)) };
  });
  app.get('/v1/expenses', async (req) => getExpenses(db, parseBody(ExpensesQuery, req.query)));
  app.get('/v1/spending', async (req) => getSpending(db, parseBody(SpendingQuery, req.query)));
  app.get('/v1/net-worth', async (req) => getNetWorth(db, parseBody(NetWorthQuery, req.query).range, localDay(deps.now())));
  app.get('/v1/payee-history', async (req) => getPayeeHistory(db, parseBody(PayeeHistoryQuery, req.query), localDay(deps.now())));
  // an upsert or delete: replaying it changes nothing, so no idempotency key
  app.put('/v1/payee-history/exclusions', async (req, reply) => {
    const body = parseBody(HistoryExclusionBody, req.body);
    const [payee, name] = [body.name, body.excludedName].map(normalizeName) as [string, string];
    if (!payee || !name) throw new ApiError(400, 'NO_NAME', 'this name has nothing to match', payee ? 'excludedName' : 'name');
    if (payee === name) throw new ApiError(400, 'INVALID_REQUEST', "excludedName: a payee's own name can't be left out", 'excludedName');
    // the name's own rule, only while it says something shorter rules don't
    if (excludedBy(db, payee)(name, name) === body.excluded) db.prepare('DELETE FROM history_exclusions WHERE payee_key = ? AND excluded_key = ?').run(payee, name);
    else {
      db.prepare(`INSERT INTO history_exclusions (payee_key, excluded_key, excluded) VALUES (?, ?, ?)
        ON CONFLICT (payee_key, excluded_key) DO UPDATE SET excluded = excluded.excluded`).run(payee, name, body.excluded ? 1 : 0);
    }
    return reply.code(204).send();
  });
  app.get('/v1/reimbursements', async () => getReimbursements(db, localDay(deps.now())));

  app.get<{ Params: { id: string } }>('/v1/transactions/:id', async (req) => transaction(req.params.id));

  app.patch<{ Params: { id: string } }>('/v1/transactions/:id', async (req, reply) => {
    const body = parseBody(PatchTransactionBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const current = transaction(req.params.id);
      assertOwnerDate(body.date, localDay(deps.now()));
      const date = body.date === null ? current.bankDate : body.date;
      if (date === null) throw new ApiError(409, 'NO_BANK_DATE', 'this transaction has no bank date to go back to', 'date');
      const editsTag = body.categoryId !== undefined || body.personId !== undefined;
      if (current.forgiven && (editsTag || body.paidByPersonId !== undefined)) {
        throw new ApiError(409, 'FORGIVENESS_LOCKED', 'delete the forgiveness to change it');
      }
      // a split transaction's categories and people live on its lines (e.g. a stale client that loaded it before the split)
      if (editsTag && current.splitLines.length) {
        throw new ApiError(409, 'SPLIT_TRANSACTION', 'tag a split transaction through its lines', body.categoryId !== undefined ? 'categoryId' : 'personId');
      }
      const { sets, args, set, personAfter } = edits(current.id, body, current.personId);
      if (body.paidByPersonId !== undefined) {
        if (current.source !== 'manual') {
          throw new ApiError(409, 'BANK_TRANSACTION', 'only a manual transaction can be paid by someone else', 'paidByPersonId');
        }
        if (current.splitLines.length) throw new ApiError(409, 'SPLIT_TRANSACTION', 'a split transaction cannot be paid by someone else', 'paidByPersonId');
        if (body.paidByPersonId !== null && current.amountCents >= 0) {
          throw new ApiError(400, 'INVALID_REQUEST', 'paidByPersonId: a payer covers money out', 'paidByPersonId');
        }
        // the amount is only my share: without its payer the rest of the bill would be gone for good
        if (body.paidByPersonId === null && current.paidByPersonId) {
          throw new ApiError(409, 'PAID_BY_PERSON', 'a row someone else paid cannot become yours; delete it and add the charge again', 'paidByPersonId');
        }
        assertPersonTaggable(db, body.paidByPersonId, 'paidByPersonId', current.id, 'payer');
      }
      // a row someone else paid is the owner's own spending, so it never carries a person tag
      const payerAfter = body.paidByPersonId !== undefined ? body.paidByPersonId : current.paidByPersonId;
      if (personAfter && payerAfter) throw new ApiError(400, 'INVALID_REQUEST', 'personId: a row someone else paid is your own spending', 'personId');
      if (editsTag) set('category_owner_set', 1);
      if (body.payee !== undefined) set('payee_owner_set', 1);
      if (body.paidByPersonId !== undefined) set('paid_by_person_id', body.paidByPersonId);
      if (body.repaymentDismissed !== undefined) set('repayment_dismissed', Number(body.repaymentDismissed));
      if (date !== undefined) { set('date', date); set('date_owner_set', Number(date !== current.bankDate)); }
      const now = deps.now().toISOString();
      db.prepare(`UPDATE transactions SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...args, now, req.params.id);
      if (personAfter !== current.personId) dropLinks(db, current.id, null);
      const was = current.paidByPersonId;
      if (was && body.paidByPersonId && body.paidByPersonId !== was) {
        // the receipt's items follow the payer; one the new payer already shared changes my share, so Itemize says the row changed
        const setPeople = db.prepare('UPDATE receipt_items SET people = ? WHERE id = ?');
        for (const item of db.prepare('SELECT id, people FROM receipt_items WHERE transaction_id = ?').all(current.id) as { id: string; people: string }[]) {
          const people = JSON.parse(item.people) as string[];
          if (!people.includes(was)) continue;
          const moved = [...new Set(people.map((p) => (p === was ? body.paidByPersonId! : p)))];
          setPeople.run(JSON.stringify(moved), item.id);
          if (moved.length < people.length) db.prepare("UPDATE receipts SET applied_lines = '[]' WHERE transaction_id = ? AND applied_lines IS NOT NULL").run(current.id);
        }
      }
      if (body.categoryId) learnCategory(db, req.params.id, body.categoryId, now);
      if (date !== undefined) reconcileIfMovedIntoClosedMonth(db, req.params.id, current.date, date, now);
      return { status: 200, body: transaction(current.id) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.put<{ Params: { id: string } }>('/v1/transactions/:id/splits', async (req, reply) => {
    const body = parseBody(PutSplitsBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const txn = transaction(req.params.id);
      if (txn.forgiven) throw new ApiError(409, 'FORGIVENESS_LOCKED', 'delete the forgiveness to change it');
      if (txn.paidByPersonId) throw new ApiError(409, 'PAID_BY_PERSON', 'a transaction someone else paid cannot be split', 'lines');
      if (txn.splitLines.some((l) => l.personId !== null || l.payee !== null)
        && body.lines.some((l) => l.personId === undefined || l.payee === undefined)) {
        throw new ApiError(409, 'APP_OUTDATED', 'update the app before saving this split');
      }
      if (!body.lines.length && !txn.splitLines.length) return { status: 200, body: txn };
      writeSplit(db, txn.id, txn.amountCents, body.lines, 'lines', deps.now().toISOString());
      return { status: 200, body: transaction(txn.id) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.patch<{ Params: { id: string; lineId: string } }>('/v1/transactions/:id/lines/:lineId', async (req, reply) => {
    const body = parseBody(PatchSplitLineBody, req.body);
    const r = idempotentWrite(deps, req, () => {
      const txn = transaction(req.params.id);
      if (txn.forgiven) throw new ApiError(409, 'FORGIVENESS_LOCKED', 'delete the forgiveness to change it');
      const line = txn.splitLines.find((l) => l.id === req.params.lineId);
      if (!line) throw new ApiError(404, 'NOT_FOUND', 'split line not found');
      const { sets, args, personAfter } = edits(txn.id, body, line.personId);
      db.prepare(`UPDATE split_lines SET ${sets.join(', ')} WHERE id = ?`).run(...args, line.id);
      if (personAfter !== line.personId) dropLinks(db, txn.id, line.id);
      db.prepare('UPDATE transactions SET updated_at = ? WHERE id = ?').run(deps.now().toISOString(), txn.id);
      return { status: 200, body: transaction(txn.id) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.post('/v1/transactions', async (req, reply) => {
    const body = parseBody(CreateTransactionBody, req.body);
    assertOwnerDate(body.date, localDay(deps.now()));
    const r = idempotentWrite(deps, req, () => {
      assertCategoryExists(db, body.categoryId, 'categoryId');
      const id = randomUUID();
      assertPersonTaggable(db, body.paidByPersonId, 'paidByPersonId', id, 'payer');
      assertPersonTaggable(db, body.personId, 'personId', id);
      const now = deps.now().toISOString();
      // a receipt logged as paid by someone asks for no category: the store's remembered one fills it, as on a bank row
      const categoryId = body.categoryId ?? (body.inboxReceiptId && !body.personId ? merchantMemory(db)(body.payee, '') : null);
      db.prepare(`INSERT INTO transactions (id, account_id, source, date, amount_cents, bank_description, payee, category_id, notes, paid_by_person_id,
          person_id, created_at, updated_at)
        VALUES (?, 'manual', 'manual', ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, body.date, body.amountCents, body.payee, categoryId, body.notes ?? null, body.paidByPersonId ?? null,
          body.personId ?? null, now, now);
      // one transaction with the row: a bad line rolls the row back too
      if (body.splitLines?.length) writeSplit(db, id, body.amountCents, body.splitLines, 'splitLines', now);
      if (body.inboxReceiptId) linkInbox(deps, body.inboxReceiptId, id);
      return { status: 201, body: transaction(id) };
    });
    return reply.code(r.status).send(r.body);
  });

  app.delete<{ Params: { id: string } }>('/v1/transactions/:id', async (req, reply) => {
    const r = idempotentWrite(deps, req, () => {
      const row = db.prepare('SELECT source FROM transactions WHERE id = ? AND removed_at IS NULL').get(req.params.id) as { source: string } | undefined;
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'transaction not found');
      if (row.source !== 'manual') throw new ApiError(409, 'BANK_TRANSACTION', 'only manual transactions can be deleted');
      restoreToInbox(db, req.params.id);
      db.prepare('DELETE FROM transactions WHERE id = ?').run(req.params.id);
      return { status: 200, body: { ok: true } };
    });
    return reply.code(r.status).send(r.body);
  });
}
