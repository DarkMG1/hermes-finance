import type { NetWorthHistory, NetWorthQuery } from '@hermes/shared';
import type { Db } from './db.ts';
import { addDays } from './days.ts';
import { type AccountEstimate, loadAccountEstimate, PRICED_TYPES } from './backfill.ts';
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

const BANK_DATE = 'COALESCE(t.bank_date, t.date)';
const SEEN = "date(t.created_at, 'localtime')";
// Only accounts in the series by then; f.first is the first snapshot the rebuild in getNetWorth anchors on.
const TRACKED = 'JOIN (SELECT account_id, MIN(date) AS first FROM balance_snapshots WHERE date <= @today GROUP BY account_id) f ON f.account_id = t.account_id';
const ROW = `t.id, t.account_id AS account, ${BANK_DATE} AS date, ${BANK_DATE} <= f.first AS rebuilt, COALESCE(c.is_transfer, 0) AS transfer,
  CASE WHEN ${BANK_DATE} > f.first AND ${SEEN} > ${BANK_DATE} AND NOT (t.source = 'plaid' AND EXISTS (SELECT 1 FROM transactions r
      WHERE r.account_id = t.account_id AND r.amount_cents = t.amount_cents AND r.removed_at IS NOT NULL AND r.pending = 0 AND r.created_at < t.created_at
        AND COALESCE(r.bank_date, r.date) = ${BANK_DATE})) THEN ${SEEN}
    ELSE ${BANK_DATE} END AS effect`;
type Row = { id: string; account: string; date: string; rebuilt: number; transfer: number; effect: string; cents: number; card: number; deposit?: number; loan?: number };

/** Cents a card payment or a transfer to an investment account is counted twice (positive) or not at all (negative) on a day, because
 *  the two accounts show it on different days. Only accounts with a balance snapshot on or before `today` count. Every date is the bank's (`bank_date`, else
 *  `date`). Pending and removed rows never count.
 *
 *  A card payment is a positive row on a visible card. It is labelled when Plaid calls it a card payment. It also counts, unlabelled,
 *  when it sits in a transfer category, or has no category and Plaid calls it a transfer in. A refund keeps its merchant category and is
 *  never a payment.
 *  A debit is a negative row on a visible linked checking account in a transfer category, or with no category and Plaid's transfer-out
 *  or loan-payment category. It is labelled when Plaid calls it a card payment. Money in of the same amount on another linked account
 *  within 3 days marks a transfer between the owner's accounts: each such row takes one unlabelled debit out, assigned the same way
 *  as below (closest dates first, the lower id of two equally close, as many as can each have one).
 *
 *  A payment and a debit may pair when the amounts are opposite and the debit is dated from 3 days before to 7 days after the payment.
 *  One of the two must be labelled, unless both sit in a transfer category and at least one is dated on or before its account's first
 *  snapshot (old imported history has no labels). The allowed pairs are taken closest dates first, a labelled row winning a tie, and
 *  each row pairs once. A payment left without a debit then takes a paired one whenever the payments in its way can move along to
 *  other debits, so a payment stays unpaired only when no assignment can include it.
 *
 *  Each row has one effect day. A row dated on or before its account's first snapshot counts on its date, where the rebuild puts it.
 *  A later row counts on the local day it reached Hermes when that is after its date, because the snapshot moved then. The exception is
 *  a bank-feed row the bank removed and added again (a removed posted row on the same account with the same amount and date that reached
 *  Hermes before it): it counts on its date.
 *
 *  A pair counts from the earlier effect day to the later. Card first: subtracted until the debit's day. Checking first: added back
 *  until the card's day. Unpaired rows count only when labelled. A card payment is subtracted for 7 days from its effect day, and only
 *  when that card was paid from a linked account in the 120 days before its date. A debit is added back from its effect day until 7
 *  days after its date, and only when that account paid a card in the 120 days before its date.
 *
 *  A deposit is money the bank feed (not an imported broker report) shows arriving in a visible investment account: a negative
 *  `transfer` row, or a negative `cash` row with subtype `deposit` or `contribution`, with no security or a cash security; or a `buy`
 *  whose subtype contains "contribution", of a security the rebuild has a price for by that day (bought with money from outside the
 *  account). It counts only while that account's value is rebuilt from these rows: dated on or before both the account's first snapshot
 *  and its first holdings sync, which held something. Its effect day is its date. A deposit and a debit of the same amount may pair
 *  when the debit is dated from 7 days before the deposit up to its date and the bank does not call it a loan or card payment; neither
 *  needs a label. Card payments are assigned first; deposits are then assigned, the same way, among the debits no card payment took,
 *  so a deposit never displaces a card pair. A pair is added back from the debit's
 *  effect day until the deposit's (subtracted when the debit reached Hermes after the deposit's date). A deposit or a debit left
 *  unpaired this way is never held, and a pair with a deposit is not a card payment for the 120-day rule. */
export function inTransit(db: Db, today: string): (day: string) => number {
  const payments = db.prepare(`SELECT ${ROW}, t.amount_cents AS cents, t.plaid_category IS @card AS card
    FROM transactions t JOIN accounts a ON a.id = t.account_id ${TRACKED} LEFT JOIN categories c ON c.id = t.category_id
    WHERE a.type = 'credit' AND a.hidden = 0 AND t.removed_at IS NULL AND t.pending = 0 AND t.amount_cents > 0
      AND (t.plaid_category IS @card OR c.is_transfer = 1 OR (t.category_id IS NULL AND t.plaid_category GLOB 'TRANSFER_IN*'))
    ORDER BY date, t.id`).all({ card: CARD_PAYMENT, today }) as Row[];
  const out = db.prepare(`SELECT ${ROW}, -t.amount_cents AS cents, t.plaid_category IS @card AS card, COALESCE(t.plaid_category GLOB 'LOAN_PAYMENTS*', 0) AS loan
    FROM transactions t JOIN accounts a ON a.id = t.account_id ${TRACKED} LEFT JOIN categories c ON c.id = t.category_id
    WHERE a.type = 'depository' AND a.hidden = 0 AND a.item_id IS NOT NULL AND t.pending = 0 AND t.removed_at IS NULL AND t.amount_cents < 0
      AND (c.is_transfer = 1 OR (t.category_id IS NULL AND (t.plaid_category GLOB 'TRANSFER_OUT*' OR t.plaid_category GLOB 'LOAN_PAYMENTS*')))
    ORDER BY t.id`).all({ card: CARD_PAYMENT, today }) as Row[];
  const gap = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b));
  /** Gives each of `from` one of `rows` of its amount, dated within [-before, +after] days of it and `ok`: closest dates first, then
   *  `tie`, then the order of `rows`. A row left without one then takes a taken one whenever its holder can move along to another
   *  (augmenting path), so one stays without only when no assignment can include it. */
  const assign = <T extends { date: string; cents: number }>(from: T[], rows: Row[], before: number, after: number, ok: (p: T, d: Row) => unknown,
    tie: (a: { p: T; d: Row }, b: { p: T; d: Row }) => number = () => 0) => {
    const byCents = Map.groupBy(rows, (d) => d.cents);
    const allowed = from.flatMap((p) => {
      const lo = addDays(p.date, -before);
      const hi = addDays(p.date, after);
      return (byCents.get(p.cents) ?? []).filter((d) => d.date >= lo && d.date <= hi && ok(p, d)).map((d) => ({ p, d, gap: gap(p.date, d.date) }));
    }).sort((a, b) => a.gap - b.gap || tie(a, b));
    const got = new Map<T, Row>();
    const owner = new Map<Row, T>();
    const link = (p: T, d: Row) => { got.set(p, d); owner.set(d, p); };
    for (const { p, d } of allowed) if (!got.has(p) && !owner.has(d)) link(p, d);
    const options = Map.groupBy(allowed, (x) => x.p);
    const take = (p: T, seen: Set<Row>): boolean => (options.get(p) ?? []).some(({ d }) => {
      if (seen.has(d)) return false;
      seen.add(d);
      const other = owner.get(d);
      if (other && !take(other, seen)) return false;
      link(p, d);
      return true;
    });
    for (const p of from) if (!got.has(p)) take(p, new Set());
    return { got, owner };
  };
  // a transfer between the owner's own accounts: each money-in row on another linked account takes one unlabelled debit out
  const landed = db.prepare(`SELECT t.account_id AS account, ${BANK_DATE} AS date, t.amount_cents AS cents FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE a.type = 'depository' AND a.hidden = 0 AND a.item_id IS NOT NULL AND t.pending = 0 AND t.removed_at IS NULL AND t.amount_cents > 0
    ORDER BY t.id`).all() as { account: string; date: string; cents: number }[];
  const moved = assign(landed, out, 3, 3, (x, d) => !d.card && d.account !== x.account).owner;
  const debits = out.filter((d) => !moved.has(d));
  // the same rows loadAccountEstimate moves the account's value on: cash in, or a contribution's buy of a priced security
  const deposits = db.prepare(`SELECT t.id, t.account_id AS account, t.date, 1 AS rebuilt, 0 AS transfer, t.date AS effect, ABS(t.amount_cents) AS cents, 0 AS card, 1 AS deposit
    FROM investment_transactions t JOIN accounts a ON a.id = t.account_id ${TRACKED}
    JOIN (SELECT account_id, anchor FROM (SELECT account_id, MIN(date) AS anchor FROM holding_syncs GROUP BY account_id) m
      WHERE EXISTS (SELECT 1 FROM holding_snapshots s WHERE s.account_id = m.account_id AND s.date = m.anchor)) h ON h.account_id = t.account_id
    LEFT JOIN securities s ON s.id = t.security_id
    WHERE a.type = 'investment' AND a.hidden = 0 AND t.source IS NULL AND t.date <= f.first AND t.date <= h.anchor
      AND CASE WHEN t.security_id IS NULL OR s.is_cash = 1 OR s.type = 'cash'
        THEN t.amount_cents < 0 AND (t.type = 'transfer' OR (t.type = 'cash' AND t.subtype IN ('deposit', 'contribution')))
        ELSE t.type = 'buy' AND t.subtype LIKE '%contribution%' AND s.type IN (${PRICED_TYPES.map((x) => `'${x}'`).join(', ')})
          AND EXISTS (SELECT 1 FROM security_prices p WHERE p.ticker = UPPER(s.ticker) AND p.date <= t.date) END
    ORDER BY t.date, t.id`).all({ today }) as Row[];
  // card payments choose first; a deposit takes only a debit none of them took
  const { got, owner } = assign(payments, debits, 3, 7, (p, d) => p.card || d.card || ((p.rebuilt || d.rebuilt) && p.transfer && d.transfer),
    (a, b) => b.p.card + b.d.card - a.p.card - a.d.card);
  const funded = assign(deposits, debits.filter((d) => !owner.has(d)), 7, 0, (_, d) => !d.loan).got;
  const pairs = [...payments, ...deposits].map((p) => ({ p, debit: got.get(p) ?? funded.get(p) }));
  const paid = new Map<string, string[]>();
  for (const { p, debit } of pairs) for (const r of debit && !p.deposit ? [p, debit] : []) paid.set(r.account, [...(paid.get(r.account) ?? []), r.date]);
  const before = (r: Row) => (paid.get(r.account) ?? []).some((d) => d < r.date && d >= addDays(r.date, -120));
  const spans = [
    ...pairs.map(({ p, debit }) => (!debit ? { from: p.effect, to: p.card && before(p) ? addDays(p.effect, 7) : p.effect, cents: p.cents }
      : p.effect <= debit.effect ? { from: p.effect, to: debit.effect, cents: p.cents } : { from: debit.effect, to: p.effect, cents: -p.cents })),
    ...debits.filter((d) => d.card && !owner.has(d) && before(d)).map((d) => ({ from: d.effect, to: addDays(d.date, 7), cents: -d.cents })),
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
  const transit = type || ids ? () => 0 : inTransit(db, today);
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
  // counted transactions per account and bank day, up to and including S; v(d) = v(S) - (moves in (d, S])
  const moves = db.prepare(`
    SELECT t.account_id AS accountId, ${BANK_DATE} AS date, SUM(t.amount_cents) AS cents FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    WHERE a.hidden = 0 AND a.type IN (${REBUILT_TYPES.map(() => '?').join(', ')}) AND (? IS NULL OR a.type = ?) ${idClause} AND t.pending = 0 AND t.removed_at IS NULL
      AND ${BANK_DATE} <= (SELECT MIN(s.date) FROM balance_snapshots s WHERE s.account_id = t.account_id AND s.date <= ?)
    GROUP BY t.account_id, 2 ORDER BY 2`).all(...REBUILT_TYPES, type, type, ...idArgs, today) as { accountId: string; date: string; cents: number }[];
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
