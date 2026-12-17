import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import type { PlaidAccount, PlaidTxn, SyncPage } from '../plaid/port.ts';
import { plaidAmountToCents } from '../money.ts';
import { fillFromMemory, fitSplitToAmount, merchantMemory } from '../ledger.ts';
import { nameZellePayees } from '../zelle.ts';
import { normalizeName } from '../recurring.ts';

type ApplyCounts = { added: number; modified: number; removed: number };

export function getCutoverDate(db: Db): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'cutover_date'").get() as { value: string } | undefined;
  return row?.value ?? null;
}

const toCents = (n: number | null): number | null => (n === null ? null : Math.round(n * 100));

export function upsertAccounts(db: Db, itemId: string, accounts: PlaidAccount[], nowIso: string): void {
  const stmt = db.prepare(`
    INSERT INTO accounts (id, item_id, plaid_account_id, name, mask, type, subtype, balance_current_cents, balance_available_cents, balance_at)
    VALUES (@id, @itemId, @plaidAccountId, @name, @mask, @type, @subtype, @cur, @avail, @at)
    ON CONFLICT (plaid_account_id) DO UPDATE SET
      item_id = excluded.item_id, name = excluded.name, mask = excluded.mask, type = excluded.type, subtype = excluded.subtype,
      balance_current_cents = excluded.balance_current_cents, balance_available_cents = excluded.balance_available_cents,
      balance_at = excluded.balance_at,
      -- a placeholder from applyPages (never upserted, so no balance_at) becomes visible; owner-hidden accounts stay hidden
      hidden = CASE WHEN accounts.balance_at IS NULL AND accounts.name = 'Unknown account' THEN 0 ELSE accounts.hidden END`);
  for (const a of accounts) {
    stmt.run({ id: randomUUID(), itemId, plaidAccountId: a.accountId, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype,
      cur: toCents(a.currentBalance), avail: toCents(a.availableBalance), at: nowIso });
  }
  db.prepare(`UPDATE accounts SET balance_current_cents = NULL, balance_available_cents = NULL
    WHERE item_id = ? AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value = accounts.plaid_account_id)`)
    .run(itemId, JSON.stringify(accounts.map((a) => a.accountId)));
  // rows parked on a placeholder before Plaid said the account is an investment one; sync skips investment rows from here on
  db.prepare(`UPDATE transactions SET removed_at = ?, updated_at = ? WHERE source = 'plaid' AND removed_at IS NULL
    AND account_id IN (SELECT id FROM accounts WHERE item_id = ? AND type = 'investment')`).run(nowIso, nowIso, itemId);
}

export function applyPages(db: Db, pages: SyncPage[], opts: { itemId: string; cutoverDate: string | null; nowIso: string }): ApplyCounts {
  type Account = { id: string; plaid_account_id: string; type: string; cutover_date: string | null };
  const accounts = new Map((db.prepare('SELECT id, plaid_account_id, type, cutover_date FROM accounts WHERE plaid_account_id IS NOT NULL')
    .all() as Account[]).map((a) => [a.plaid_account_id, a]));
  const moveSplit = db.prepare('UPDATE split_lines SET transaction_id = ? WHERE transaction_id = ?');
  const moveLinks = [db.prepare('UPDATE iou_links SET payback_transaction_id = ? WHERE payback_transaction_id = ?'),
    db.prepare('UPDATE iou_links SET item_transaction_id = ? WHERE item_transaction_id = ?')];
  // Check for a competing receipt before moving either the items or their receipt.
  const moveItems = db.prepare('UPDATE receipt_items SET transaction_id = ? WHERE transaction_id = ? AND NOT EXISTS (SELECT 1 FROM receipts WHERE transaction_id = ?)');
  const moveReceipt = db.prepare('UPDATE receipts SET transaction_id = ? WHERE transaction_id = ? AND NOT EXISTS (SELECT 1 FROM receipts WHERE transaction_id = ?)');
  const moveInboxLink = db.prepare('UPDATE inbox_receipts SET linked_transaction_id = ? WHERE linked_transaction_id = ?');
  // a stub's deposit link follows to the posted row unless another stub already holds it; the pending side's link goes either way
  const moveStub = db.prepare('UPDATE pay_stub_deposits SET transaction_id = ? WHERE transaction_id = ? AND NOT EXISTS (SELECT 1 FROM pay_stub_deposits WHERE transaction_id = ?)');
  const dropStub = db.prepare('DELETE FROM pay_stub_deposits WHERE transaction_id = ?');
  const mappedCategory = db.prepare('SELECT category_id FROM plaid_category_map WHERE plaid_category = ?').pluck();
  const remembered = merchantMemory(db);
  const checkSuperseded = db.prepare("SELECT 1 FROM transactions WHERE source = 'plaid' AND pending_source_id = ?");
  const getRow = db.prepare<[string], {
    id: string; date: string; date_owner_set: number; category_id: string | null; category_owner_set: number; payee: string | null;
    payee_owner_set: number; notes: string | null; person_id: string | null; paid_by_person_id: string | null; repayment_dismissed: number;
    pending_source_id: string | null;
  }>(`SELECT id, date, date_owner_set, category_id, category_owner_set, payee, payee_owner_set, notes, person_id, paid_by_person_id, repayment_dismissed,
    pending_source_id FROM transactions WHERE source = 'plaid' AND source_id = ?`);
  const upsert = db.prepare(`
    INSERT INTO transactions (id, account_id, source, source_id, date, bank_date, authorized_date, amount_cents, bank_description, merchant_name,
      plaid_category, pending, pending_source_id, category_id, category_owner_set, payee, payee_owner_set, notes, person_id, repayment_dismissed, date_owner_set, created_at, updated_at)
    VALUES (@id, @accountId, 'plaid', @sourceId, @date, @bankDate, @authorizedDate, @amount, @desc, @merchant, @plaidCategory, @pending,
      @pendingSourceId, @categoryId, @ownerSet, @payee, @payeeOwnerSet, @notes, @personId, @dismissed, @dateOwnerSet, @now, @now)
    ON CONFLICT (source, source_id) DO UPDATE SET
      account_id = excluded.account_id, date = CASE WHEN transactions.date_owner_set = 1 THEN transactions.date ELSE excluded.date END, bank_date = excluded.bank_date,
      -- owner and bank agree: the row follows the bank again
      date_owner_set = CASE WHEN transactions.date = excluded.bank_date THEN 0 ELSE transactions.date_owner_set END,
      authorized_date = excluded.authorized_date,
      amount_cents = excluded.amount_cents, bank_description = excluded.bank_description, merchant_name = excluded.merchant_name,
      plaid_category = excluded.plaid_category, pending = excluded.pending,
      category_id = COALESCE(transactions.category_id, CASE WHEN transactions.category_owner_set = 0 THEN excluded.category_id END),
      pending_source_id = COALESCE(excluded.pending_source_id, transactions.pending_source_id),
      removed_at = NULL, updated_at = excluded.updated_at RETURNING id`).pluck();
  // owner edits on the pending row fill only what the owner has not set on the posted row
  const fillLate = db.prepare(`UPDATE transactions SET notes = COALESCE(notes, @notes),
    category_id = IIF(@classify, @categoryId, category_id), person_id = IIF(@classify, @personId, person_id), category_owner_set = category_owner_set | @classify,
    payee = IIF(@rename, @payee, payee), payee_owner_set = payee_owner_set | @rename,
    date_owner_set = date_owner_set | @keepDate, repayment_dismissed = repayment_dismissed | @dismissed WHERE id = @id`);
  const markRemoved = db.prepare("UPDATE transactions SET removed_at = ?, updated_at = ? WHERE source = 'plaid' AND source_id = ? AND removed_at IS NULL");

  const remove = (id: string) => markRemoved.run(opts.nowIso, opts.nowIso, id).changes;
  const counts: ApplyCounts = { added: 0, modified: 0, removed: 0 };
  const write = (t: PlaidTxn): boolean => {
    let account = accounts.get(t.accountId);
    const cutover = account?.cutover_date ?? opts.cutoverDate;
    if (cutover && t.date < cutover) {
      counts.removed += remove(t.transactionId);
      const pending = t.pendingTransactionId ?? getRow.get(t.transactionId)?.pending_source_id;
      if (pending) counts.removed += remove(pending);
      return false;
    }
    if (account?.type === 'investment') return false;
    if (t.pending && checkSuperseded.get(t.transactionId)) {
      remove(t.transactionId);
      return false;
    }
    if (!account) {
      // Keep transactions hidden until Plaid reports the account.
      account = { id: randomUUID(), plaid_account_id: t.accountId, type: 'other', cutover_date: null };
      db.prepare("INSERT INTO accounts (id, item_id, plaid_account_id, name, type, hidden) VALUES (?, ?, ?, 'Unknown account', 'other', 1)")
        .run(account.id, opts.itemId, t.accountId);
      accounts.set(t.accountId, account);
    }
    const pending = t.pendingTransactionId ? getRow.get(t.pendingTransactionId) : undefined;
    // A retry must not overwrite edits made on the posted row.
    const stored = getRow.get(t.transactionId);
    const carry = pending && !stored ? pending : undefined;
    const late = pending && stored && !stored.pending_source_id ? pending : undefined;
    const from = carry ?? late;
    // the upsert moves the date; fillLate marks it owner-set on a late learn
    const keepDate = from?.date_owner_set && !stored?.date_owner_set && from.date !== t.date;
    const learned = remembered(t.merchantName, t.name) ?? (t.category ? mappedCategory.get(t.category) : null) ?? null;
    const id = upsert.get({
      id: randomUUID(), accountId: account.id, sourceId: t.transactionId, date: keepDate ? from.date : t.date, bankDate: t.date, authorizedDate: t.authorizedDate,
      amount: plaidAmountToCents(t.amount), desc: t.name, merchant: t.merchantName, plaidCategory: t.category,
      pending: t.pending ? 1 : 0, pendingSourceId: t.pendingTransactionId, dateOwnerSet: keepDate ? 1 : 0,
      categoryId: carry?.category_id ?? (carry?.category_owner_set ? null : learned), ownerSet: carry?.category_owner_set ?? 0,
      payee: carry?.payee ?? null, payeeOwnerSet: carry?.payee_owner_set ?? 0, notes: carry?.notes ?? null,
      personId: carry?.person_id ?? null, dismissed: carry?.repayment_dismissed ?? 0, now: opts.nowIso,
    }) as string;
    if (t.pendingTransactionId) remove(t.pendingTransactionId);
    // person and category are one owner choice; split lines and IOU links go with it
    const classify = late && stored ? Number(late.category_owner_set > stored.category_owner_set && !(late.person_id && stored.paid_by_person_id)) : 0;
    if (late && stored) {
      fillLate.run({ id, notes: late.notes, classify, categoryId: late.category_id, personId: late.person_id, keepDate: Number(Boolean(keepDate)),
        rename: Number(late.payee_owner_set > stored.payee_owner_set), payee: late.payee, dismissed: late.repayment_dismissed });
    }
    if (from) {
      if (carry || classify) { moveSplit.run(id, from.id); for (const m of moveLinks) m.run(id, from.id); }
      moveItems.run(id, from.id, id);
      // the inbox entry stays with its photo: a receipt left on the retired row goes back to the inbox
      if (moveReceipt.run(id, from.id, id).changes) moveInboxLink.run(id, from.id);
    }
    // The posted row may learn its pending id in a later modification.
    if (pending) { moveStub.run(id, pending.id, id); dropStub.run(pending.id); }
    fitSplitToAmount(db, id, opts.nowIso);
    return true;
  };

  for (const p of pages) {
    for (const t of p.added) if (write(t)) counts.added += 1;
    for (const t of p.modified) if (write(t)) counts.modified += 1;
    for (const r of p.removed) counts.removed += remove(r.transactionId);
  }
  // Also repairs bills promoted before this pass existed; owner-renamed match text stays intact.
  const promoted = db.prepare(`SELECT m.id, m.match_text, p.id AS posted_id,
      t.merchant_name AS pending_merchant, t.bank_description AS pending_bank,
      COALESCE(p.merchant_name, p.bank_description) AS posted_name
    FROM recurring_manual m JOIN transactions t ON t.id = m.source_transaction_id AND t.source = 'plaid'
    JOIN transactions p ON p.source = 'plaid' AND p.pending_source_id = t.source_id AND p.pending = 0 AND p.removed_at IS NULL
    JOIN accounts a ON a.id = p.account_id WHERE a.item_id = ?`).all(opts.itemId) as
    { id: string; match_text: string; posted_id: string; pending_merchant: string | null; pending_bank: string; posted_name: string }[];
  const moveBill = db.prepare('UPDATE recurring_manual SET source_transaction_id = ?, match_text = ? WHERE id = ?');
  for (const r of promoted) moveBill.run(r.posted_id, [r.pending_merchant, r.pending_bank].some((n) => n && r.match_text === normalizeName(n))
    ? normalizeName(r.posted_name) || r.match_text : r.match_text, r.id);
  // new rows get their name, and history is backfilled on the first sync after deploy
  nameZellePayees(db, opts.nowIso);
  fillFromMemory(db, opts.nowIso);
  return counts;
}
