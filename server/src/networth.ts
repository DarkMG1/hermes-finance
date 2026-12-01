import type { NetWorthHistory, NetWorthQuery } from '@hermes/shared';
import type { Db } from './db.ts';
import { addDays } from './days.ts';
import { type AccountEstimate, loadAccountEstimate } from './backfill.ts';
import { liveNetWorthCents, NEGATIVE_TYPES } from './ledger.ts';

export { localDay } from './days.ts';

const pad = (n: number) => String(n).padStart(2, '0');

/** Records today's balances; an unavailable linked account contributes zero without losing its history. A later call overwrites. */
export function snapshotBalances(db: Db, day: string): void {
  db.prepare(`
    INSERT INTO balance_snapshots (account_id, date, balance_cents)
    SELECT id, ?, COALESCE(balance_current_cents, 0) FROM accounts
      WHERE balance_current_cents IS NOT NULL OR (item_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM balance_snapshots s WHERE s.account_id = accounts.id))
    ON CONFLICT (account_id, date) DO UPDATE SET balance_cents = excluded.balance_cents`).run(day);
}

export const MONTHS: Record<Exclude<NetWorthQuery['range'], 'all'>, number> = { '1m': 1, '3m': 3, '1y': 12 };

/** `day` minus `n` months, clamped to the last day of the target month (Mar 31 - 1 month = Feb 28). */
export function minusMonths(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) - n;
  const ty = Math.floor(total / 12);
  const tm = total % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return `${String(ty).padStart(4, '0')}-${pad(tm + 1)}-${pad(Math.min(d, last))}`;
}

const CARD_PAYMENT = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT';

/** Cents a card payment is counted twice (positive) or not at all (negative) on a day, by the bank's dates: the card and the checking
 *  account show it on different days. A card payment is a posted positive card row; its debit a payment-like posted row on a linked
 *  checking account (a transfer category, or uncategorized with Plaid's transfer-out or loan-payment category) of the opposite amount
 *  from 3 days before to 7 after, never a transfer whose money in landed on another linked account; each row pairs once. The card shows
 *  it from its date, or from the day it reached Hermes if later and the card's balance was tracked by then (an imported statement moves the
 *  balance then). A pair counts from the first effect to the second: card first, subtracted until the debit;
 *  checking first, added back until the card shows it. Unmatched card payment: 7 days from when the card shows it, only when the card was paid from a linked account
 *  in the previous 120 days. Unmatched debit Plaid calls a card payment: added back 7 days, only from an account that paid a card in the
 *  previous 120 days. */
export function inTransit(db: Db): (day: string) => number {
  // first seen counts only when the card's balance was already tracked then; days before its first snapshot are rebuilt from bank dates
  const payments = db.prepare(`SELECT t.account_id AS account, COALESCE(t.bank_date, t.date) AS date, t.amount_cents AS cents,
      CASE WHEN date(t.created_at, 'localtime') > (SELECT MIN(s.date) FROM balance_snapshots s WHERE s.account_id = t.account_id)
        THEN date(t.created_at, 'localtime') END AS seen
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE a.type = 'credit' AND a.hidden = 0 AND t.removed_at IS NULL AND t.pending = 0 AND t.amount_cents > 0 AND t.plaid_category = ?
    ORDER BY 2, t.id`).all(CARD_PAYMENT) as { account: string; date: string; seen: string | null; cents: number }[];
  const debits = db.prepare(`SELECT t.id, t.account_id AS account, COALESCE(t.bank_date, t.date) AS date, -t.amount_cents AS cents,
      t.plaid_category IS ? AND (c.id IS NULL OR c.is_transfer = 1) AS card
    FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
    WHERE a.type = 'depository' AND a.hidden = 0 AND a.item_id IS NOT NULL AND t.pending = 0 AND t.removed_at IS NULL AND t.amount_cents < 0
      AND (c.is_transfer = 1 OR (t.category_id IS NULL AND (t.plaid_category GLOB 'TRANSFER_OUT*' OR t.plaid_category GLOB 'LOAN_PAYMENTS*')))
      -- a transfer between the owner's own accounts: its money in landed on another linked account
      AND (t.plaid_category IS ? OR NOT EXISTS (SELECT 1 FROM transactions x JOIN accounts b ON b.id = x.account_id
        WHERE b.type = 'depository' AND b.hidden = 0 AND b.item_id IS NOT NULL AND b.id != t.account_id AND x.pending = 0 AND x.removed_at IS NULL
          AND x.amount_cents = -t.amount_cents AND ABS(julianday(COALESCE(x.bank_date, x.date)) - julianday(COALESCE(t.bank_date, t.date))) <= 3))
    ORDER BY t.id`).all(CARD_PAYMENT, CARD_PAYMENT) as { id: string; account: string; date: string; cents: number; card: number }[];
  const claimed = new Set<string>();
  const paid = new Map<string, string[]>();
  const record = (account: string, date: string) => paid.set(account, [...(paid.get(account) ?? []), date]);
  const before = (account: string, date: string) => (paid.get(account) ?? []).some((d) => d < date && d >= addDays(date, -120));
  const gap = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b));
  const pairs = payments.map((p) => {
    const debit = debits.filter((d) => d.cents === p.cents && !claimed.has(d.id) && d.date >= addDays(p.date, -3) && d.date <= addDays(p.date, 7))
      .sort((a, b) => b.card - a.card || gap(a.date, p.date) - gap(b.date, p.date))[0];
    if (debit) {
      claimed.add(debit.id);
      record(p.account, p.date);
      record(debit.account, debit.date);
    }
    return { p, from: p.seen && p.seen > p.date ? p.seen : p.date, debit };
  });
  const spans = [
    ...pairs.map(({ p, from, debit }) => (!debit ? { from, to: before(p.account, p.date) ? addDays(from, 7) : from, cents: p.cents }
      : from <= debit.date ? { from, to: debit.date, cents: p.cents } : { from: debit.date, to: from, cents: -p.cents })),
    ...debits.filter((d) => d.card && !claimed.has(d.id) && before(d.account, d.date)).map((d) => ({ from: d.date, to: addDays(d.date, 7), cents: -d.cents })),
  ];
  return (day) => spans.reduce((sum, s) => (s.from <= day && day < s.to ? sum + s.cents : sum), 0);
}

/** Rebuilt from transactions before their first snapshot; every other type holds flat at it. */
const REBUILT_TYPES = ['depository', 'credit', 'loan'];

type NetWorthFilter = { type?: string; accountIds?: string[] };

export function getNetWorth(db: Db, range: NetWorthQuery['range'], today: string, filter: NetWorthFilter = {}): NetWorthHistory {
  const type = filter.type ?? null;
  const ids = filter.accountIds;
  const idClause = ids ? `AND a.id IN (${ids.map(() => '?').join(', ')})` : '';
  const idArgs = ids ?? [];
  const snaps = db.prepare(`
    SELECT s.account_id AS accountId, s.date, s.balance_cents AS cents, a.type FROM balance_snapshots s
    JOIN accounts a ON a.id = s.account_id WHERE a.hidden = 0 AND s.date <= ? AND (? IS NULL OR a.type = ?) ${idClause} ORDER BY s.date`).all(today, type, type, ...idArgs) as
    { accountId: string; date: string; cents: number; type: string }[];
  // only the unfiltered total: a type or account filter shows those accounts' own balances
  const transit = type || ids ? () => 0 : inTransit(db);
  const first = snaps[0];
  if (!first) return { points: [], currentCents: liveNetWorthCents(db, type, ids) - transit(today), changeCents: 0, estimatedThrough: null };
  const signed = (s: { cents: number; type: string }) => (NEGATIVE_TYPES.has(s.type) ? -s.cents : s.cents);
  // each account's first snapshot (S) anchors its estimate for every earlier day
  const anchors = new Map<string, string>();
  const latest = new Map<string, number>();
  for (const s of snaps) {
    if (anchors.has(s.accountId)) continue;
    anchors.set(s.accountId, s.date);
    latest.set(s.accountId, signed(s));
  }
  // investment accounts: estimated from investment transactions and prices before their first snapshot
  const estimates = new Map<string, AccountEstimate>();
  const seen = new Set<string>();
  for (const s of snaps) {
    if (s.type !== 'investment' || seen.has(s.accountId)) continue;
    seen.add(s.accountId);
    const est = loadAccountEstimate(db, s.accountId);
    if (est) estimates.set(s.accountId, est);
  }
  // counted transactions per account and day, up to and including S; v(d) = v(S) - (moves in (d, S])
  const moves = db.prepare(`
    SELECT t.account_id AS accountId, t.date, SUM(t.amount_cents) AS cents FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    WHERE a.hidden = 0 AND a.type IN (${REBUILT_TYPES.map(() => '?').join(', ')}) AND (? IS NULL OR a.type = ?) ${idClause} AND t.pending = 0 AND t.removed_at IS NULL
      AND t.date <= (SELECT MIN(s.date) FROM balance_snapshots s WHERE s.account_id = t.account_id AND s.date <= ?)
    GROUP BY t.account_id, t.date ORDER BY t.date`).all(...REBUILT_TYPES, type, type, ...idArgs, today) as { accountId: string; date: string; cents: number }[];
  // start every account at its balance before anything recorded, then add each day's moves walking forward
  for (const m of moves) latest.set(m.accountId, latest.get(m.accountId)! - m.cents);
  const lastAnchor = [...anchors.values()].reduce((a, b) => (b > a ? b : a));
  const earliest = [...estimates.values()].reduce((e, est) => (est.earliest < e ? est.earliest : e),
    moves[0] && moves[0].date < first.date ? moves[0].date : first.date);
  const wanted = range === 'all' ? earliest : minusMonths(today, MONTHS[range]);
  const start = wanted > earliest ? wanted : earliest;
  const points: NetWorthHistory['points'] = [];
  let estimatedThrough: string | null = null;
  let excluded: NetWorthHistory['excluded'];
  let i = 0;
  let j = 0;
  for (let day = earliest; day <= today; day = addDays(day, 1)) {
    for (; j < moves.length && moves[j]!.date <= day; j += 1) {
      const m = moves[j]!;
      latest.set(m.accountId, latest.get(m.accountId)! + m.cents);
    }
    // on and after S the real snapshot wins
    for (; i < snaps.length && snaps[i]!.date <= day; i += 1) latest.set(snaps[i]!.accountId, signed(snaps[i]!));
    let positions = 0;
    for (const [accountId, est] of estimates) if (day < anchors.get(accountId)!) {
      const value = est.valueOn(day);
      latest.set(accountId, value.totalCents);
      positions += value.excluded.size;
    }
    if (day < start) continue;
    points.push({ date: day, netWorthCents: [...latest.values()].reduce((a, b) => a + b, 0) - transit(day) });
    if (day < lastAnchor) estimatedThrough = day;
    if (positions > 0) excluded = { through: day, positions };
  }
  const last = points[points.length - 1]!;
  return { points, currentCents: last.netWorthCents, changeCents: last.netWorthCents - points[0]!.netWorthCents, estimatedThrough,
    ...(excluded ? { excluded } : {}) };
}
