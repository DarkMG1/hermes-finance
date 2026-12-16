import type { Reconcile, ReconcileMonths, Transaction } from '@hermes/shared';
import type { Db } from './db.ts';
import { localDay, periodRange } from './days.ts';
import { memberships } from './recurring.ts';
import { ApiError } from './errors.ts';
import { getTransaction, lookups, rowToTransaction, TXN_COLS, type TxnRow } from './ledger.ts';

// Money out the owner should look at once a month, including their share of what someone else paid. Over alias `t` (transactions).
export const NEEDS_RECONCILE = `(
  t.removed_at IS NULL AND t.pending = 0 AND t.amount_cents < 0
  AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = t.account_id AND a.type = 'investment')
  AND (CASE
    WHEN EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = t.id)
      THEN EXISTS (SELECT 1 FROM split_lines sl LEFT JOIN categories c ON c.id = sl.category_id
                    WHERE sl.transaction_id = t.id AND (c.id IS NULL OR (c.is_transfer = 0 AND c.is_income = 0)))
    -- paying a person (a roommate) is money that left: it counts whatever Plaid called it
    WHEN t.person_id IS NOT NULL THEN 1
    WHEN t.category_id IS NOT NULL
      THEN EXISTS (SELECT 1 FROM categories c WHERE c.id = t.category_id AND c.is_transfer = 0 AND c.is_income = 0)
    ELSE t.plaid_category IS NULL OR NOT (t.plaid_category GLOB 'INCOME*' OR t.plaid_category GLOB 'TRANSFER_IN*'
      OR t.plaid_category GLOB 'TRANSFER_OUT*' OR t.plaid_category = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT')
  END))`;

// marked, and the bank hasn't changed the amount since
export const OPEN = '(t.reconciled_at IS NULL OR t.reconciled_cents != t.amount_cents)';

export function getReconcile(db: Db, month: string, today: string): Reconcile {
  const { from, toExclusive } = periodRange({ period: 'month', date: month });
  const scope = `FROM transactions t WHERE t.date >= ? AND t.date < ? AND ${NEEDS_RECONCILE}`;
  const total = db.prepare(`SELECT COUNT(*) ${scope}`).pluck().get(from, toExclusive) as number;
  const rows = db.prepare(`SELECT ${TXN_COLS} ${scope} AND ${OPEN}
    ORDER BY t.date, t.created_at, t.rowid`).all(from, toExclusive) as TxnRow[];
  const l = lookups(db, rows, memberships(db, today));
  return { month, total, open: rows.length, transactions: rows.map((r) => rowToTransaction(r, l)) };
}

export function reconcileMonths(db: Db): ReconcileMonths {
  const months = db.prepare(`SELECT substr(t.date, 1, 7) AS month, COUNT(*) AS open FROM transactions t WHERE ${NEEDS_RECONCILE} AND ${OPEN}
    GROUP BY month ORDER BY month`).all() as { month: string; open: number }[];
  return { months };
}

/** The oldest finished month (before `month`) with open rows: what Home's card shows. The current month never nags. */
export function oldestOpenBefore(db: Db, month: string): { month: string; open: number } | null {
  return reconcileMonths(db).months.find((m) => m.month < month) ?? null;
}

/** The owner moved a row into another month by hand: if every other counted row there is already reconciled, so is this one. */
export function reconcileIfMovedIntoClosedMonth(db: Db, id: string, oldDate: string, newDate: string, nowIso: string): void {
  const month = newDate.slice(0, 7);
  if (oldDate.slice(0, 7) === month) return;
  const { from, toExclusive } = periodRange({ period: 'month', date: month });
  const open = db.prepare(`SELECT SUM(${OPEN}) FROM transactions t
    WHERE t.date >= ? AND t.date < ? AND t.id != ? AND ${NEEDS_RECONCILE}`)
    .pluck().get(from, toExclusive, id);
  if (open !== 0) return; // SUM is null in an empty month.
  db.prepare(`UPDATE transactions AS t SET reconciled_at = ?, reconciled_cents = amount_cents WHERE t.id = ? AND ${NEEDS_RECONCILE}`)
    .run(nowIso, id);
}

export function setReconciled(db: Db, id: string, reconciled: boolean, nowIso: string, amountCents?: number): Transaction {
  // the amount check sits in the UPDATE so check and write are one step
  const { changes } = db.prepare(`UPDATE transactions SET reconciled_at = @at, reconciled_cents = CASE WHEN @at IS NOT NULL THEN amount_cents END
    WHERE id = @id AND removed_at IS NULL AND (@seen IS NULL OR amount_cents = @seen)`)
    .run({ id, at: reconciled ? nowIso : null, seen: reconciled ? amountCents ?? null : null });
  const txn = getTransaction(db, id, localDay(new Date(nowIso)));
  if (!txn) throw new ApiError(404, 'NOT_FOUND', 'transaction not found');
  if (!changes) throw new ApiError(409, 'AMOUNT_CHANGED', 'the amount changed since you looked');
  return txn;
}
