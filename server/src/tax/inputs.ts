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

/** Imported contributions the owner already entered by hand: each entry (no source) stands for at most one, the nearest with its amount and tax year within a week. */
function enteredByHand(db: Db): string[] {
  const pairs = db.prepare(`SELECT t.id, m.id AS entry, abs(julianday(m.date) - julianday(t.date)) AS gap FROM investment_transactions t
    JOIN roth_contributions m ON m.transaction_id IS NULL AND m.amount_cents = -t.amount_cents AND m.tax_year = ${YEAR} AND abs(julianday(m.date) - julianday(t.date)) <= 7
    WHERE ${IMPORTED} ORDER BY gap, t.date, t.id, m.id`).all() as { id: string; entry: string }[];
  return [...oneToOne(pairs, (x) => x.id, (x) => x.entry).keys()];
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
export const sources = (db: Db) => `SELECT t.id, t.date, -t.amount_cents AS cents, ${YEAR} AS taxYear
  FROM investment_transactions t JOIN accounts a ON a.id = t.account_id
  WHERE a.type = 'investment' AND a.subtype = 'roth' AND t.amount_cents < 0
    AND ((t.type = 'cash' AND t.subtype = 'deposit') OR (${IMPORTED}) OR t.type = 'transfer')
    AND NOT (t.type = 'transfer' AND EXISTS (SELECT 1 FROM investment_transactions o JOIN accounts b ON b.id = o.account_id
      WHERE b.subtype = 'roth' AND o.account_id <> t.account_id AND o.type = 'transfer' AND o.amount_cents = -t.amount_cents
        AND abs(julianday(o.date) - julianday(t.date)) <= 7))
    AND t.id NOT IN (SELECT value FROM json_each('${JSON.stringify(enteredByHand(db)).replaceAll("'", "''")}'))`;

/** Suggestions follow their source on every read: a new one becomes a contribution for the year it was deposited, a changed one takes the new
 *  date and amount unless the owner edited either (the owner's tax year stays while the new date allows it), and one whose source is gone (or no longer qualifies) stops counting. */
function suggestRoth(db: Db): void {
  const SOURCES = sources(db);
  db.prepare(`INSERT INTO roth_contributions (id, date, amount_cents, tax_year, transaction_id)
    SELECT 'roth-' || s.id, s.date, s.cents, s.taxYear, s.id FROM (${SOURCES}) s
    WHERE NOT EXISTS (SELECT 1 FROM roth_contributions r WHERE r.transaction_id = s.id)`).run();
  db.function('filing_deadline', { deterministic: true }, (taxYear) => filingDeadline(taxYear as number));
  db.prepare(`UPDATE roth_contributions AS r SET date = s.date, amount_cents = s.cents,
      tax_year = CASE WHEN r.tax_year = CAST(substr(s.date, 1, 4) AS INTEGER) - 1 AND s.date <= filing_deadline(r.tax_year) THEN r.tax_year ELSE s.taxYear END
    FROM (${SOURCES}) s WHERE r.transaction_id = s.id AND r.owner_edited = 0 AND (r.date <> s.date OR r.amount_cents <> s.cents)`).run();
}

export function listRothContributions(db: Db, taxYear: number): RothContribution[] {
  suggestRoth(db);
  const SOURCES = sources(db);
  return db.prepare(`SELECT id, date, amount_cents AS amountCents, tax_year AS taxYear, transaction_id AS transactionId FROM roth_contributions
    WHERE tax_year = ? AND dismissed = 0 AND (transaction_id IS NULL OR transaction_id IN (SELECT id FROM (${SOURCES})))
    ORDER BY date, id`).all(taxYear) as RothContribution[];
}
