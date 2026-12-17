import type { Lot as SharedLot, Sale, TaxLots, UnresolvedShares as Unresolved } from '@hermes/shared';
import { holdingKey } from '../backfill.ts';
import type { Db } from '../db.ts';
import { addDays } from '../days.ts';
import { days } from './schedule.ts';

export type { Sale, Unresolved };
export type LotMethod = TaxLots['methods'][string];
export type Lot = Omit<SharedLot, 'entryId'>;
/** A lot as the calculator sees it: `boughtOn` is the raw buy (or entered) date, before any wash-sale tacking (null: unverified); `base` the
 *  buy or entered lot it was split from; `replaced` marks shares already used as some loss's wash-sale replacement. */
export type HeldLot = SharedLot & { boughtOn: string | null; base: string; replaced: boolean };

/** Fewer shares than this are float leftovers of fractional lots, not a holding. */
export const DUST = 1e-6;
/** A broker report rounds shares to 4 decimals: a position this close to its holding adds up. */
export const TOLERANCE = 1e-4;
const SHARE_SCALE = 1e9;
const units = (quantity: number) => Math.round(quantity * SHARE_SCALE);
const difference = (a: number, b: number) => (units(a) - units(b)) / SHARE_SCALE;
function proportionalCents(cents: number, part: number, total: number) {
  const product = BigInt(cents) * BigInt(part);
  const divisor = BigInt(total);
  // BigInt division truncates, and half-cent ties round toward positive infinity even for fees.
  const offset = product < 0n ? (1n - divisor) / 2n : divisor / 2n;
  return Number((product + offset) / divisor);
}
/** Split ratios a report's rounded added shares are snapped to: n/m with n, m ≤ 20. */
const SPLIT_TERMS = Array.from({ length: 20 }, (_, i) => i + 1);
const RATIOS = SPLIT_TERMS.flatMap((n) => SPLIT_TERMS.map((m) => n / m));
/** Plaid's tax-advantaged investment subtypes: sales there aren't taxable, but their buys still wash a taxable loss. */
export const SHELTERED = new Set(['401a', '401k', '403b', '457b', '529', 'education savings account', 'health reimbursement arrangement', 'hsa', 'ira', 'keogh',
  'lif', 'lira', 'lrif', 'lrsp', 'non-taxable brokerage account', 'pension', 'prif', 'profit sharing plan', 'qshr', 'rdsp', 'resp', 'retirement', 'rlif',
  'roth', 'roth 401k', 'rrif', 'rrsp', 'sarsep', 'sep ira', 'simple ira', 'sipp', 'tfsa', 'thrift savings plan']);

/** `order` is the date FIFO goes by (the buy date, before any wash-sale tacking); `since` is when the lot can be sold (an entered or
 *  unverified lot is there from the start); `replaced` marks shares already used as some loss's wash-sale replacement. */
type Work = Lot & { order: string; since: string; key: string; sheltered: boolean; replaced: boolean; base: string };
type Row = { id: string; accountId: string; securityId: string; date: string; type: string; subtype: string | null; quantity: number; amountCents: number; imported: number };
type Entry = Omit<Lot, 'ticker' | 'status'> & { acquiredOn: string; receivedId: string | null };

/** Held more than one year: bought on D, long-term from D + 1 year + 1 day. */
export const termOf = (acquiredOn: string | null, sold: string): Sale['term'] =>
  acquiredOn === null ? 'unknown' : sold > `${Number(acquiredOn.slice(0, 4)) + 1}${acquiredOn.slice(4)}` ? 'long' : 'short';
/** The first day termOf calls a sale long-term (Feb 29 has no anniversary: Mar 1). */
export const longTermOn = (acquiredOn: string) =>
  acquiredOn.slice(5) === '02-29' ? `${Number(acquiredOn.slice(0, 4)) + 1}-03-01` : addDays(`${Number(acquiredOn.slice(0, 4)) + 1}${acquiredOn.slice(4)}`, 1);

/** Unverified lots go first in every method: their date and cost are unknown, so any sale may be touching them. */
const byMethod = <T extends Lot>(match: 'fifo' | 'hifo', order: (l: T) => string) => (a: T, b: T) =>
  Number(b.status === 'unverified') - Number(a.status === 'unverified')
  || (match === 'hifo' ? b.costCents / b.quantity - a.costCents / a.quantity : 0)
  || order(a).localeCompare(order(b));
/** Past sales under "specific" lots are matched highest cost first, the way a broker harvesting losses picks them. */
const matchOf = (method: LotMethod) => (method === 'fifo' ? 'fifo' : 'hifo');

/** Takes q shares off a lot with cost in proportion; a remainder under DUST goes with them so no dust lot is left. */
function take(lot: { quantity: number; costCents: number }, q: number, original = lot): { quantity: number; costCents: number } {
  if (lot.quantity - q < DUST) {
    const all = { quantity: lot.quantity, costCents: lot.costCents };
    lot.quantity = 0;
    lot.costCents = 0;
    return all;
  }
  const sold = units(original.quantity) - units(lot.quantity) + units(q);
  const costCents = proportionalCents(original.costCents, sold, units(original.quantity)) - (original.costCents - lot.costCents);
  lot.quantity = difference(lot.quantity, q);
  lot.costCents -= costCents;
  return { quantity: q, costCents };
}

const pair = (accountId: string, securityId: string) => `${accountId}\u0000${securityId}`;

export function load(db: Db, asOf: string) {
  const secs = new Map((db.prepare('SELECT id, ticker, type, is_cash AS isCash FROM securities').all() as { id: string; ticker: string | null; type: string | null; isCash: number }[])
    .map((s) => [s.id, s]));
  const isCash = (id: string) => secs.get(id)?.isCash === 1 || secs.get(id)?.type === 'cash';
  const tickerOf = (id: string) => secs.get(id)?.ticker ?? null;

  // shortcut: Plaid's split rows are skipped (their quantities are unverified), so a split's new shares land in the unverified lot. An imported
  // split (type 'split') adds its quantity, or removes it when reversed; an imported "received" row brings shares of unknown cost. Within one
  // day splits go first: that day's trades are in post-split shares.
  const rows = (db.prepare(`SELECT t.id, t.account_id AS accountId, t.security_id AS securityId, t.date, t.subtype, t.quantity, t.amount_cents AS amountCents,
      CASE WHEN t.type = 'transfer' AND t.quantity > 0 THEN 'received' ELSE t.type END AS type, t.source IS NOT NULL AS imported
    FROM investment_transactions t JOIN accounts a ON a.id = t.account_id
    WHERE a.type = 'investment' AND t.security_id IS NOT NULL AND t.date <= ?
      AND ((t.type = 'buy' AND t.quantity > 0) OR (t.type = 'sell' AND t.quantity < 0) OR (t.type = 'transfer' AND (t.quantity < 0 OR t.source IS NOT NULL)) OR t.type = 'split')
    ORDER BY t.date, t.type = 'split' DESC, t.type, t.id`).all(asOf) as Row[])
    .filter((r) => !isCash(r.securityId) && !(r.subtype ?? '').toLowerCase().includes('split'));
  const holdings = (db.prepare(`SELECT h.account_id AS accountId, h.security_id AS securityId, h.quantity, h.cost_basis_cents AS basisCents
    FROM holdings h JOIN accounts a ON a.id = h.account_id WHERE a.type = 'investment'`).all() as { accountId: string; securityId: string; quantity: number; basisCents: number | null }[])
    .filter((h) => !isCash(h.securityId));
  const all = db.prepare(`SELECT e.id, e.account_id AS accountId, e.security_id AS securityId, e.acquired_on AS acquiredOn, e.quantity, e.cost_cents AS costCents,
      e.received_id AS receivedId
    FROM lot_entries e JOIN accounts a ON a.id = e.account_id WHERE a.type = 'investment' ORDER BY e.acquired_on, e.id`).all() as Entry[];

  // an entered lot for a received row's shares fills that row (one entered without the link but for the same shares counts as linked, oldest
  // first, so they never show twice); any other fills the shares held before the history
  const received = new Map(rows.filter((r) => r.type === 'received').map((r) => [r.id, r]));
  const linked = (e: Entry) => {
    const r = e.receivedId ? received.get(e.receivedId) : undefined;
    return r?.accountId === e.accountId && r.securityId === e.securityId ? r : undefined;
  };
  const claimed = new Set(all.map((e) => linked(e)?.id));
  const implied = new Map<string, Row>();
  for (const r of received.values()) {
    const e = !claimed.has(r.id) && all.find((x) => !x.receivedId && !implied.has(x.id) && x.accountId === r.accountId && x.securityId === r.securityId
      && Math.abs(difference(x.quantity, r.quantity)) < TOLERANCE);
    if (e) implied.set(e.id, r);
  }
  const slot = (e: Entry) => linked(e) ?? implied.get(e.id);
  // shares held before the history = holding − the history's net (buys and received shares add, sells and transfers out remove, splits change)
  const net = (withImported: boolean) => {
    const m = new Map<string, number>(holdings.map((h) => [pair(h.accountId, h.securityId), h.quantity]));
    for (const r of rows) if (withImported || !r.imported) {
      const key = pair(r.accountId, r.securityId);
      m.set(key, difference(m.get(key) ?? 0, r.quantity));
    }
    return m;
  };
  /** Entered lots fill those shares oldest first; one that no longer fits (the holding shrank) stays unverified so no sale plans on it. */
  const fill = (start: Map<string, number>, list: Entry[]) => {
    const left = new Map([...start, ...[...received].map(([id, r]) => [id, r.quantity] as const)]);
    const fits = new Set<string>();
    for (const e of list) {
      const r = slot(e);
      const k = r?.id ?? pair(e.accountId, e.securityId);
      const rest = difference(left.get(k) ?? 0, e.quantity);
      if (rest > -(r ? TOLERANCE : DUST)) fits.add(e.id);
      left.set(k, rest);
    }
    return { fits, left };
  };
  const full = net(true);
  const { fits: first, left: initial } = fill(full, all);
  const matched = new Map<string, Entry>();
  for (const e of all) {
    const r = slot(e);
    if (r && first.has(e.id) && Math.abs(initial.get(r.id)!) < TOLERANCE) matched.set(r.id, e);
  }
  // Rounding across matched receipts can exceed the position tolerance even when the entered shares add up.
  const byPosition = Map.groupBy(matched, ([, e]) => pair(e.accountId, e.securityId));
  const receiptBalance = (key: string, offset: number) => {
    const netGap = (byPosition.get(key) ?? []).reduce((sum, [id]) => sum + units(initial.get(id)!), units(offset));
    // Opposite signs put the holding between the reported and entered totals.
    return { netGap, reconcile: offset * netGap < 0 || Math.abs(offset) < TOLERANCE || Math.abs(netGap) < units(TOLERANCE) };
  };
  const mismatched = new Set([...full].filter(([p, q]) => q <= -TOLERANCE && !receiptBalance(p, q).reconcile).map(([p]) => p));
  // an entered lot that fits without the imported rows and not with them is explained by them: set aside (never deleted) while they're there,
  // as far as imported purchases account for its shares and the position adds up
  const own = all.filter((e) => !slot(e));
  const bare = fill(net(false), own).fits;
  const bought = new Map<string, number>();
  for (const r of rows) if (r.imported && r.type === 'buy') bought.set(pair(r.accountId, r.securityId), (bought.get(pair(r.accountId, r.securityId)) ?? 0) + r.quantity);
  const superseded = own.filter((e) => {
    const p = pair(e.accountId, e.securityId);
    if (!bare.has(e.id) || first.has(e.id) || mismatched.has(p) || (bought.get(p) ?? 0) - e.quantity < -DUST) return false;
    bought.set(p, bought.get(p)! - e.quantity);
    return true;
  });
  const active = all.filter((e) => !superseded.includes(e));
  const { fits, left } = fill(full, active);
  const before = new Map([...left].filter(([k]) => k.includes('\u0000')));
  const splits = Map.groupBy(rows.filter((r) => r.type === 'split'), (r) => pair(r.accountId, r.securityId));
  const matchedEntries = new Map<string, { id: string; split?: Row; adjustment: number }>();
  for (const [key, receipts] of byPosition) {
    const [targetId, target] = receipts.find(([id]) => left.get(id)) ?? receipts[0]!;
    // Receipt rounding can cancel across lots, so fill only the net gap before replaying sales.
    const { netGap, reconcile } = receiptBalance(key, before.get(key) ?? 0);
    let needed = netGap;
    for (const [id, e] of receipts) {
      const gap = units(left.get(id)!);
      const change = gap * needed > 0 ? Math.sign(gap) * Math.min(Math.abs(gap), Math.abs(needed)) : 0;
      e.quantity = (units(e.quantity) + (reconcile ? change : gap)) / SHARE_SCALE;
      needed -= change;
      left.set(id, 0);
    }
    if (reconcile && units(target.quantity) + needed >= units(DUST)) {
      // Keep the gap on the receipt unless replay shows the split itself accounts for it.
      const split = splits.get(key)?.findLast((r) => r.date <= received.get(targetId)!.date);
      target.quantity = (units(target.quantity) + needed) / SHARE_SCALE;
      matchedEntries.set(key, { id: target.id, split, adjustment: needed / SHARE_SCALE });
      before.set(key, 0);
    }
  }
  const entered = active.map((e) => ({ ...e, since: slot(e)?.date ?? e.acquiredOn }));
  return { tickerOf, rows, holdings, entered, before, fits, mismatched, superseded, matchedEntries, received: [...received.values()].map((r) => ({ ...r, left: left.get(r.id)! })) };
}

/** Shares held before the history (or of one received row) that no entered lot covers yet: the most a new entered lot may hold. */
export function preHistoryRemainder(db: Db, accountId: string, securityId: string, asOf: string, receivedId?: string): number {
  const { before, received } = load(db, asOf);
  if (!receivedId) return Math.max(0, before.get(pair(accountId, securityId)) ?? 0);
  const r = received.find((x) => x.id === receivedId && x.accountId === accountId && x.securityId === securityId);
  return Math.max(0, r?.left ?? 0);
}

/**
 * Lots and realized sales from stored Plaid investment transactions up to asOf.
 * Plaid's signs, as stored: a buy has quantity > 0 and amount > 0 (cash leaves the account); a sell has quantity < 0 and amount < 0
 * (backfill.ts replays shares as `before = after - quantity`). Rows with no security, cash securities (sweeps), dividends, fees and
 * deposits make no lots. Shares held before the history (holding minus the history's net) form one unverified lot per account and
 * security, less any lots the owner entered for them.
 */
export function buildLots(db: Db, asOf: string): {
  lots: HeldLot[]; sales: Sale[]; methods: Record<string, LotMethod>;
  /** inferred: no owner-set method; basisMatched: the inferred method reproduces the broker's basis (false: FIFO by default) */
  inferred: Record<string, boolean>; basisMatched: Record<string, boolean>; basisUnavailable: Record<string, boolean>; unresolved: Unresolved[];
  /** positions whose history adds up to more shares than held: their lots are unverified */
  mismatched: { accountId: string; securityId: string; ticker: string | null }[];
  /** stored buys (raw date) and the shares of each buy or entered lot ever used as a wash-sale replacement */
  buys: { id: string; securityId: string; date: string; quantity: number }[]; washUsed: Map<string, number>;
} {
  const accounts = db.prepare("SELECT id, subtype, lot_method AS lotMethod FROM accounts WHERE type = 'investment'")
    .all() as { id: string; subtype: string | null; lotMethod: LotMethod | null }[];
  const sheltered = new Map(accounts.map((a) => [a.id, SHELTERED.has((a.subtype ?? '').toLowerCase())]));
  const { tickerOf, rows, holdings, entered, before, fits, mismatched, received, matchedEntries } = load(db, asOf);
  const keyOf = (id: string) => holdingKey({ securityId: id, ticker: tickerOf(id), type: null, isCash: 0 });
  const holdingOf = new Map(holdings.map((h) => [pair(h.accountId, h.securityId), h]));

  const run = (methodOf: (accountId: string) => LotMethod) => {
    const work = (l: Omit<Lot, 'ticker'>, order: string, since: string): Work =>
      ({ ...l, ticker: tickerOf(l.securityId), order, since, key: keyOf(l.securityId), sheltered: sheltered.get(l.accountId)!, replaced: false, base: l.id });
    const lots: Work[] = [
      ...[...before].filter(([, q]) => q >= TOLERANCE).map(([p, quantity]) => {
        const [accountId, securityId] = p.split('\u0000') as [string, string];
        return work({ id: `unverified:${accountId}:${securityId}`, accountId, securityId, acquiredOn: null, quantity, costCents: 0, status: 'unverified' }, '', '');
      }),
      // received shares of unknown cost, from the day they arrived
      ...received.filter((r) => r.left >= DUST).map((r) => work({ id: `received:${r.id}`, accountId: r.accountId, securityId: r.securityId, acquiredOn: r.date,
        quantity: r.left, costCents: 0, status: 'unverified' }, r.date, r.date)),
      // an entered lot can't be sold before the date the owner says it was bought (or its received shares arrived)
      ...entered.map((e) => work({ ...e, status: fits.has(e.id) ? 'entered' : 'unverified' }, e.acquiredOn, e.since)),
      ...rows.filter((r) => r.type === 'buy').map((r) =>
        work({ id: r.id, accountId: r.accountId, securityId: r.securityId, acquiredOn: r.date, quantity: r.quantity, costCents: r.amountCents, status: 'known' }, r.date, r.date)),
    ];
    const sales: Sale[] = [];
    const washUsed = new Map<string, number>();
    const preSold = new Set<string>();
    const receivedSold = new Set<string>();
    for (const r of rows) {
      if (r.type === 'buy' || r.type === 'received') continue;
      if (r.type === 'split') {
        // scales the lots held before its day (an entered lot by its date): one bought on the day is already in post-split shares
        const held = lots.filter((l) => l.accountId === r.accountId && l.securityId === r.securityId && l.quantity >= DUST && l.since < r.date);
        const total = held.reduce((a, l) => a + l.quantity, 0);
        const after = total + r.quantity;
        // added shares rounded to 4 decimals: the nearest simple ratio within that rounding is the split's
        const snapped = RATIOS.reduce((b, x) => (Math.abs(x * total - after) < Math.abs(b * total - after) ? x : b));
        const ratio = Math.abs(snapped * total - after) <= 5e-5 + DUST ? snapped : after / total;
        if (total >= DUST && after >= 0) {
          for (const l of held) l.quantity *= ratio;
          // The holding already includes the reported split shares, so snapping must not multiply a receipt correction.
          const entry = matchedEntries.get(pair(r.accountId, r.securityId));
          const target = entry?.split && r.date <= entry.split.date
            ? held.reduce((a, b) => a.quantity >= b.quantity ? a : b)
            : entry && held.find((l) => l.base === entry.id);
          const rounding = difference(total * ratio, after);
          let residual = -rounding;
          if (entry?.split === r && rounding && Math.abs(difference(entry.adjustment, rounding)) < DUST) {
            const receipt = lots.find((l) => l.id === entry.id)!;
            receipt.quantity = difference(receipt.quantity, entry.adjustment);
            residual = difference(entry.adjustment, rounding);
          }
          if (target && residual && target.quantity + residual >= DUST) target.quantity = units(target.quantity + residual) / SHARE_SCALE;
        }
        continue;
      }
      const pool = lots.filter((l) => l.accountId === r.accountId && l.securityId === r.securityId && l.quantity >= DUST && l.since <= r.date)
        .sort(byMethod(matchOf(methodOf(r.accountId)), (l) => l.order));
      let need = -r.quantity;
      const parts: { lot: Work | null; quantity: number; costCents: number }[] = [];
      for (const lot of pool) {
        if (need < DUST) break;
        const t = take(lot, Math.min(need, lot.quantity));
        need = difference(need, t.quantity);
        if (lot.id.startsWith('unverified:') && r.type !== 'transfer' && t.quantity >= DUST) preSold.add(pair(lot.accountId, lot.securityId));
        if (lot.id.startsWith('received:') && r.type !== 'transfer' && t.quantity >= DUST) receivedSold.add(lot.id.slice('received:'.length));
        parts.push({ lot, ...t });
      }
      // more shares sold than the history and holdings account for: like an unverified lot, date and cost unknown
      if (need >= TOLERANCE) parts.push({ lot: null, quantity: need, costCents: 0 });
      if (r.type === 'transfer') continue;

      const taxable = !sheltered.get(r.accountId);
      const sold = parts.reduce((a, p) => a + units(p.quantity), 0);
      let cumulative = 0, allocated = 0;
      parts.forEach((p, i) => {
        cumulative += units(p.quantity);
        const total = i === parts.length - 1 ? -r.amountCents : proportionalCents(-r.amountCents, cumulative, sold);
        const proceedsCents = total - allocated;
        allocated = total;
        const known = p.lot !== null && p.lot.status !== 'unverified';
        // an unknown cost counts no gain; the sale's term says so
        const costCents = known ? p.costCents : proceedsCents;
        const acquiredOn = known ? p.lot!.acquiredOn : null;
        const loss = costCents - proceedsCents;
        let washDisallowedCents = 0;
        if (taxable && loss > 0) {
          // shares of the same security bought (or entered as bought) in any account within 30 days either side and still held replace them;
          // the rest of the sold lot itself never does (Rev. Rul. 56-602)
          const replacements = lots.filter((l) => l.key === p.lot!.key && l.status !== 'unverified' && !l.replaced && l.base !== p.lot!.base && l.quantity >= DUST
            && Math.abs(days(r.date, l.order)) <= 30).sort((a, b) => a.order.localeCompare(b.order));
          let washed = 0;
          for (const rep of replacements) {
            if (p.quantity - washed < DUST) break;
            const used = Math.min(rep.quantity, p.quantity - washed);
            let target = rep;
            if (rep.quantity - used >= DUST) {
              // named by the sale row and part, so the ids survive a sync that adds unrelated rows
              target = { ...rep, id: `${rep.id}:w${r.id}.${i}` };
              Object.assign(target, take(rep, used));
              lots.push(target);
            }
            washed += used;
            washUsed.set(rep.base, (washUsed.get(rep.base) ?? 0) + used);
            const disallowed = Math.round(loss * Math.min(1, washed / p.quantity));
            target.replaced = true;
            // a tax-advantaged account's basis doesn't move: the loss there is lost for good
            if (!target.sheltered) {
              target.costCents += disallowed - washDisallowedCents;
              if (acquiredOn) target.acquiredOn = addDays(target.acquiredOn!, -days(acquiredOn, r.date));
            }
            washDisallowedCents = disallowed;
          }
        }
        sales.push({ accountId: r.accountId, securityId: r.securityId, date: r.date, quantity: p.quantity, proceedsCents, costCents, acquiredOn,
          term: termOf(acquiredOn, r.date), washDisallowedCents, taxable });
      });
    }
    // what's left unverified costs the holding's basis less every other lot still held (0 when the broker reports no basis)
    for (const u of lots.filter((l) => l.id.startsWith('unverified:') && l.quantity >= DUST)) {
      const others = lots.filter((l) => l !== u && l.accountId === u.accountId && l.securityId === u.securityId && l.quantity >= DUST)
        .reduce((a, l) => a + l.costCents, 0);
      u.costCents = Math.max(0, (holdingOf.get(pair(u.accountId, u.securityId))?.basisCents ?? 0) - others);
    }
    return { lots: lots.filter((l) => l.quantity >= DUST), sales, washUsed, preSold, receivedSold };
  };

  /** Remaining cost of lots in holdings the broker reports a basis for and that hold no unverified shares, against that basis. */
  const matches = (lots: Work[], accountId: string) => {
    let diff: number | null = null;
    for (const h of holdings.filter((x) => x.accountId === accountId && x.basisCents !== null)) {
      const own = lots.filter((l) => l.accountId === accountId && l.securityId === h.securityId);
      if (!own.length || mismatched.has(pair(accountId, h.securityId)) || own.some((l) => l.status === 'unverified')) continue;
      diff = (diff ?? 0) + Math.abs(own.reduce((a, l) => a + l.costCents, 0) - h.basisCents!);
    }
    return diff === null ? null : diff <= 100;
  };
  const methods = Object.fromEntries(accounts.map((a) => [a.id, a.lotMethod ?? 'fifo'])) as Record<string, LotMethod>;
  const inferred = Object.fromEntries(accounts.map((a) => [a.id, a.lotMethod === null]));
  const replay = () => run((id) => methods[id]!);
  const fifo = replay();
  let selected = fifo;
  let candidates = accounts.filter((a) => inferred[a.id] && matches(fifo.lots, a.id) === false);
  const triedTogether = candidates.length > 1;
  for (const { id } of candidates) methods[id] = 'hifo';
  // Reverting a failed trial can change another account's wash-adjusted basis.
  while (candidates.length) {
    selected = replay();
    const failed = candidates.filter((a) => !matches(selected.lots, a.id));
    if (!failed.length) break;
    for (const { id } of failed) methods[id] = 'fifo';
    candidates = candidates.filter((a) => methods[a.id] === 'hifo');
    if (!candidates.length) selected = fifo;
  }
  // A HIFO loss can invalidate an initial FIFO match or interfere with another HIFO trial.
  if (selected !== fifo || triedTogether) for (const { id } of accounts) {
    if (!inferred[id] || methods[id] !== 'fifo' || matches(selected.lots, id) !== false) continue;
    methods[id] = 'hifo';
    const trial = replay();
    if (matches(trial.lots, id) && accounts.every((a) =>
      !inferred[a.id] || !matches(selected.lots, a.id) || matches(trial.lots, a.id))) selected = trial;
    else methods[id] = 'fifo';
  }
  const { lots, sales, washUsed, preSold, receivedSold } = selected;
  const basis = Object.fromEntries(accounts.map((a) => [a.id, matches(lots, a.id)]));
  const basisMatched = Object.fromEntries(accounts.map((a) => [a.id, a.lotMethod === null && basis[a.id] === true]));
  const basisUnavailable = Object.fromEntries(accounts.map((a) => [a.id, basis[a.id] === null]));
  const split = (p: string) => p.split('\u0000') as [string, string];
  const entryIds = new Set(entered.map((e) => e.id));
  // a removed bank's sales happened and still count; its positions no longer update, so none is held or offered for sale
  const gone = new Set(db.prepare('SELECT a.id FROM accounts a JOIN items i ON i.id = a.item_id WHERE i.removed_at IS NOT NULL').pluck().all() as string[]);
  return {
    lots: lots.filter((l) => !gone.has(l.accountId)).sort((a, b) => a.accountId.localeCompare(b.accountId) || a.securityId.localeCompare(b.securityId)
      || byMethod('fifo', (l: Work) => `${l.acquiredOn ?? ''}${l.order}`)(a, b))
      .map(({ id, accountId, securityId, ticker, acquiredOn, quantity, costCents, status, order, base, replaced }) => ({
        id, accountId, securityId, ticker, acquiredOn, quantity, costCents, replaced, base, boughtOn: status === 'unverified' ? null : order,
        status: mismatched.has(pair(accountId, securityId)) ? 'unverified' : status,
        // the owner's lot_entries row it came from (also when unverified or wash-split): the id DELETE /v1/tax/lots/:id takes
        ...(entryIds.has(base) ? { entryId: base } : {}),
      })),
    sales, methods, inferred, basisMatched, basisUnavailable,
    // the whole pre-history quantity no entered lot covers, not just the sold part: entering the true lots resolves the sales
    unresolved: [...preSold].map((p) => {
      const [accountId, securityId] = split(p);
      return { accountId, securityId, ticker: tickerOf(securityId), quantity: before.get(p)! };
    }).concat(received.filter((r) => receivedSold.has(r.id) && r.left >= DUST).map((r) =>
      ({ accountId: r.accountId, securityId: r.securityId, ticker: tickerOf(r.securityId), quantity: r.left, receivedId: r.id, receivedOn: r.date }))),
    mismatched: [...mismatched].map(split).filter(([accountId]) => !gone.has(accountId))
      .map(([accountId, securityId]) => ({ accountId, securityId, ticker: tickerOf(securityId) })),
    buys: rows.filter((r) => r.type === 'buy').map(({ id, securityId, date, quantity }) => ({ id, securityId, date, quantity })),
    washUsed,
  };
}

/** What the API and Ask show of the lots: no calculator bookkeeping. */
export function lotsView(b: ReturnType<typeof buildLots>): TaxLots {
  return {
    lots: b.lots.map(({ id, accountId, securityId, ticker, acquiredOn, quantity, costCents, status, entryId }) =>
      ({ id, accountId, securityId, ticker, acquiredOn, quantity, costCents, status, ...(entryId ? { entryId } : {}) })),
    sales: b.sales, methods: b.methods, inferred: b.inferred, basisMatched: b.basisMatched,
    ...(Object.values(b.basisUnavailable).some(Boolean) && { basisUnavailable: b.basisUnavailable }), unresolved: b.unresolved,
  };
}

/** The lots a sale of quantity shares would take. The owner picks lots only under "specific" (else highest cost first); any shortfall
 *  or unverified lot blocks the sale. */
export function planSale<T extends Lot>(lots: T[], method: LotMethod, accountId: string, securityId: string, quantity: number, chosenLotIds?: string[]): {
  taken: (T & { takeQuantity: number })[]; blocked: string | null;
} {
  if (chosenLotIds && new Set(chosenLotIds).size !== chosenLotIds.length) return { taken: [], blocked: 'The same lot is chosen more than once' };
  const own = lots.filter((l) => l.accountId === accountId && l.securityId === securityId && l.quantity >= DUST);
  // FIFO goes by the buy date, not a date moved back by a wash sale
  const ordered = method === 'specific' && chosenLotIds?.length
    ? chosenLotIds.flatMap((id) => own.filter((l) => l.id === id))
    : own.toSorted(byMethod(matchOf(method), (l) => ('boughtOn' in l ? l.boughtOn as string | null : null) ?? l.acquiredOn ?? ''));
  const taken: (T & { takeQuantity: number })[] = [];
  let need = quantity;
  for (const l of ordered) {
    if (need < DUST) break;
    const takeQuantity = l.quantity - need < DUST ? l.quantity : need;
    taken.push({ ...l, takeQuantity });
    need -= takeQuantity;
  }
  const blocked = taken.some((l) => l.status === 'unverified')
    ? 'Some of these shares were bought before the transaction history: enter their purchase date and cost first'
    : need >= DUST ? `Only ${+(quantity - need).toFixed(6)} shares are in these lots` : null;
  return { taken, blocked };
}

export const isSheltered = (db: Db, accountId: string) =>
  SHELTERED.has(String(db.prepare('SELECT subtype FROM accounts WHERE id = ?').pluck().get(accountId) ?? '').toLowerCase());

/**
 * Proposed sales on `date` at each holding's last synced price, planned together as one set. A loss is washed by shares of the same holding
 * (any account) bought in the 30 days up to the date, by raw buy date: shares still held after the whole set, and shares bought then and
 * already sold; never the sold lot's own other shares, nor shares already used as a past wash's replacement. Buys after today aren't known.
 * Replacements are never sold in the set, so the disallowed loss moves to shares no later sale in it touches.
 */
export function planSales(db: Db, built: ReturnType<typeof buildLots>, sell: { accountId: string; securityId: string; quantity: number; lotIds?: string[] }[], date: string):
  { sales: Sale[]; blocked: string | null; washedBySold: boolean } {
  const left = built.lots.map((l) => ({ ...l, original: l }));
  const sold = new Map<string, number>();
  const parts: { lot: HeldLot; quantity: number; costCents: number; proceedsCents: number; taxable: boolean; washDisallowedCents: number }[] = [];
  for (const s of sell) {
    const price = db.prepare('SELECT price_cents FROM holdings WHERE account_id = ? AND security_id = ?').pluck().get(s.accountId, s.securityId) as number | undefined;
    if (price === undefined || !left.some((l) => l.accountId === s.accountId && l.securityId === s.securityId)) return { sales: [], blocked: 'No current holding to sell', washedBySold: false };
    const { taken, blocked } = planSale(left, built.methods[s.accountId] ?? 'fifo', s.accountId, s.securityId, s.quantity, s.lotIds);
    if (blocked) return { sales: [], blocked, washedBySold: false };
    const taxable = !isSheltered(db, s.accountId);
    const key = pair(s.accountId, s.securityId);
    let soldUnits = sold.get(key) ?? 0;
    for (const t of taken) {
      const lot = left.find((l) => l.id === t.id)!;
      const got = take(lot, t.takeQuantity, lot.original);
      const next = soldUnits + units(got.quantity);
      const proceedsCents = proportionalCents(price, next, SHARE_SCALE) - proportionalCents(price, soldUnits, SHARE_SCALE);
      soldUnits = next;
      parts.push({ lot: lot.original, ...got, proceedsCents, taxable, washDisallowedCents: 0 });
    }
    sold.set(key, soldUnits);
  }

  const keyOf = (securityId: string, ticker: string | null) => holdingKey({ securityId, ticker, type: null, isCash: 0 });
  const tickers = new Map(built.lots.map((l) => [l.securityId, l.ticker]));
  const from = addDays(date, -30);
  // free replacement shares per buy or entered lot: held after the set, plus bought in the window and since sold
  const free = new Map<string, { key: string; on: string; held: number; sold: number }>();
  for (const l of left) {
    if (l.status === 'unverified' || l.replaced || !l.boughtOn || l.boughtOn < from || l.boughtOn > date || l.quantity < DUST) continue;
    const f = free.get(l.base) ?? { key: keyOf(l.securityId, l.ticker), on: l.boughtOn, held: 0, sold: 0 };
    f.held += l.quantity;
    free.set(l.base, f);
  }
  for (const b of built.buys.filter((x) => x.date >= from && x.date <= date)) {
    const pieces = built.lots.filter((l) => l.base === b.id);
    const held = pieces.reduce((a, l) => a + l.quantity, 0);
    const replacedHeld = pieces.filter((l) => l.replaced).reduce((a, l) => a + l.quantity, 0);
    const sold = b.quantity - held - Math.max(0, (built.washUsed.get(b.id) ?? 0) - replacedHeld);
    if (sold < DUST) continue;
    const ticker = tickers.get(b.securityId) ?? db.prepare('SELECT ticker FROM securities WHERE id = ?').pluck().get(b.securityId) as string | null ?? null;
    const f = free.get(b.id) ?? { key: keyOf(b.securityId, ticker), on: b.date, held: 0, sold: 0 };
    f.sold += sold;
    free.set(b.id, f);
  }
  const pool = [...free].sort(([, a], [, b]) => a.on.localeCompare(b.on));

  let washedBySold = false;
  // A rounded part can show a loss even when the lot sold at a gain.
  for (const [lot, group] of Map.groupBy(parts, (p) => p.lot)) {
    const loss = group.reduce((sum, p) => sum + p.costCents - p.proceedsCents, 0);
    if (!group[0]!.taxable || loss <= 0) continue;
    let quantity = group[0]!.quantity;
    if (group.length > 1) {
      const total = group.reduce((sum, p) => sum + units(p.quantity), 0);
      // Rounding a whole lot of 2/3 shares to billionths would make 1/3 less than half.
      quantity = total === units(lot.quantity) ? lot.quantity : total / SHARE_SCALE;
    }
    let washed = 0;
    for (const [base, f] of pool) {
      if (f.key !== keyOf(lot.securityId, lot.ticker) || base === lot.base) continue;
      for (const part of ['held', 'sold'] as const) {
        const used = Math.min(f[part], quantity - washed);
        f[part] -= used;
        washed += used;
        if (part === 'sold' && used >= DUST) washedBySold = true;
      }
    }
    if (washed < DUST) continue;
    // Clear a split denominator before rounding to share units (e.g. 1/3 of a 2/3-share lot).
    const covered = Math.min(washed, quantity);
    const fitsUnits = (q: number) => Math.abs(q - units(q) / SHARE_SCALE) <= Number.EPSILON * q;
    const factor = SPLIT_TERMS.find((n) => fitsUnits(covered * n) && fitsUnits(quantity * n)) ?? 1;
    let disallowed = proportionalCents(loss, units(covered * factor), units(quantity * factor));
    for (const p of group) {
      p.washDisallowedCents = Math.min(disallowed, Math.max(0, p.costCents - p.proceedsCents));
      disallowed -= p.washDisallowedCents;
    }
  }
  const sales = parts.map((p): Sale => {
    const term = termOf(p.lot.acquiredOn, date);
    return { accountId: p.lot.accountId, securityId: p.lot.securityId, date, quantity: p.quantity, proceedsCents: p.proceedsCents, costCents: p.costCents,
      acquiredOn: p.lot.acquiredOn, term, washDisallowedCents: p.washDisallowedCents,
      taxable: p.taxable, ...(term === 'short' && { longTermOn: longTermOn(p.lot.acquiredOn!) }) };
  });
  return { sales, blocked: null, washedBySold };
}
