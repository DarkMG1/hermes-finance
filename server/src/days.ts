import type { SpendingQuery } from '@hermes/shared';

/** The owner's day: the date in the process time zone (the TZ env var). */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** A yyyy-MM-dd day moved by n calendar days. */
export function addDays(day: string, n: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

export function periodRange(q: SpendingQuery): { from: string; toExclusive: string } {
  const from = q.date + (q.period === 'year' ? '-01-01' : '-01');
  const end = new Date(from);
  end.setUTCMonth(end.getUTCMonth() + (q.period === 'year' ? 12 : 1));
  return { from, toExclusive: Number.isNaN(end.getTime()) ? from : end.toISOString().slice(0, 10) };
}
