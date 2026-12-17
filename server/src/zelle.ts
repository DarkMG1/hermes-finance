import type { Db } from './db.ts';

const ZELLE = /^zelle\s+(?:payment|transfer)\s+(?:to|from)\s+(.+)$/i;

/** "Zelle - First" from bank text like "Zelle payment to FIRST LAST 123…"; null when the text names nobody. */
export function zellePayee(text: string): string | null {
  const rest = ZELLE.exec(text.trim())?.[1];
  if (!rest) return null;
  const word = rest.split(/[\s,]+/, 1)[0]!;
  const first = word.normalize().replace(/[^\p{L}'-]/gu, '');
  if (/\d/.test(word) || !/\p{L}/u.test(first)) return null;
  return `Zelle - ${first.charAt(0).toUpperCase()}${first.slice(1).toLowerCase()}`;
}

/** Names Zelle rows still showing the bank's text. Payees the owner set are left alone; running it again changes nothing. */
export function nameZellePayees(db: Db, nowIso: string): number {
  const rows = db.prepare(`SELECT id, bank_description AS text FROM transactions
    WHERE removed_at IS NULL AND payee_owner_set = 0 AND bank_description LIKE '%zelle%' AND (payee IS NULL OR payee = bank_description)`).all() as
    { id: string; text: string }[];
  const rename = db.prepare('UPDATE transactions SET payee = ?, updated_at = ? WHERE id = ?');
  let named = 0;
  for (const r of rows) {
    const payee = zellePayee(r.text);
    if (payee) named += rename.run(payee, nowIso, r.id).changes;
  }
  return named;
}
