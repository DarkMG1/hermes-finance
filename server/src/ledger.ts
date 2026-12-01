import type { Account, Category, Home, ListTransactionsQuery, SplitLine, Transaction, TransactionPage } from '@hermes/shared';
import type { Db } from './db.ts';
import { historyLines } from './cashflow.ts';
import { ApiError } from './errors.ts';
import { captureLinks, entryKey, restoreLinks, settlePerson } from './ious.ts';
import { bankText, memberships, normalizeName } from './recurring.ts';

export { periodRange } from './days.ts';

export type TxnRow = {
  id: string; account_id: string; source: 'plaid' | 'manual' | 'actual' | 'applecard'; source_id: string | null; date: string; bank_date: string | null; amount_cents: number;
  bank_description: string; merchant_name: string | null; pending: number; category_id: string | null;
  payee: string | null; notes: string | null; person_id: string | null; paid_by_person_id: string | null; repayment_dismissed: number;
  reconciled_at: string | null; reconciled_cents: number | null; forgiven: number;
};

export const TXN_COLS = 'id, account_id, source, source_id, date, bank_date, amount_cents, bank_description, merchant_name, pending, category_id, payee, notes, person_id, '
  + 'paid_by_person_id, repayment_dismissed, reconciled_at, reconciled_cents, forgiven';

/** What a list of rows needs from the rest of the ledger, read once for the whole list. */
// member: pass one memberships(db, today) to share the Recurring read across several lists
export function lookups(db: Db, rows: TxnRow[], member: ReturnType<typeof memberships>) {
  const { spending, billable } = historyLines(db, rows);
  const ids = JSON.stringify(rows.map((r) => r.id));
  const splits = new Map<string, SplitLine[]>();
  const lines = db.prepare(`SELECT transaction_id, id, amount_cents AS amountCents, category_id AS categoryId, notes, person_id AS personId, payee
    FROM split_lines WHERE transaction_id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(ids) as (SplitLine & { transaction_id: string })[];
  for (const { transaction_id: id, ...line } of lines) {
    if (!splits.has(id)) splits.set(id, []);
    splits.get(id)!.push(line);
  }
  // each receipt with the lines its last items save left (null: never saved)
  const receipts = new Map((db.prepare('SELECT transaction_id AS id, applied_lines AS applied FROM receipts WHERE transaction_id IN (SELECT value FROM json_each(?))')
    .all(ids) as { id: string; applied: string | null }[]).map((r) => [r.id, r.applied]));
  const payStubs = new Map((db.prepare('SELECT transaction_id AS tid, stub_id AS id FROM pay_stub_deposits WHERE transaction_id IN (SELECT value FROM json_each(?))')
    .all(ids) as { tid: string; id: string }[]).map(({ tid, id }) => [tid, { id }]));
  // only unsplit person-tagged rows carry iou; one settle per person in the list
  const iou = new Map<string, Transaction['iou']>();
  for (const pid of new Set(rows.filter((r) => r.person_id && !splits.has(r.id)).map((r) => r.person_id!))) {
    const s = settlePerson(db, pid);
    for (const r of rows) {
      if (r.person_id !== pid || splits.has(r.id)) continue;
      const k = entryKey(r.id, null);
      iou.set(r.id, { leftCents: s.items.get(k)?.leftCents ?? null,
        paidBack: (s.paidBack.get(k) ?? []).map((p) => ({ ...p, payee: s.items.get(entryKey(p.transactionId, p.lineId))!.entry.payee })) });
    }
  }
  // a bill holds only the charges its History lists: owner money out (a refund or someone's IOU never opens the bill)
  return { spending, splits, receipts, iou, payStubs, recurring: member(rows.filter((r) => r.amount_cents < 0 && r.person_id === null && r.forgiven === 0 && billable.has(r.id))) };
}

export function rowToTransaction(r: TxnRow, { spending, recurring, splits, receipts, iou, payStubs }: ReturnType<typeof lookups>): Transaction {
  const splitLines = splits.get(r.id) ?? [];
  const payee = r.payee ?? r.merchant_name ?? r.bank_description;
  return {
    id: r.id, accountId: r.account_id, source: r.source, date: r.date, bankDate: r.bank_date, amountCents: r.amount_cents,
    payee, bankDescription: r.bank_description,
    merchantName: r.merchant_name, pending: r.pending === 1, categoryId: r.category_id, notes: r.notes, personId: r.person_id, paidByPersonId: r.paid_by_person_id, repaymentDismissed: r.repayment_dismissed === 1, splitLines,
    reconciled: r.reconciled_at !== null && r.reconciled_cents === r.amount_cents,
    forgiven: r.forgiven === 1,
    hasReceipt: receipts.has(r.id),
    // the same lines itemize.ts's currentLines compares: any later change by hand makes it false
    itemized: (receipts.get(r.id) ?? null) !== null && receipts.get(r.id) === JSON.stringify(r.paid_by_person_id ? [{ personId: null, amountCents: r.amount_cents }]
      : splitLines.length ? splitLines.map((l) => ({ personId: l.personId, amountCents: l.amountCents })) : [{ personId: r.person_id, amountCents: r.amount_cents }]),
    // raw bank text alone (no merchant, no owner payee) is often generic ("POS PURCHASE") and would pool unrelated charges
    // a bill's charge always opens the bill's History
    hasHistory: (normalizeName(payee) !== '' && (r.payee !== null || r.merchant_name !== null) && spending.has(r.id)) || recurring.has(r.id),
    recurring: recurring.get(r.id) ?? null,
    iou: iou.get(r.id) ?? null,
    payStub: payStubs.get(r.id) ?? null,
  };
}

export function listAccounts(db: Db): Account[] {
  const rows = db.prepare('SELECT * FROM accounts ORDER BY hidden, COALESCE(display_name, name)').all() as {
    id: string; item_id: string | null; name: string; mask: string | null; type: string; subtype: string | null;
    balance_current_cents: number | null; balance_available_cents: number | null; balance_at: string | null; hidden: number;
    display_name: string | null;
  }[];
  return rows.map((a) => ({
    id: a.id, itemId: a.item_id, name: a.display_name ?? a.name, mask: a.mask, type: a.type, subtype: a.subtype,
    balanceCurrentCents: a.balance_current_cents, balanceAvailableCents: a.balance_available_cents, balanceAt: a.balance_at, hidden: a.hidden === 1,
  }));
}

export function listCategories(db: Db): Category[] {
  const rows = db.prepare('SELECT * FROM categories ORDER BY group_name, name').all() as {
    id: string; name: string; group_name: string; is_income: number; is_transfer: number; hidden: number;
  }[];
  return rows.map((c) => ({ id: c.id, name: c.name, groupName: c.group_name, isIncome: c.is_income === 1, isTransfer: c.is_transfer === 1, hidden: c.hidden === 1 }));
}

export function getTransaction(db: Db, id: string, today: string): Transaction | null {
  const row = db.prepare(`SELECT ${TXN_COLS} FROM transactions WHERE id = ? AND removed_at IS NULL`).get(id) as TxnRow | undefined;
  return row ? rowToTransaction(row, lookups(db, [row], memberships(db, today))) : null;
}

function encodeCursor(date: string, id: string): string { return Buffer.from(JSON.stringify([date, id])).toString('base64url'); }
function decodeCursor(c: string): [string, string] {
  try {
    const v: unknown = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') return [v[0], v[1]];
  } catch { /* fall through */ }
  throw new ApiError(400, 'INVALID_REQUEST', 'cursor: invalid cursor', 'cursor');
}

export function listTransactions(db: Db, q: ListTransactionsQuery, today: string): TransactionPage {
  const where = ['removed_at IS NULL'];
  const args: unknown[] = [];
  if (q.accountId) { where.push('account_id = ?'); args.push(q.accountId); }
  if (q.categoryId) {
    where.push('(category_id = ? OR EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = transactions.id AND sl.category_id = ?))');
    args.push(q.categoryId, q.categoryId);
  }
  if (q.personId) {
    where.push(`(person_id = ? OR paid_by_person_id = ?
      OR EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = transactions.id AND sl.person_id = ?))`);
    args.push(q.personId, q.personId, q.personId);
  }
  if (q.from) { where.push('date >= ?'); args.push(q.from); }
  if (q.to) { where.push('date <= ?'); args.push(q.to); }
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    // split line names count, and so do people's names: a row tagged with them, paid by them, or with a split line for them
    where.push(`(COALESCE(payee, '') LIKE ? ESCAPE '\\' OR COALESCE(merchant_name, '') LIKE ? ESCAPE '\\' OR bank_description LIKE ? ESCAPE '\\'
      OR COALESCE(notes, '') LIKE ? ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = transactions.id AND COALESCE(sl.payee, '') LIKE ? ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM people p WHERE p.name LIKE ? ESCAPE '\\' AND (p.id = transactions.person_id OR p.id = transactions.paid_by_person_id
        OR EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = transactions.id AND sl.person_id = p.id))))`);
    args.push(like, like, like, like, like, like);
  }
  if (q.cursor) {
    const [d, id] = decodeCursor(q.cursor);
    where.push('(date < ? OR (date = ? AND id < ?))');
    args.push(d, d, id);
  }
  const rows = db.prepare(`SELECT ${TXN_COLS} FROM transactions WHERE ${where.join(' AND ')} ORDER BY date DESC, id DESC LIMIT ?`)
    .all(...args, q.limit + 1) as TxnRow[];
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  const l = lookups(db, page, memberships(db, today));
  return {
    transactions: page.map((r) => rowToTransaction(r, l)),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.date, last.id) : null,
  };
}

export function assertCategoryExists(db: Db, id: string | null | undefined, field: string): void {
  if (id === null || id === undefined) return;
  if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(id)) {
    throw new ApiError(400, 'INVALID_REQUEST', `${field}: unknown category`, field);
  }
}

export const NEGATIVE_TYPES = new Set(['credit', 'loan']);

/** Categorizing a bank row teaches its Plaid category: later syncs and imports use the mapping, and
 *  uncategorized unsplit bank rows with the same Plaid category take it now. Owner-set categories are never overwritten. */
export function learnCategory(db: Db, transactionId: string, categoryId: string, nowIso: string): void {
  const row = db.prepare("SELECT plaid_category FROM transactions WHERE id = ? AND source IN ('plaid', 'applecard')").get(transactionId) as
    { plaid_category: string | null } | undefined;
  // Transfers and income never teach (one odd edit must not pull them all into spending); card payments teach only a transfer category.
  if (!row?.plaid_category || /^(INCOME|TRANSFER_IN|TRANSFER_OUT)/.test(row.plaid_category)) return;
  // a card payment may teach a transfer category: that keeps every card payment out of spending
  if (row.plaid_category === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
    && !db.prepare('SELECT 1 FROM categories WHERE id = ? AND is_transfer = 1').get(categoryId)) return;
  // a spending bucket never teaches a transfer or income category: one odd edit must not pull every sibling out of Spending
  if (row.plaid_category !== 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
    && db.prepare('SELECT 1 FROM categories WHERE id = ? AND (is_transfer = 1 OR is_income = 1)').get(categoryId)) return;
  if (db.prepare('SELECT 1 FROM split_lines WHERE transaction_id = ?').get(transactionId)) return;
  db.prepare('INSERT INTO plaid_category_map (plaid_category, category_id) VALUES (?, ?) ON CONFLICT (plaid_category) DO UPDATE SET category_id = excluded.category_id')
    .run(row.plaid_category, categoryId);
  db.prepare(`UPDATE transactions SET category_id = ?, updated_at = ?
     WHERE source IN ('plaid', 'applecard') AND plaid_category = ? AND category_id IS NULL AND category_owner_set = 0 AND removed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = transactions.id)`)
    .run(categoryId, nowIso, row.plaid_category);
}

/** Merchant memory: the category of the newest live, unsplit, untagged categorized row by each name. A new bank row with a merchant name looks
 *  up that name (learned from rows' payee or merchant); one without looks up its exact bank text, digits kept so "CHECK 1234" never takes
 *  "CHECK 5678"'s category. Read once per sync or import. */
export function merchantMemory(db: Db): (merchant: string | null, bank: string) => string | null {
  const byName = new Map<string, string>();
  const byBank = new Map<string, string>();
  for (const r of db.prepare(`SELECT COALESCE(payee, merchant_name) AS name, bank_description AS bank, category_id FROM transactions t
      WHERE removed_at IS NULL AND category_id IS NOT NULL AND person_id IS NULL AND NOT EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = t.id)
      ORDER BY date, created_at, rowid`).all() as { name: string | null; bank: string; category_id: string }[]) {
    if (r.name) byName.set(normalizeName(r.name), r.category_id);
    byBank.set(bankText(r.bank), r.category_id);
  }
  byName.delete('');
  byBank.delete('');
  return (merchant, bank) => (merchant ? byName.get(normalizeName(merchant)) : byBank.get(bankText(bank))) ?? null;
}

/** Stored bank rows still uncategorized take memory too: Plaid never resends an unchanged row, and memory grows as the owner categorizes.
 *  Same rules as a new row: never an owner-cleared, tagged, split or Apple Card payment row. */
export function fillFromMemory(db: Db, nowIso: string): void {
  const remembered = merchantMemory(db);
  const update = db.prepare('UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ?');
  for (const r of db.prepare(`SELECT id, merchant_name, bank_description FROM transactions t
      WHERE source IN ('plaid', 'applecard') AND removed_at IS NULL AND category_id IS NULL AND category_owner_set = 0 AND person_id IS NULL
        AND NOT (source = 'applecard' AND plaid_category IS 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT')
        AND NOT EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = t.id)`).all() as { id: string; merchant_name: string | null; bank_description: string }[]) {
    const c = remembered(r.merchant_name, r.bank_description);
    if (c) update.run(c, nowIso, r.id);
  }
}

/**
 * Keeps a split adding up after the bank changes the amount (a pending row posting with a tip, a correction). Every line keeps its
 * share of the new amount, so a tip is split the way the bill was; leftover cents go to the largest remainders, and a line that
 * rounds to zero goes. Fewer than two lines left, or a sign flip, ends the split: the transaction takes the category or person of
 * the largest remaining line.
 */
export function fitSplitToAmount(db: Db, transactionId: string, nowIso: string): void {
  const txn = db.prepare('SELECT amount_cents AS a FROM transactions WHERE id = ?').get(transactionId) as { a: number } | undefined;
  const lines = db.prepare('SELECT id, amount_cents AS a, category_id AS c, person_id AS p, payee AS n FROM split_lines WHERE transaction_id = ? ORDER BY id')
    .all(transactionId) as { id: string; a: number; c: string | null; p: string | null; n: string | null }[];
  if (!txn || !lines.length) return;
  const total = lines.reduce((s, l) => s + l.a, 0);
  if (txn.a === total) return;
  const sign = Math.sign(txn.a);
  const sameSign = sign !== 0 && lines.every((l) => Math.sign(l.a) === sign);
  if (sameSign) {
    const t = Math.abs(txn.a);
    const was = Math.abs(total);
    const shares = lines.map((l) => ({ l, cents: Math.floor((Math.abs(l.a) * t) / was), rem: (Math.abs(l.a) * t) % was }));
    let left = t - shares.reduce((s, x) => s + x.cents, 0);
    // sort is stable, so equal remainders get a cent in entry order
    for (const x of [...shares].sort((a, b) => b.rem - a.rem)) {
      if (left-- <= 0) break;
      x.cents += 1;
    }
    for (const x of shares) x.l.a = sign * x.cents;
  }
  const bySize = [...lines].sort((x, y) => Math.abs(y.a) - Math.abs(x.a));
  const kept = bySize.filter((l) => l.a !== 0);
  if (!sameSign || kept.length < 2) {
    const links = captureLinks(db, transactionId);
    db.prepare('DELETE FROM split_lines WHERE transaction_id = ?').run(transactionId);
    const winner = kept[0] ?? bySize[0]!;
    db.prepare('UPDATE transactions SET category_id = ?, person_id = ?, payee = COALESCE(?, payee), updated_at = ? WHERE id = ?')
      .run(winner.c, winner.p, winner.n, nowIso, transactionId);
    restoreLinks(db, transactionId, links);
    return;
  }
  const update = db.prepare('UPDATE split_lines SET amount_cents = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM split_lines WHERE id = ?');
  for (const l of lines) if (l.a === 0) remove.run(l.id); else update.run(l.a, l.id);
  db.prepare('UPDATE transactions SET updated_at = ? WHERE id = ?').run(nowIso, transactionId);
}

/** Today's net worth from visible live balances, optionally filtered by type or account. */
export function liveNetWorthCents(db: Db, type: string | null = null, ids?: string[]): number {
  const accounts = db.prepare(`SELECT type, balance_current_cents AS b FROM accounts a WHERE hidden = 0 AND balance_current_cents IS NOT NULL
    AND (? IS NULL OR type = ?) ${ids ? `AND a.id IN (${ids.map(() => '?').join(', ')})` : ''}`).all(type, type, ...(ids ?? [])) as { type: string; b: number }[];
  return accounts.reduce((sum, a) => sum + (NEGATIVE_TYPES.has(a.type) ? -a.b : a.b), 0);
}

export function getHome(db: Db, today: string): Omit<Home, 'owedToYouCents' | 'youOweCents' | 'repaymentSuggestions' | 'toReconcile'> {
  const netWorthCents = liveNetWorthCents(db);
  const recent = listTransactions(db, { limit: 10 }, today).transactions;
  const reconnect = (db.prepare("SELECT id, institution_name FROM items WHERE status = 'login_required' AND removed_at IS NULL ORDER BY institution_name").all() as { id: string; institution_name: string }[])
    .map((i) => ({ itemId: i.id, institutionName: i.institution_name }));
  return { netWorthCents, recent, reconnect };
}
