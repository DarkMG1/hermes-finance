import { createHash, randomUUID } from 'node:crypto';
import { MAX_AMOUNT_CENTS, type AppleCardImportResult } from '@hermes/shared';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { fitSplitToAmount, merchantMemory } from './ledger.ts';
import { localDay, snapshotBalances } from './networth.ts';

// Wallet's Apple Card export: purchases positive, payments and credits negative. Hermes: negative = money out.
const AMOUNT_SIGN = -1;
const COLUMNS = {
  transactionDate: ['transaction date'], clearingDate: ['clearing date'], description: ['description'], merchant: ['merchant'],
  category: ['category'], type: ['type'], amount: ['amount (usd)', 'amount'],
} as const;
type Column = keyof typeof COLUMNS;
const REQUIRED: Column[] = ['transactionDate', 'description', 'type', 'amount'];
export const MAX_ROWS = 20_000;
export const MAX_FIELD = 500;

type AppleCardRow = {
  transactionDate: string; clearingDate: string | null; description: string; merchant: string | null;
  category: string | null; type: string; amountCents: number;
};

export function bad(message: string): never {
  throw new ApiError(400, 'INVALID_CSV', message, 'csv');
}

export function parseCsv(text: string): string[][] {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (quoted) bad('unterminated quote');
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

export function usDate(value: string, rowNo: number, column: string, latest: string, earliest = '2015-01-01'): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  const iso = m ? `${m[3]}-${(m[1] ?? '').padStart(2, '0')}-${(m[2] ?? '').padStart(2, '0')}` : '';
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (!m || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== iso) bad(`row ${rowNo}: ${column} must be MM/DD/YYYY`);
  if (iso < earliest || iso > latest) bad(`row ${rowNo}: ${column} must be from ${earliest.slice(0, 4)} to a year from today`);
  return iso;
}

export function cents(value: string, rowNo: number): number {
  const m = /^(-)?\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!m) bad(`row ${rowNo}: Amount is not a number`);
  const n = Number((m[2] ?? '').replaceAll(',', '')) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(n) || n > MAX_AMOUNT_CENTS) bad(`row ${rowNo}: Amount must be at most 10,000,000.00`);
  return m[1] ? -n : n;
}

export function parseAppleCardCsv(text: string, today: string): AppleCardRow[] {
  const [header, ...body] = parseCsv(text);
  if (!header) bad('the file is empty');
  if (body.length > MAX_ROWS) bad(`too many rows (max ${MAX_ROWS})`);
  const names = header.map((h) => h.trim().toLowerCase());
  const idx = Object.fromEntries((Object.keys(COLUMNS) as Column[])
    .map((k) => [k, names.findIndex((n) => (COLUMNS[k] as readonly string[]).includes(n))])) as Record<Column, number>;
  for (const k of REQUIRED) if (idx[k] < 0) bad(`missing column "${COLUMNS[k][0]}"`);
  const latest = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
  return body.map((r, i) => {
    const rowNo = i + 2;
    const get = (k: Column) => {
      const v = idx[k] >= 0 ? (r[idx[k]] ?? '').trim() : '';
      return v.length > MAX_FIELD ? bad(`row ${rowNo}: ${COLUMNS[k][0]} is longer than ${MAX_FIELD} characters`) : v;
    };
    const clearing = get('clearingDate');
    const amount = AMOUNT_SIGN * cents(get('amount'), rowNo);
    return {
      transactionDate: usDate(get('transactionDate'), rowNo, 'Transaction Date', latest),
      clearingDate: clearing ? usDate(clearing, rowNo, 'Clearing Date', latest) : null,
      description: get('description'), merchant: get('merchant') || null, category: get('category') || null,
      type: get('type'), amountCents: amount === 0 ? 0 : amount,
    };
  });
}

const baseOf = (r: AppleCardRow): string => [r.transactionDate, r.description, r.type, r.amountCents].join('\u001f');
const idFor = (base: string, n: number): string => createHash('sha256').update(`${base}\u001f${n}`).digest('hex').slice(0, 32);

export function importAppleCard(db: Db, rows: AppleCardRow[], nowIso: string): AppleCardImportResult {
  let accountId = (db.prepare("SELECT value FROM settings WHERE key = 'apple_card_account_id'").get() as { value: string } | undefined)?.value;
  if (!accountId || !db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(accountId)) {
    accountId = randomUUID();
    db.prepare("INSERT INTO accounts (id, name, type, subtype, balance_current_cents, balance_at) VALUES (?, 'Apple Card', 'credit', 'apple_card', 0, ?)").run(accountId, nowIso);
    db.prepare("INSERT INTO settings (key, value) VALUES ('apple_card_account_id', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(accountId);
  }
  // only a per-account cutover applies: Actual never held this card, so the global migration cutover is irrelevant here
  const cutover = (db.prepare('SELECT cutover_date FROM accounts WHERE id = ?').get(accountId) as { cutover_date: string | null }).cutover_date;
  const upsert = db.prepare(`
    INSERT INTO transactions (id, account_id, source, source_id, date, bank_date, authorized_date, clearing_date, amount_cents, bank_description, merchant_name, plaid_category, category_id, source_file_date, source_clear_from, source_clear_to, created_at, updated_at)
    VALUES (@id, @accountId, 'applecard', @sourceId, @date, @date, @date, @clearing, @amount, @desc, @merchant, @plaidCategory,
      COALESCE(@remembered, (SELECT category_id FROM plaid_category_map WHERE plaid_category = @plaidCategory)), @fileDate, @clearFrom, @clearTo, @now, @now)
    ON CONFLICT (source, source_id) DO UPDATE SET
      date = CASE WHEN transactions.date_owner_set = 1 THEN transactions.date ELSE excluded.date END, bank_date = excluded.bank_date,
      date_owner_set = CASE WHEN transactions.date = excluded.bank_date THEN 0 ELSE transactions.date_owner_set END, authorized_date = excluded.authorized_date, clearing_date = COALESCE(excluded.clearing_date, transactions.clearing_date),
      amount_cents = excluded.amount_cents, source_file_date = excluded.source_file_date,
      -- a row keeps the range of every statement it was on, so any of them still finds it later
      source_clear_from = COALESCE(MIN(transactions.source_clear_from, excluded.source_clear_from), excluded.source_clear_from, transactions.source_clear_from),
      source_clear_to = COALESCE(MAX(transactions.source_clear_to, excluded.source_clear_to), excluded.source_clear_to, transactions.source_clear_to),
      bank_description = excluded.bank_description, merchant_name = excluded.merchant_name, plaid_category = excluded.plaid_category,
      category_id = COALESCE(transactions.category_id, CASE WHEN transactions.category_owner_set = 0 THEN excluded.category_id END),
      updated_at = excluded.updated_at`);
  const result: AppleCardImportResult = { accountId, rows: rows.length, added: 0, updated: 0, skippedBeforeCutover: 0 };
  // Two exports of one statement tie on fileDate, so the last import wins; a file seen before must not undo a later one's corrections.
  const fileHash = createHash('sha256').update(JSON.stringify(rows.map((r) => JSON.stringify(r)).sort())).digest('hex');
  if (!db.prepare('INSERT INTO applecard_imports (hash, imported_at) VALUES (?, ?) ON CONFLICT DO NOTHING').run(fileHash, nowIso).changes) return result;
  const remembered = merchantMemory(db);
  const fileDate = rows.reduce((max, r) => (r.transactionDate > max ? r.transactionDate : max), '');
  const cols = 'id, source_id AS sourceId, clearing_date AS c, amount_cents AS amount, source_file_date AS fileDate, source_clear_from AS clearFrom, source_clear_to AS clearTo';
  const clearings = rows.flatMap((r) => r.clearingDate ?? []).sort();
  const [clearFrom, clearTo] = [clearings[0] ?? null, clearings.at(-1) ?? null];
  const stored = db.prepare(`SELECT ${cols} FROM transactions WHERE source = 'applecard' AND source_id = ?`);
  const taken = new Set<string>();
  type Stored = { id: string; sourceId: string; c: string | null; amount: number; fileDate: string | null; clearFrom: string | null; clearTo: string | null } | undefined;
  type Slot = { sourceId: string; row: NonNullable<Stored>; n: number };
  const groups = new Map<string, { all: Slot[]; dates: Map<string | null, Slot[]>; sourceIds: Set<string>; next: number; nextId: string }>();
  const groupFor = (base: string) => {
    let group = groups.get(base);
    if (group) return group;
    const all: Slot[] = [];
    const dates = new Map<string | null, Slot[]>();
    let n = 0;
    let sourceId = idFor(base, n);
    for (;;) {
      const row = stored.get(sourceId) as Stored;
      if (!row) break;
      const slot = { sourceId, row, n };
      all.push(slot);
      if (!dates.has(row.c)) dates.set(row.c, []);
      dates.get(row.c)!.push(slot);
      sourceId = idFor(base, ++n);
    }
    for (const slots of dates.values()) slots.reverse();
    group = { all: all.reverse(), dates, sourceIds: new Set(all.map((s) => s.sourceId)), next: n, nextId: sourceId };
    groups.set(base, group);
    return group;
  };
  const available = (slots: Slot[] | undefined) => {
    while (slots?.length && taken.has(slots.at(-1)!.sourceId)) slots.pop();
    return slots?.at(-1);
  };
  const ids: string[] = [];
  const found: Stored[] = [];
  // pass 1: a dated row first claims the stored charge that cleared that same day, so an undated row can't take it
  rows.forEach((r, i) => {
    if (!r.clearingDate) return;
    const slot = available(groupFor(baseOf(r)).dates.get(r.clearingDate));
    if (!slot) return;
    taken.add(slot.sourceId);
    ids[i] = slot.sourceId;
    found[i] = slot.row;
  });
  // pass 2: consume each compatible stored occurrence once, then allocate new occurrences in order.
  rows.forEach((r, i) => {
    if (ids[i]) return;
    const base = baseOf(r);
    const group = groupFor(base);
    const dated = available(group.dates.get(r.clearingDate));
    const undated = available(group.dates.get(null));
    const slot = !r.clearingDate ? available(group.all)
      : dated && (!undated || dated.n < undated.n) ? dated : undated;
    const sourceId = slot?.sourceId ?? group.nextId;
    if (!slot) group.nextId = idFor(base, ++group.next);
    taken.add(sourceId);
    ids[i] = sourceId;
    found[i] = slot?.row;
  });
  // Only a lone unpaired file row with one unclaimed stored counterpart can be a correction (amount) or a re-export (clearing date).
  const unpaired = new Map<string, number>();
  const correctionKey = (r: AppleCardRow) => JSON.stringify([r.transactionDate, r.description, r.type]);
  for (const k of rows.flatMap((r, i) => (found[i] ? [] : [correctionKey(r), baseOf(r)]))) unpaired.set(k, (unpaired.get(k) ?? 0) + 1);
  // a re-export (same amount) or correction only when one statement's clearing range covers the other's charge; otherwise it's another purchase
  const within = (c: string | null, from: string | null, to: string | null) => c !== null && from !== null && to !== null && c >= from && c <= to;
  const counterparts = new Map<string, NonNullable<Stored>[]>();
  const bySourceId = new Map<string, NonNullable<Stored>>();
  for (const s of db.prepare(`SELECT ${cols}, COALESCE(authorized_date, date) AS d, bank_description AS desc FROM transactions
    WHERE source = 'applecard' AND removed_at IS NULL AND account_id = ?`).all(accountId) as (NonNullable<Stored> & { d: string; desc: string })[]) {
    const key = JSON.stringify([s.d, s.desc]);
    if (!counterparts.has(key)) counterparts.set(key, []);
    counterparts.get(key)!.push(s);
    bySourceId.set(s.sourceId, s);
  }
  rows.forEach((r, i) => {
    if (found[i] || unpaired.get(baseOf(r)) !== 1 || (cutover && r.transactionDate < cutover)) return;
    // The source hash retains Apple's type; the ledger has no separate type column.
    const candidates = (counterparts.get(JSON.stringify([r.transactionDate, r.description])) ?? [])
      .filter((s) => !taken.has(s.sourceId) && groupFor(baseOf({ ...r, amountCents: s.amount })).sourceIds.has(s.sourceId));
    // a twin on a statement that doesn't overlap is another purchase, so it never makes a re-export or correction ambiguous
    const covers = (s: NonNullable<Stored>) => within(s.c, clearFrom, clearTo) || within(r.clearingDate, s.clearFrom, s.clearTo);
    const same = candidates.filter((s) => s.amount === r.amountCents && covers(s));
    const pick = same.length ? same : unpaired.get(correctionKey(r)) === 1 ? candidates.filter(covers) : [];
    const row = pick.length === 1 ? pick[0] : undefined;
    if (!row) return;
    taken.add(row.sourceId);
    found[i] = row;
    if (same.length || (row.fileDate && row.fileDate > fileDate)) { ids[i] = row.sourceId; return; }
    db.prepare('UPDATE transactions SET source_id = ? WHERE id = ?').run(ids[i]!, row.id);
    // the in-memory index mirrors each source_id move, as the per-row query it replaced saw them
    const oldId = row.sourceId;
    row.sourceId = ids[i]!;
    // keep the old amount's occurrences contiguous: its last one fills the vacated slot
    const oldBase = baseOf({ ...r, amountCents: row.amount });
    const lastId = idFor(oldBase, groupFor(oldBase).sourceIds.size - 1);
    if (lastId === oldId) return;
    db.prepare("UPDATE transactions SET source_id = ? WHERE source = 'applecard' AND source_id = ?").run(oldId, lastId);
    const last = bySourceId.get(lastId);
    if (last) { last.sourceId = oldId; bySourceId.set(oldId, last); }
    const j = ids.indexOf(lastId);
    if (j >= 0) ids[j] = oldId; else taken.delete(oldId);
  });
  rows.forEach((r, i) => {
    const sourceId = ids[i];
    const row = found[i];
    if (cutover && r.transactionDate < cutover) { result.skippedBeforeCutover += 1; return; }
    if (row?.fileDate && row.fileDate > fileDate) return; // newest statement wins
    if (row) result.updated += 1; else result.added += 1;
    // payments must never count as spending (so never take a remembered category); other rows keep Apple's category so refunds net against purchases
    const plaidCategory = r.type.toLowerCase() === 'payment' ? 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' : r.category;
    upsert.run({ id: randomUUID(), accountId, sourceId, date: r.transactionDate, clearing: r.clearingDate, amount: r.amountCents, desc: r.description,
      merchant: r.merchant, plaidCategory,
      remembered: plaidCategory === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' ? null : remembered(r.merchant, r.description), fileDate, clearFrom, clearTo, now: nowIso });
    if (row && row.amount !== r.amountCents) fitSplitToAmount(db, row.id, nowIso);
  });
  const sum = (db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM transactions WHERE account_id = ? AND source = 'applecard' AND removed_at IS NULL")
    .get(accountId) as { s: number }).s;
  db.prepare('UPDATE accounts SET balance_current_cents = ?, balance_at = ? WHERE id = ?').run(sum === 0 ? 0 : -sum, nowIso, accountId);
  snapshotBalances(db, localDay(new Date(nowIso)));
  return result;
}
