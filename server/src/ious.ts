import type { OpenItem } from '@hermes/shared';
import type { Db } from './db.ts';

// Rows they paid count as credit, the opposite sign of the spending entry.
export const TAGGED = `
  SELECT sl.person_id AS person_id, t.id AS transaction_id, sl.id AS line_id, t.date AS date,
         COALESCE(sl.payee, t.payee, t.merchant_name, t.bank_description) AS payee, sl.amount_cents AS amount, 0 AS paid_by,
         t.created_at AS created_at, t.rowid AS row_order, t.forgiven AS forgiven
    FROM split_lines sl JOIN transactions t ON t.id = sl.transaction_id
   WHERE sl.person_id IS NOT NULL AND t.removed_at IS NULL
  UNION ALL
  SELECT t.person_id, t.id, NULL, t.date, COALESCE(t.payee, t.merchant_name, t.bank_description), t.amount_cents, 0, t.created_at, t.rowid, t.forgiven
    FROM transactions t
   WHERE t.person_id IS NOT NULL AND t.removed_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM split_lines sl WHERE sl.transaction_id = t.id)
  UNION ALL
  SELECT t.paid_by_person_id, t.id, NULL, t.date, COALESCE(t.payee, t.merchant_name, t.bank_description), -t.amount_cents, 1, t.created_at, t.rowid, t.forgiven
    FROM transactions t
   WHERE t.paid_by_person_id IS NOT NULL AND t.removed_at IS NULL AND t.source = 'manual' AND t.amount_cents < 0`;

export type Tagged = { person_id: string; transaction_id: string; line_id: string | null; date: string; payee: string; amount: number; paid_by: number; created_at: string; row_order: number; forgiven: number };
export type Link = { id: string; payback_transaction_id: string; payback_line_id: string | null; item_transaction_id: string; item_line_id: string | null; amount_cents: number; created_at: string };
export type ItemState = { entry: Tagged; leftCents: number; paybacks: OpenItem['paybacks'] };
/** shortCents: written-off credit that unlinked credit could not cover (the payback picker's capacity cut); credit: what each credit has left. */
export type Settled = { items: Map<string, ItemState>; paidBack: Map<string, { transactionId: string; lineId: string | null; amountCents: number }[]>;
  shortCents: number; credit: Map<string, number> };

export const entryKey = (txn: string, line: string | null): string => `${txn}|${line ?? ''}`;
const isItem = (t: Tagged) => t.amount < 0 && !t.paid_by && !t.forgiven;
const isPayback = (t: Tagged) => t.amount > 0 && !t.paid_by && !t.forgiven;
// Existing links have two-digit suffixes through #99, then #100.
const byTime = new Intl.Collator('en', { numeric: true });
export const linkOrder = (a: Link, b: Link) => byTime.compare(a.created_at, b.created_at) || a.id.localeCompare(b.id);

// two links from one payback to one item (lines collapsed by a split rewrite) report as one
const add = <T extends { transactionId: string; lineId: string | null; amountCents: number }>(list: T[], e: T) => {
  const prior = list.find((x) => x.transactionId === e.transactionId && x.lineId === e.lineId);
  if (prior) prior.amountCents += e.amountCents; else list.push(e);
};

function applyLinks(entries: Tagged[], byPayback: Map<string, Link[]>, credit: Map<string, number>) {
  const items = new Map<string, ItemState>();
  for (const t of entries) if (isItem(t)) items.set(entryKey(t.transaction_id, t.line_id), { entry: t, leftCents: -t.amount, paybacks: [] });
  const paidBack: Settled['paidBack'] = new Map();
  for (const p of entries.filter(isPayback)) {
    const pk = entryKey(p.transaction_id, p.line_id);
    for (const k of byPayback.get(pk) ?? []) {
      const item = items.get(entryKey(k.item_transaction_id, k.item_line_id));
      const cents = Math.min(k.amount_cents, credit.get(pk)!, item?.leftCents ?? 0);
      if (!item || cents <= 0) continue;
      item.leftCents -= cents;
      credit.set(pk, credit.get(pk)! - cents);
      add(item.paybacks, { transactionId: p.transaction_id, lineId: p.line_id, date: p.date, amountCents: cents });
      if (!paidBack.has(pk)) paidBack.set(pk, []);
      add(paidBack.get(pk)!, { transactionId: item.entry.transaction_id, lineId: item.entry.line_id, amountCents: cents });
    }
  }
  return { items, paidBack };
}

export function settle(entries: Tagged[], links: Link[], fifo = true): Settled {
  const credit = new Map(entries.filter((t) => t.amount > 0).map((t) => [entryKey(t.transaction_id, t.line_id), t.amount]));
  const byPayback = Map.groupBy(links.toSorted(linkOrder), (k) => entryKey(k.payback_transaction_id, k.payback_line_id));
  let short = entries.reduce((s, t) => t.amount < 0 && t.forgiven && !t.paid_by ? s - t.amount : s, 0);
  const absorb = (available: Map<string, number>) => {
    for (const [k, cents] of available) {
      if (!short) break;
      const take = Math.min(short, cents);
      credit.set(k, credit.get(k)! - take);
      short -= take;
    }
  };
  // A changed or missing charge can leave part of a saved link available for the write-off.
  const unlinked = short && links.length ? new Map(credit) : credit;
  if (unlinked !== credit) applyLinks(entries, byPayback, unlinked);
  // Protect explicit links by writing off the oldest unused credit first, then linked credit only in FIFO settlement.
  absorb(unlinked);
  const shortCents = short;
  if (fifo && short) absorb(credit);
  const { items, paidBack } = applyLinks(entries, byPayback, credit);
  const open = items.values();
  let item = open.next().value;
  // forgiveness is spent first, so credit left over (what the owner owes) sits on real money: a row they paid or a payback
  for (const t of entries.toSorted((a, b) => b.forgiven - a.forgiven)) {
    if (!item) break;
    if (t.amount <= 0 || (!fifo && isPayback(t))) continue;
    const k = entryKey(t.transaction_id, t.line_id);
    let rest = credit.get(k)!;
    while (item && rest > 0) {
      const cents = Math.min(rest, item.leftCents);
      item.leftCents -= cents;
      rest -= cents;
      if (!item.leftCents) item = open.next().value;
    }
    credit.set(k, rest);
  }
  return { items, paidBack, shortCents, credit };
}

/** Same order as the person feed: date, then the order they were recorded. */
export function personEntries(db: Db, personId: string): Tagged[] {
  return db.prepare(`SELECT * FROM (${TAGGED}) WHERE person_id = ? ORDER BY date, created_at, row_order, line_id`).all(personId) as Tagged[];
}

export function personLinks(db: Db, entries: Tagged[]): Link[] {
  const ids = JSON.stringify([...new Set(entries.map((t) => t.transaction_id))]);
  return db.prepare('SELECT * FROM iou_links WHERE payback_transaction_id IN (SELECT value FROM json_each(?))').all(ids) as Link[];
}

// R2: explicit links override FIFO, so only other paybacks' links count while editing. Non-linkable credits still settle oldest first.
export function settlePerson(db: Db, personId: string, without?: string): Settled {
  const entries = personEntries(db, personId).filter((t) => entryKey(t.transaction_id, t.line_id) !== without);
  return settle(entries, personLinks(db, entries), without === undefined);
}

export const receiptIds = (db: Db) => new Set(db.prepare('SELECT transaction_id FROM receipts').pluck().all() as string[]);

export function openItems(s: Settled, receipts: Set<string>): OpenItem[] {
  return [...s.items.values()].filter((i) => i.leftCents > 0).map(({ entry: t, leftCents, paybacks }) => ({
    transactionId: t.transaction_id, lineId: t.line_id, date: t.date, payee: t.payee, totalCents: -t.amount, leftCents,
    hasReceipt: receipts.has(t.transaction_id), paybacks,
  }));
}

export const INSERT_LINK = `INSERT INTO iou_links (id, payback_transaction_id, payback_line_id, item_transaction_id, item_line_id, amount_cents, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

// R6: changing the person invalidates both sides of a link, even if the bank later reverses the sign.
export function dropLinks(db: Db, txnId: string, lineId: string | null): void {
  db.prepare(`DELETE FROM iou_links WHERE (payback_transaction_id = ? AND payback_line_id IS ?) OR (item_transaction_id = ? AND item_line_id IS ?)`)
    .run(txnId, lineId, txnId, lineId);
}

type Line = { id: string; p: string | null; a: number };
/** pos: the old line's index (ORDER BY id), null when unsplit; rank: its index among the `peers` lines with the same person and sign. */
export type Captured = { link: Link; side: 'payback' | 'item'; personId: string | null; sign: number; pos: number | null; rank: number; peers: number };

const targets = (db: Db, id: string) => ({
  row: db.prepare('SELECT id, person_id AS p, amount_cents AS a FROM transactions WHERE id = ?').get(id) as Line | undefined,
  lines: db.prepare('SELECT id, person_id AS p, amount_cents AS a FROM split_lines WHERE transaction_id = ? ORDER BY id').all(id) as Line[],
});
const alike = (p: string | null, sign: number) => (x?: Line) => x?.p === p && Math.sign(x.a) === sign;

/** R3: split rewrites delete and recreate lines; remember which person (and which of their lines) each link on this transaction had. */
export function captureLinks(db: Db, txnId: string): Captured[] {
  const links = db.prepare('SELECT * FROM iou_links WHERE payback_transaction_id = ? OR item_transaction_id = ?').all(txnId, txnId) as Link[];
  if (!links.length) return [];
  const { lines, row } = targets(db, txnId);
  return links.flatMap((link) => {
    const side = link.payback_transaction_id === txnId ? 'payback' : 'item';
    const lineId = side === 'payback' ? link.payback_line_id : link.item_line_id;
    const at = lineId ? lines.find((l) => l.id === lineId) : row;
    if (!at) return [];
    const sign = Math.sign(at.a);
    const peers = lines.filter(alike(at.p, sign));
    return [{ link, side, personId: at.p, sign, pos: lineId ? lines.indexOf(at) : null, rank: peers.indexOf(at), peers: peers.length }];
  });
}

// R3: follow line IDs across reorders. Without IDs, use same-person, same-sign rank if the count holds, else require a match at the old position.
export function restoreLinks(db: Db, txnId: string, captured: Captured[], moved = new Map<string, string>()): void {
  if (!captured.length) return;
  const { lines, row } = targets(db, txnId);
  const del = db.prepare('DELETE FROM iou_links WHERE id = ?');
  const ins = db.prepare(INSERT_LINK);
  for (const c of captured) {
    del.run(c.link.id);
    if (!c.personId) continue;
    const same = alike(c.personId, c.sign);
    const peers = lines.filter(same);
    const oldLine = c.side === 'payback' ? c.link.payback_line_id : c.link.item_line_id;
    let target: string | null | undefined;
    if (moved.size) target = peers.find((l) => oldLine && l.id === moved.get(oldLine))?.id;
    else if (!lines.length) target = same(row) ? null : undefined;
    else if (c.pos === null) target = peers[0]?.id;
    else if (peers.length === c.peers) target = peers[c.rank]?.id;
    else if (same(lines[c.pos])) target = lines[c.pos]?.id;
    if (target === undefined) continue;
    const k = c.link;
    ins.run(k.id, k.payback_transaction_id, c.side === 'payback' ? target : k.payback_line_id, k.item_transaction_id,
      c.side === 'item' ? target : k.item_line_id, k.amount_cents, k.created_at);
  }
}
