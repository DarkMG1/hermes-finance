import type { RothContribution, TaxInputs, TaxScenario } from '@hermes/shared';
import type { Db } from '../db.ts';
import { filingDeadline } from './figures.ts';

export function getTaxInputs(db: Db, year: number): TaxInputs {
  const row = db.prepare(`SELECT tuition_cents AS tuitionCents, scholarships_cents AS scholarshipsCents, student_loan_interest_cents AS studentLoanInterestCents,
    k401_cents AS k401Cents, updated_at AS updatedAt FROM tax_inputs WHERE year = ?`).get(year) as Omit<TaxInputs, 'year'> | undefined;
  return { year, tuitionCents: null, scholarshipsCents: null, studentLoanInterestCents: null, k401Cents: null, updatedAt: null, ...row };
}

export function getScenario(db: Db, year: number): TaxScenario {
  const row = db.prepare(`SELECT move_date AS moveDate, move_to AS moveTo, relocation_cents AS relocationCents, bonus_cents AS bonusCents, k401_cents AS k401Cents,
    roth_cents AS rothCents, updated_at AS updatedAt FROM tax_scenarios WHERE year = ?`).get(year) as Omit<TaxScenario, 'year'> | undefined;
  return { year, moveDate: null, moveTo: null, relocationCents: null, bonusCents: null, k401Cents: null, rothCents: null, updatedAt: null, ...row };
}

const YEAR = "CAST(substr(t.date, 1, 4) AS INTEGER) - (IFNULL(t.subtype, '') = 'prior year contribution')";
const IMPORTED = "t.source IS NOT NULL AND t.type = 'cash' AND t.subtype IN ('contribution', 'prior year contribution')";

const ROTH = "FROM investment_transactions t JOIN accounts a ON a.id = t.account_id AND a.type = 'investment' AND a.subtype = 'roth'";

function matched(db: Db): string[] {
  const pairs = db.prepare(`SELECT t.id, 'hand:' || m.id AS entry, abs(julianday(m.date) - julianday(t.date)) AS gap, t.date ${ROTH}
    JOIN roth_contributions m ON m.transaction_id IS NULL AND m.amount_cents = -t.amount_cents AND m.tax_year = ${YEAR} AND abs(julianday(m.date) - julianday(t.date)) <= 7
    WHERE ${IMPORTED}
    UNION ALL SELECT t.id, o.id, abs(julianday(o.date) - julianday(t.date)), t.date ${ROTH}
    JOIN investment_transactions o ON o.account_id <> t.account_id AND o.type = 'transfer' AND o.amount_cents = -t.amount_cents
    JOIN accounts b ON b.id = o.account_id AND b.subtype = 'roth'
    WHERE t.type = 'transfer' AND t.amount_cents < 0 AND abs(julianday(o.date) - julianday(t.date)) <= 7
    ORDER BY gap, t.date, t.id, entry`).all() as { id: string; entry: string }[];
  const byEntry = oneToOne(pairs, (x) => x.entry, (x) => x.id);
  const covered = new Set(byEntry.values());
  const transfers = Map.groupBy(pairs.filter((x) => !x.entry.startsWith('hand:')), (x) => x.id);
  // Move a nearest match only when doing so covers another incoming transfer.
  const cover = (id: string, seen: Set<string>): boolean => transfers.get(id)!.some(({ entry }) => {
    if (seen.has(entry)) return false;
    seen.add(entry);
    const other = byEntry.get(entry);
    if (other !== undefined && !cover(other, seen)) return false;
    byEntry.set(entry, id);
    return true;
  });
  for (const id of transfers.keys()) if (!covered.has(id)) cover(id, new Set());
  return [...byEntry.values()];
}

/** Pairs taken in order, each side used once: left id → right id. */
export function oneToOne<T>(pairs: T[], left: (x: T) => string, right: (x: T) => string): Map<string, string> {
  const taken = new Map<string, string>();
  const used = new Set<string>();
  for (const x of pairs) {
    if (taken.has(left(x)) || used.has(right(x))) continue;
    taken.set(left(x), right(x));
    used.add(right(x));
  }
  return taken;
}

/** Plaid investment amounts are positive when cash leaves the account, so money coming into a Roth account is negative. A deposit, an
 *  imported contribution (a prior-year one counts for the year before; Plaid's own cash contribution rows are the broker's match) or a transfer-in (not a transfer out of another Roth account within a week, which only moves money between Roths) is a contribution source.
 *  An imported one the owner already entered by hand isn't. */
export const sources = (db: Db) => `SELECT t.id, t.date, -t.amount_cents AS cents, ${YEAR} AS taxYear ${ROTH}
  WHERE t.amount_cents < 0
    AND ((t.type = 'cash' AND t.subtype = 'deposit') OR (${IMPORTED}) OR t.type = 'transfer')
    AND t.id NOT IN (SELECT value FROM json_each('${JSON.stringify(matched(db)).replaceAll("'", "''")}'))`;

/** Suggestions follow their source on every read: a new one becomes a contribution for the year it was deposited, a changed one takes the new
 *  date and amount unless the owner edited either (the owner's tax year stays while the new date allows it), and one whose source is gone (or no longer qualifies) stops counting. */
export function listRothContributions(db: Db, taxYear: number): RothContribution[] {
  const SOURCES = sources(db);
  db.function('filing_deadline', { deterministic: true }, (taxYear) => filingDeadline(taxYear as number));
  db.prepare(`INSERT INTO roth_contributions AS r (id, date, amount_cents, tax_year, transaction_id)
    SELECT 'roth-' || id, date, cents, taxYear, id FROM (${SOURCES}) WHERE true
    ON CONFLICT(transaction_id) DO UPDATE SET date = excluded.date, amount_cents = excluded.amount_cents,
      tax_year = CASE WHEN r.tax_year = CAST(substr(excluded.date, 1, 4) AS INTEGER) - 1 AND excluded.date <= filing_deadline(r.tax_year)
        THEN r.tax_year ELSE excluded.tax_year END
    WHERE r.owner_edited = 0 AND (r.date <> excluded.date OR r.amount_cents <> excluded.amount_cents)`).run();
  return db.prepare(`SELECT id, date, amount_cents AS amountCents, tax_year AS taxYear, transaction_id AS transactionId FROM roth_contributions
    WHERE tax_year = ? AND dismissed = 0 AND (transaction_id IS NULL OR transaction_id IN (SELECT id FROM (${SOURCES})))
    ORDER BY date, id`).all(taxYear) as RothContribution[];
}
