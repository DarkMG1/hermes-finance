import type { Job, PaySchedule, PayStub } from '@hermes/shared';
import { addDays } from '../days.ts';

export const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
export const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor((xs.length - 1) / 2)]!;
const weekday = (day: string) => new Date(day).getUTCDay();
const monthEnd = (day: string) => addDays(day, 1).endsWith('-01');
/** The day of the month a pay date stands for: 31 for the month's last day, also when that is a weekend and the pay came on the Friday. */
const nominal = (day: string) => (monthEnd(day) || (weekday(day) === 5 && (monthEnd(addDays(day, 1)) || monthEnd(addDays(day, 2)))) ? 31 : Number(day.slice(8)));

/** A Friday before a weekend 1st: the 1st paid early. */
const early1 = (day: string) => weekday(day) === 5 && (addDays(day, 1).endsWith('-01') || addDays(day, 2).endsWith('-01'));

/** The pay dates' days of the month on a circle where the last day (0) meets the 1st (a 1st paid early lands on the last days of the month
 *  before), cut at its `n` widest gaps: each run's first and last day, in order of the last. Pay moves earlier, never later, so a run's last
 *  day is its pay day. Null with fewer than `n` different days. */
function runs(payDates: string[], n: number): { first: number; last: number }[] | null {
  const ps = [...new Set(payDates.map((d) => nominal(d) % 31))].sort((a, b) => a - b);
  if (ps.length < n) return null;
  const gap = (i: number) => (ps[(i + 1) % ps.length]! - ps[i]! + 30) % 31 + 1;
  const cuts = ps.map((_, i) => i).sort((a, b) => gap(b) - gap(a) || b - a).slice(0, n).sort((a, b) => a - b);
  return cuts.map((c, k) => ({ first: ps[(cuts[(k + n - 1) % n]! + 1) % ps.length]!, last: ps[c]! }));
}

/** Twice-a-month pay days: two runs of days, each within 3 days and their pay days 14 to 17 days apart either way round; else null. */
function twoDays(payDates: string[]): number[] | null {
  const r = runs(payDates, 2);
  if (!r || r.some((x) => (x.last - x.first + 31) % 31 > 3)) return null;
  const [a, b] = [r[0]!.last, r[1]!.last];
  if (b - a < 14 || b - a > 17) return null;
  if (a) return [a, b];
  // the run at the month's end: its dates are those not in the other run
  const ends = payDates.filter((d) => (nominal(d) % 31 - r[1]!.first + 31) % 31 > b - r[1]!.first);
  // opposite a 16th or later, Fridays before a weekend 1st are the 1st paid early (the 1st and 16th), not the last day
  if (b >= 16 && ends.every(early1)) return [1, b];
  // the 30th, not the last day: paid on a 30th when the 31st was a weekday (the last day would have paid then), and never on a 31st
  const on30 = ends.some((d) => d.endsWith('-30') && addDays(d, 2).endsWith('-01') && weekday(d) < 5);
  return [b, on30 && !ends.some((d) => d.endsWith('-31')) ? 30 : 31];
}

/** The schedule a stub's printed period makes plain: a calendar half (1st to 15th, 16th to the last day) is twice a month whatever its
 *  length; else by its length with both ends counted, 13 to 16 days being twice a month only on a half's edge; else null. */
export function scheduleFromPeriod(periodStart: string | null, periodEnd: string | null): PaySchedule | null {
  if (!periodStart || !periodEnd) return null;
  const n = days(periodStart, periodEnd) + 1;
  if ((periodStart.endsWith('-01') && periodEnd.endsWith('-15')) || (periodStart.endsWith('-16') && monthEnd(periodEnd))) return 'semimonthly';
  if (n === 7) return 'weekly';
  if (n === 14) return 'biweekly';
  if (n >= 13 && n <= 16 && (/-(01|16)$/.test(periodStart) || periodEnd.endsWith('-15') || monthEnd(periodEnd))) return 'semimonthly';
  return n >= 28 && n <= 31 ? 'monthly' : null;
}

/** The schedule a job's regular stubs suggest, a guess shown to the owner until they confirm one: what the latest one's printed period
 *  makes plain, else from their pay dates (oldest first). */
export function proposeSchedule(job: Pick<Job, 'baseCents' | 'monthlyCents'>, payDates: string[], latest?: Pick<PayStub, 'periodStart' | 'periodEnd'>): PaySchedule {
  const printed = latest && scheduleFromPeriod(latest.periodStart, latest.periodEnd);
  if (printed) return printed;
  const gaps = payDates.slice(1).map((d, i) => days(payDates[i]!, d));
  if (!gaps.length) return job.baseCents === null && job.monthlyCents !== null ? 'monthly' : 'biweekly';
  const all = (from: number, to: number) => gaps.every((g) => g >= from && g <= to);
  if (all(7, 7)) return 'weekly';
  if (all(14, 14)) return 'biweekly';
  // the 15th and the last day are 11 days apart around a short February
  if (all(11, 19) && twoDays(payDates)) return 'semimonthly';
  const gap = median(gaps);
  // a monthly payday moved off a weekend one month and not the next: up to 34 days
  return gap >= 6 && gap <= 8 ? 'weekly' : gap >= 27 && gap <= 34 ? 'monthly' : 'biweekly';
}

/** The pay days of the month those dates suggest for a semimonthly (two) or monthly (one: the latest day of its dates on the circle) schedule. */
export function proposePayDays(schedule: PaySchedule, payDates: string[]): number[] | null {
  if (schedule === 'semimonthly') return twoDays(payDates);
  if (schedule !== 'monthly' || !payDates.length) return null;
  return [runs(payDates, 1)![0]!.last || 31];
}

export const hasLeft = (job: Pick<Job, 'status' | 'endDate'>, today: string): boolean => job.status === 'past' || (job.endDate ?? today) < today;

/** date: the payday; from..to: the days it pays; since: where its pay starts when that is before `from` (the period of a payday skipped before it) */
export type PayPeriod = { date: string; from: string; to: string; since?: string };

/**
 * A schedule's pay periods after the job's latest regular stub (`regular`, oldest first), or from `start` when it has none; endless.
 * Weekly and biweekly count days from that stub's pay date; a period ends whole periods after the latest printed one (on its payday when none
 * is printed). Semimonthly and monthly pay on `payDays` of each month (31: the last day; else the 15th and last, or the anchor's day), on the
 * Friday before a weekend; the latest stub stands for the pay day nearest its date. Their periods end on the same day of the month as the
 * printed ones for that pay day (the largest, so February's 28th never shortens a 30th; the last day when every one ends on one), the pay
 * day with none the other calendar half when the printed one is a half, else as many days before its payday as the other's. A job with no
 * regular stub is paid through the day before each payday, each period starting at the payday before (its first may start before `start`).
 */
export function* payPeriods(schedule: PaySchedule, payDays: number[] | null, regular: Pick<PayStub, 'payDate' | 'periodEnd'>[], start: string): Generator<PayPeriod> {
  const last = regular.at(-1);
  const anchor = last?.payDate ?? start;
  const printed = regular.filter((s) => s.periodEnd);
  const ref = printed.at(-1);
  // payday number k as the schedule names it, the number the latest stub stands for (else the last one not after `start`), and k's period end
  let nom: (k: number) => string;
  let at = 0;
  let end: (k: number) => string;
  if (schedule === 'weekly' || schedule === 'biweekly') {
    const step = schedule === 'weekly' ? 7 : 14;
    nom = (k) => addDays(anchor, step * k);
    end = (k) => (ref ? addDays(ref.periodEnd!, step * Math.round(days(ref.payDate, nom(k)) / step)) : nom(k));
  } else {
    const ds = (payDays ?? (schedule === 'semimonthly' ? [15, 31] : [Number(anchor.slice(8))])).toSorted((a, b) => a - b);
    const n = ds.length;
    const monthOf = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
    const dayIn = (month: number, d: number) => new Date(Date.UTC(Math.floor(month / 12), month % 12, Math.min(d, new Date(Date.UTC(Math.floor(month / 12), month % 12 + 1, 0)).getUTCDate()))).toISOString().slice(0, 10);
    // k counts pay days from year 0: month k / n, pay day k % n
    nom = (k) => dayIn(Math.floor(k / n), ds[k % n]!);
    const near = (day: string) => {
      let best = monthOf(day) * n - 1;
      for (let k = best + 1; k <= best + n + 1; k++) if (Math.abs(days(nom(k), day)) <= Math.abs(days(nom(best), day))) best = k;
      return best;
    };
    at = last ? near(last.payDate) : monthOf(start) * n - 1 + ds.filter((_, i) => nom(monthOf(start) * n + i) <= start).length;
    end = (k) => {
      const slot = printed.filter((s) => (near(s.payDate) - k) % n === 0);
      const s = slot.at(-1);
      if (!s) {
        if (!ref) return nom(k);
        const e = ref.periodEnd!;
        // a printed calendar half (to the 15th or the last day): the pay day with none printed pays the other half
        if (n === 2 && (e.endsWith('-15') || monthEnd(e))) {
          const half = monthOf(e) * 2 + Number(monthEnd(e)) + k - near(ref.payDate);
          return dayIn(Math.floor(half / 2), half % 2 ? 31 : 15);
        }
        return addDays(nom(k), -days(e, nom(near(ref.payDate))));
      }
      const d = slot.every((x) => monthEnd(x.periodEnd!)) ? 31 : Math.max(...slot.map((x) => Number(x.periodEnd!.slice(8))));
      return dayIn(Math.floor(k / n) - (Math.floor(near(s.payDate) / n) - monthOf(s.periodEnd!)), d);
    };
  }
  const calendar = schedule === 'semimonthly' || schedule === 'monthly';
  let from = last ? addDays(last.periodEnd ?? end(at), 1) : nom(at);
  let since: string | undefined;
  for (let k = at + 1; ; k++) {
    const day = nom(k);
    const to = last ? end(k) : addDays(day, -1);
    const date = calendar ? addDays(day, -[2, 0, 0, 0, 0, 0, 1][weekday(day)]!) : day;
    // a payday moved to on or before the start date pays nothing: its days go on the next check
    if (last || date > start) {
      yield { date, from, to, ...(since && { since }) };
      since = undefined;
    } else since ??= from;
    from = addDays(to, 1);
  }
}
