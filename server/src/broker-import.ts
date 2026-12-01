import { createHash, randomUUID } from 'node:crypto';
import type { BrokerImportResult } from '@hermes/shared';
import { bad, cents, MAX_FIELD, MAX_ROWS, parseCsv, usDate } from './applecard.ts';
import { PRICED_TYPES } from './backfill.ts';
import { addDays } from './days.ts';
import type { Db } from './db.ts';
import type { PricePort } from './prices/port.ts';
import { ApiError } from './errors.ts';
import { oneToOne, sources } from './tax/inputs.ts';
import { buildLots, DUST, load, preHistoryRemainder, TOLERANCE } from './tax/lots.ts';

const HEADER = 'Activity Date,Process Date,Settle Date,Instrument,Description,Trans Code,Quantity,Price,Amount';
/** Fees, cash moves and the IRA match: out of scope, skipped without a mention. */
const IGNORED = new Set(['GOLD', 'GDBP', 'ACH', 'RTP', 'DCF', 'MISC', 'EGRF', 'MTCH']);
/**
 * Stored the way Plaid's rows are (backfill/lots signs; option quantities in shares, 100 a contract, like Plaid's). sign null keeps the report's
 * (a reverse split removes shares); 0 moves no shares. money: the row needs an Amount. Short options (STO/BTC) aren't imported. Stock lending
 * income is ordinary income, counted as interest.
 */
const CODES = new Map(Object.entries({
  Buy: { type: 'buy', subtype: 'buy', kind: 'buy', sign: 1, option: false, money: true },
  Sell: { type: 'sell', subtype: 'sell', kind: 'sell', sign: -1, option: false, money: true },
  SPL: { type: 'split', subtype: null, kind: 'split', sign: null, option: false, money: false },
  REC: { type: 'transfer', subtype: 'receive', kind: 'received', sign: 1, option: false, money: false },
  BTO: { type: 'buy', subtype: 'buy to open', kind: 'optionOpen', sign: 1, option: true, money: true },
  STC: { type: 'sell', subtype: 'sell to close', kind: 'optionClose', sign: -1, option: true, money: true },
  OEXP: { type: 'sell', subtype: 'expiration', kind: 'optionExpire', sign: -1, option: true, money: false },
  CFIR: { type: 'cash', subtype: 'contribution', kind: 'contribution', sign: 0, option: false, money: true },
  CDIV: { type: 'cash', subtype: 'dividend', kind: 'dividend', sign: 0, option: false, money: true },
  INT: { type: 'cash', subtype: 'interest', kind: 'interest', sign: 0, option: false, money: true },
  SLIP: { type: 'cash', subtype: 'interest', kind: 'lending', sign: 0, option: false, money: true },
} as Record<string, { type: string; subtype: string | null; kind: string; sign: number | null; option: boolean; money: boolean }>));
const OPTION = /([A-Z][A-Z0-9.]*) (\d{1,2})\/(\d{1,2})\/(\d{4}) (Call|Put) \$(\d[\d,]*(?:\.\d+)?)/;
const EARLIEST = '2000-01-01';

type Row = {
  base: string; date: string; settle: string; ticker: string | null; label: string; option: boolean; type: string; subtype: string | null; kind: string;
  quantity: number; amountCents: number;
};
export type BrokerFile = { rows: Row[]; notImported: Map<string, number> };

const money = (v: string, rowNo: number) => {
  if (v === '') return 0;
  const paren = /^\((.+)\)$/.exec(v);
  return paren ? -cents(paren[1]!, rowNo) : cents(v, rowNo);
};
function shares(v: string, rowNo: number): number {
  const m = /^(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)S?$/.exec(v);
  if (v !== '' && !m) bad(`row ${rowNo}: Quantity is not a number`);
  const q = m ? Number(m[1]!.replaceAll(',', '')) : 0;
  return Math.abs(q) > 1e9 ? bad(`row ${rowNo}: Quantity is too large`) : q;
}

/** A broker account activity report, newest rows first; blank rows and the disclaimer (no Activity Date and no Trans Code) are skipped. */
export function parseBrokerCsv(text: string, today: string): BrokerFile {
  const [header, ...body] = parseCsv(text);
  if (header?.map((h) => h.trim()).join(',') !== HEADER) bad(`not an account activity report: the header must be ${HEADER}`);
  if (body.length > MAX_ROWS) bad(`too many rows (max ${MAX_ROWS})`);
  const latest = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
  const rows: Row[] = [];
  const notImported = new Map<string, number>();
  const skip = (code: string) => notImported.set(code || '(blank)', (notImported.get(code || '(blank)') ?? 0) + 1);
  const seen = new Map<string, number>();
  body.forEach((r, i) => {
    const rowNo = i + 2;
    const f = r.slice(0, 9).map((x) => (x.trim().length > MAX_FIELD ? bad(`row ${rowNo}: a field is longer than ${MAX_FIELD} characters`) : x.trim()));
    const [activity = '', , settle = '', instrument = '', description = '', code = '', quantity = '', , amount = ''] = f;
    if (activity === '' && code === '') return;
    const date = usDate(activity, rowNo, 'Activity Date', latest, EARLIEST);
    const settleDate = settle === '' ? date : usDate(settle, rowNo, 'Settle Date', latest, EARLIEST);
    if (IGNORED.has(code)) return;
    const c = CODES.get(code);
    const option = c?.option ? OPTION.exec(description) : null;
    // never a zero-cost trade from a blank Amount or Quantity
    if (!c || (c.option && !option) || (c.sign !== 0 && ((!c.option && instrument === '') || quantity === '')) || (c.money && amount === '')) {
      skip(code);
      return;
    }
    // Plaid's sign: cash leaving the account is positive
    const amountCents = -money(amount, rowNo) || 0;
    // a reversed contribution isn't netted against the one it reverses: the owner sees it listed instead
    if (c.kind === 'contribution' && amountCents > 0) {
      skip(code);
      return;
    }
    const q = shares(quantity, rowNo);
    const prior = c.kind === 'contribution' && /prior year/i.test(description);
    // the OCC symbol (underlying, YYMMDD, C/P, strike × 1000): how Plaid names an option contract
    const occ = option && `${option[1]}${option[4]!.slice(2)}${option[2]!.padStart(2, '0')}${option[3]!.padStart(2, '0')}${option[5]![0]}${
      String(Math.round(Number(option[6]!.replaceAll(',', '')) * 1000)).padStart(8, '0')}`;
    // the id survives a re-export that rewords descriptions or moves the process and settle dates
    const key = JSON.stringify([activity, occ || instrument.toUpperCase(), code, quantity, amount]);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    rows.push({
      base: `${key}\u001f${n}`, date, settle: settleDate, ticker: occ || (c.sign === 0 ? null : instrument.toUpperCase()), label: option ? option[0] : instrument.toUpperCase(),
      option: c.option, type: c.type, subtype: prior ? 'prior year contribution' : c.subtype, kind: c.kind,
      quantity: (c.sign === null ? q : c.sign * Math.abs(q)) * (c.option ? 100 : 1) || 0, amountCents,
    });
  });
  // an expiration imports only when it closes contracts the report bought: a short option's (sold to open) doesn't
  const open = new Map<string, number>();
  const short = new Set<Row>();
  for (const r of rows.toSorted((a, b) => a.date.localeCompare(b.date) || Number(b.kind === 'optionOpen') - Number(a.kind === 'optionOpen'))) {
    if (!r.option) continue;
    const left = (open.get(r.ticker!) ?? 0) + r.quantity;
    if (r.kind === 'optionExpire' && left < -DUST) {
      short.add(r);
      skip('OEXP');
    } else open.set(r.ticker!, Math.max(0, left));
  }
  return { rows: rows.filter((r) => !short.has(r)), notImported };
}

/** The day an account's Plaid history starts: its first Plaid trade of a security, contribution, dividend or interest (a stray older cash move or transfer isn't). */
const CUTOVER = `(SELECT MIN(p.date) FROM investment_transactions p LEFT JOIN securities s ON s.id = p.security_id
  WHERE p.account_id = t.account_id AND p.source IS NULL AND ((p.type IN ('buy', 'sell') AND s.is_cash = 0 AND IFNULL(s.type, '') <> 'cash')
    OR (p.type = 'cash' AND (lower(p.subtype) IN ('contribution', 'interest') OR lower(p.subtype) LIKE '%dividend%'))))`;
const SETTLE = 'COALESCE(t.settle_date, t.date)';
const CONTRIBUTION = "t.type = 'cash' AND t.subtype IN ('contribution', 'prior year contribution')";
const DROP_UNUSED = `DELETE FROM securities WHERE id LIKE 'import:%' AND id NOT IN (SELECT security_id FROM investment_transactions WHERE security_id IS NOT NULL)
  AND id NOT IN (SELECT security_id FROM lot_entries)`;

/**
 * Drops imported rows Plaid's rows hold, each Plaid row standing for at most one (import_matches remembers the ones taken):
 * - a contribution: a Plaid deposit or transfer-in of its amount dated −1…+10 days from it (Plaid posts about 6 days later), oldest first;
 * - any other row settling on or after Plaid's first day (Plaid dates a trade by its settle date), or in the 7 days before with a Plaid row
 *   within 7 days (same security and shares to 4 decimals, amount within $1 of fees; a cash row by amount), nearest first.
 * A split is never dropped: Plaid's split rows are skipped (their quantities are unverified), so the report's is the only one applied.
 */
export function trimImported(db: Db, accountId: string | null): { covered: number; matched: number } {
  const mine = `t.source IS NOT NULL AND (? IS NULL OR t.account_id = ?) AND t.type <> 'split'`;
  const covered = db.prepare(`DELETE FROM investment_transactions AS t WHERE ${mine} AND NOT (${CONTRIBUTION}) AND ${SETTLE} >= ${CUTOVER}`)
    .run(accountId, accountId).changes;
  const pairs = (on: string, where: string, order: string) => db.prepare(`SELECT t.id, p.id AS plaid, t.account_id AS account FROM investment_transactions t
    JOIN investment_transactions p ON p.account_id = t.account_id AND p.source IS NULL AND p.id NOT IN (SELECT id FROM import_matches) AND ${on}
    WHERE ${mine} AND ${where} ORDER BY ${order}, t.id, p.id`).all(accountId, accountId) as { id: string; plaid: string; account: string }[];
  const all = [
    ...pairs(`((p.type = 'cash' AND p.subtype = 'deposit') OR p.type = 'transfer') AND p.amount_cents = t.amount_cents
      AND julianday(p.date) - julianday(t.date) BETWEEN -1 AND 10`, CONTRIBUTION, 't.date, p.date'),
    ...pairs(`abs(julianday(p.date) - julianday(${SETTLE})) <= 7 AND ((t.security_id IS NULL AND p.type IN ('cash', 'transfer') AND p.amount_cents = t.amount_cents)
      OR (p.security_id = t.security_id AND abs(p.quantity - t.quantity) < 1e-4 AND abs(p.amount_cents - t.amount_cents) <= 100))`,
    `NOT (${CONTRIBUTION}) AND ${SETTLE} >= date(${CUTOVER}, '-7 days')`, `abs(julianday(p.date) - julianday(${SETTLE}))`),
  ];
  const matched = oneToOne(all, (x) => x.id, (x) => x.plaid);
  const account = new Map(all.map((x) => [x.id, x.account]));
  for (const [id, plaid] of matched) {
    db.prepare('DELETE FROM investment_transactions WHERE id = ?').run(id);
    db.prepare('INSERT INTO import_matches (id, account_id) VALUES (?, ?)').run(plaid, account.get(id));
  }
  db.prepare(DROP_UNUSED).run();
  return { covered, matched: matched.size };
}

/** The security a ticker names for an account: held there, else used by its Plaid rows, else held anywhere, else used by any Plaid row; an import's own last. */
const pick = (db: Db) => db.prepare(`SELECT id FROM securities s WHERE upper(ticker) = @ticker AND is_cash = 0 AND IFNULL(type, '') <> 'cash'
  ORDER BY EXISTS (SELECT 1 FROM holdings h WHERE h.security_id = s.id AND h.account_id = @account) DESC,
    EXISTS (SELECT 1 FROM investment_transactions t WHERE t.security_id = s.id AND t.account_id = @account AND t.source IS NULL) DESC,
    EXISTS (SELECT 1 FROM holdings h WHERE h.security_id = s.id) DESC, EXISTS (SELECT 1 FROM investment_transactions t WHERE t.security_id = s.id AND t.source IS NULL) DESC,
    s.id LIKE 'import:%', s.id LIMIT 1`).pluck();

/** Once Plaid has a security for a ticker an import gave one of its own (import:…), the imported rows and entered lots move to it, so imported
 *  buys stay with Plaid's later sales; an import's security nothing uses any more goes. Runs before trimImported, so matching sees Plaid's ids. */
export function relinkImported(db: Db): void {
  const find = pick(db);
  for (const p of db.prepare(`SELECT DISTINCT x.account_id AS account, x.security_id AS id, s.ticker
    FROM (SELECT account_id, security_id FROM investment_transactions UNION SELECT account_id, security_id FROM lot_entries) x
    JOIN securities s ON s.id = x.security_id WHERE x.security_id LIKE 'import:%'`).all() as { account: string; id: string; ticker: string }[]) {
    const to = find.get({ ticker: p.ticker.toUpperCase(), account: p.account }) as string;
    if (to === p.id) continue;
    for (const table of ['investment_transactions', 'lot_entries']) db.prepare(`UPDATE ${table} SET security_id = ? WHERE account_id = ? AND security_id = ?`).run(to, p.account, p.id);
  }
  db.prepare(DROP_UNUSED).run();
}

class DryRun extends Error {}

/**
 * Replaces the account's imported rows with the report's rows Plaid's history doesn't hold, so lots, realized sales, investment income and Roth
 * contributions read them like Plaid's. Entered lots the imported purchases explain are set aside (load() in tax/lots.ts), not deleted.
 */
export function importBrokerHistory(db: Db, accountId: string, file: BrokerFile, today: string, nowIso: string, dryRun: boolean): BrokerImportResult {
  const account = db.prepare("SELECT subtype FROM accounts WHERE id = ? AND type = 'investment'").get(accountId) as { subtype: string | null } | undefined;
  if (!account) throw new ApiError(400, 'INVALID_REQUEST', 'accountId: not an investment account', 'accountId');
  let result: BrokerImportResult | undefined;
  try {
    db.transaction(() => {
      db.prepare("DELETE FROM investment_transactions WHERE account_id = ? AND source = 'broker'").run(accountId);
      db.prepare('DELETE FROM import_matches WHERE account_id = ?').run(accountId);
      const find = pick(db);
      // a sold-out ticker gets no type, so no prices are fetched for it
      const add = db.prepare('INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES (?, ?, ?, ?, 0, ?)');
      const insert = db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at, source, settle_date)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'broker', ?)`);
      const securities = new Map<string, string>();
      const labels = new Map<string, string>();
      const kinds = new Map<string, string>();
      for (const r of file.rows) {
        let sec = r.ticker === null ? null : securities.get(r.ticker) ?? null;
        if (r.ticker !== null && sec === null) {
          const found = find.get({ ticker: r.ticker, account: accountId }) as string | undefined;
          sec = found ?? `import:${r.ticker}`;
          if (!found) add.run(sec, r.label, r.ticker, r.option ? 'derivative' : null, nowIso);
          securities.set(r.ticker, sec);
          labels.set(sec, r.label);
        }
        const id = `bk:${createHash('sha256').update(`${accountId}\u001f${r.base}`).digest('hex').slice(0, 32)}`;
        kinds.set(id, r.kind);
        insert.run(id, accountId, sec, r.date, r.type, r.subtype, r.quantity, r.amountCents, nowIso, r.settle);
      }
      relinkImported(db);
      const trimmed = trimImported(db, accountId);
      // a lot for a received row the report no longer has (reworded, or Plaid's now) goes back to matching by its shares
      db.prepare('UPDATE lot_entries SET received_id = NULL WHERE account_id = ? AND received_id NOT IN (SELECT id FROM investment_transactions)').run(accountId);

      const kept = db.prepare("SELECT id, security_id AS securityId, type, quantity FROM investment_transactions WHERE account_id = ? AND source = 'broker'")
        .all(accountId) as { id: string; securityId: string | null; type: string; quantity: number }[];
      const ids = new Set(kept.map((r) => r.id));
      const counted = (db.prepare(`SELECT id, taxYear, cents FROM (${sources(db)})`).all() as { id: string; taxYear: number; cents: number }[]).filter((s) => ids.has(s.id));
      const years = new Map<number, number>();
      for (const c of counted) years.set(c.taxYear, (years.get(c.taxYear) ?? 0) + c.cents);
      const { superseded, tickerOf } = load(db, today);
      const built = buildLots(db, today);
      const held = db.prepare('SELECT quantity FROM holdings WHERE account_id = ? AND security_id = ?').pluck();
      result = {
        dryRun, plaidFrom: db.prepare(`SELECT ${CUTOVER} FROM (SELECT ? AS account_id) t`).pluck().get(accountId) as string | null,
        securities: [...new Set(kept.flatMap((r) => (r.securityId ? [r.securityId] : [])))].map((id) => {
          const mine = (x: { accountId: string; securityId: string }) => x.accountId === accountId && x.securityId === id;
          // partly: some held shares have no date and cost
          const status = built.mismatched.some(mine) ? 'unmatched' as const : built.lots.some((l) => mine(l) && l.status === 'unverified') ? 'partly' as const : 'verified' as const;
          const net = kept.filter((r) => r.securityId === id).reduce((a, r) => a + r.quantity, 0);
          return { securityId: id, label: labels.get(id) ?? id, importedShares: Math.abs(net) < TOLERANCE ? 0 : +net.toFixed(6),
            heldShares: (held.get(accountId, id) as number | undefined) ?? 0, status };
        }).sort((a, b) => a.label.localeCompare(b.label)),
        rows: kept.reduce<Record<string, number>>((m, r) => ({ ...m, [kinds.get(r.id)!]: (m[kinds.get(r.id)!] ?? 0) + 1 }), {}),
        contributions: [...years].sort(([a], [b]) => a - b).map(([taxYear, amountCents]) => ({ taxYear, amountCents })),
        rothAlreadyEntered: account.subtype === 'roth' ? kept.filter((r) => kinds.get(r.id) === 'contribution').length - counted.length : 0,
        notImported: [...file.notImported].sort(([a], [b]) => a.localeCompare(b)).map(([code, n]) => ({ code, count: n })),
        coveredByPlaid: trimmed.covered, boundaryMatched: trimmed.matched,
        supersededLots: superseded.filter((e) => e.accountId === accountId)
          .map((e) => ({ ticker: tickerOf(e.securityId), acquiredOn: e.acquiredOn, quantity: e.quantity, costCents: e.costCents })),
      };
      if (dryRun) throw new DryRun();
    })();
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  }
  return result!;
}

/**
 * Enters a lot for the account's received shares that have none, at the closing price of the day they arrived (the last trading day's, up to a
 * week back): right for a broker's reward share. The owner replaces it with their own (delete, then enter) for shares that kept an older cost.
 * A ticker with no price that week stays without a cost, as before.
 */
export async function valueReceived(db: Db, prices: PricePort, accountId: string, today: string): Promise<void> {
  const { received, tickerOf } = load(db, today);
  const type = db.prepare('SELECT type FROM securities WHERE id = ?').pluck();
  const closes = new Map<string, Promise<number | undefined>>();
  for (const r of received) {
    const ticker = tickerOf(r.securityId);
    const kind = type.get(r.securityId) as string | null;
    // a ticker with no type is priced only when the import made it (a sold-out stock); any other may name an unrelated one
    const priced = kind === null ? r.securityId.startsWith('import:') : PRICED_TYPES.includes(kind);
    if (r.accountId !== accountId || !r.imported || r.left < DUST || !ticker || !priced) continue;
    const key = `${ticker} ${r.date}`;
    if (!closes.has(key)) {
      closes.set(key, prices.dailyPrices(ticker, addDays(r.date, -7), r.date).then((rows) => rows.sort((x, y) => x.date.localeCompare(y.date)).at(-1)?.close, () => undefined));
    }
    const close = await closes.get(key);
    // read again after the wait: a repeated request or the owner may have entered the lot meanwhile
    const left = preHistoryRemainder(db, accountId, r.securityId, today, r.id);
    if (close === undefined || left < DUST) continue;
    db.prepare('INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents, received_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), accountId, r.securityId, r.date, left, Math.round(left * close * 100), r.id);
  }
}
