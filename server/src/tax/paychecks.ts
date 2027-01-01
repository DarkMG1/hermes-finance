import type { JobDetail, PayStub, TaxScenario } from '@hermes/shared';
import { addDays } from '../days.ts';
import { vestEvents } from '../profile.ts';
import { bracketTax } from './federal.ts';
import { federalFigures, openYears, type FederalFigures } from './figures.ts';
import { days, hasLeft, median, payPeriods } from './schedule.ts';

/** One state's line on a paycheck; wagesCents: that state's wages when the stub prints them (null: the whole gross). */
export type PayLine = { state: string | null; withheldCents: number; wagesCents: number | null };
export type Paycheck = {
  date: string; grossCents: number; federalCents: number; states: PayLine[]; estimated: true;
  /** what was assumed to get this check (same text on every check it applies to); needsInput: an entry the owner is missing */
  assumption: string; needsInput: boolean;
  /** a bonus, relocation or vest, or a check from a job already left, not a regular check: a W-4 change never reaches it */
  oneOff?: true;
  /** a regular check on a schedule or pay days the owner has not confirmed: a second note, one an entry would clear */
  ask?: string;
};
export type PayContext = {
  figures: FederalFigures;
  /** the year's scenario when this job is the one it describes (bonus, relocation); else null */
  scenario: TaxScenario | null;
  /** the state lived in on a date */
  stateOn: (date: string) => string | null;
  /** a state's tax on a year of these wages alone (null: no figures for it) */
  stateTax: (code: string, annualCents: number) => number | null;
  stateSupplementalRate: (code: string) => number | null;
  /** the share of gross pay deferred pre-tax to a 401(k): an estimated W-4 withholds on the rest */
  deferralShare?: number;
};

/** A stub's state lines; a stub saved before them has its single state as one. */
export const stubLines = (s: PayStub): PayLine[] => (s.states?.length ? s.states : [{ state: s.state, withheldCents: s.stateCents, wagesCents: null }]);

/** IRS percentage method (Pub 15-T, 2020+ W-4) on a year of wages: the W-4's steps, or a standard W-4 without one. */
function w4Tax(job: JobDetail, annualCents: number, periods: number, f: FederalFigures): number {
  // shortcut: ignores FICA and other pre-tax deductions, as the projection's wages do
  const w = job.w4;
  if (w?.exempt) return 0;
  const status = w?.filingStatus === 'married_joint' ? 'marriedJoint' : 'single';
  // step 2's box: half the standard deduction and half-width brackets
  const half = w?.multipleJobs ? 2 : 1;
  const sd = (w?.filingStatus === 'head_of_household' ? f.standardDeduction.headOfHousehold : f.standardDeduction[status]) / half;
  const taxable = Math.max(0, annualCents + (w?.otherIncomeCents ?? 0) - (w?.deductionsCents ?? 0) - sd);
  const brackets = f.brackets[status].map(([top, rate]) => [top === null ? null : top / half, rate] as [number | null, number]);
  return Math.max(0, bracketTax(taxable, brackets) - (w?.dependentsCents ?? 0)) + (w?.extraWithholdingCents ?? 0) * periods;
}

const PER_YEAR = { weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12 };
const HOW = { weekly: 'every week', biweekly: 'every two weeks', semimonthly: 'twice a month', monthly: 'every month' };

/**
 * A job's paychecks in `year` not on a stub yet: every pay period of its schedule (stated, else the one proposed from its stubs) after its
 * latest regular stub (or from its start date when it has none) through its end date (the period the job ends in pays its days worked), at
 * the usual pay of its last 3 regular stubs (else the recorded yearly, monthly or hourly pay) and their withholding rates (else a
 * percentage-method estimate). A bonus stub sets none of these; nothing is projected on or after a stub marked final. A job starting after today is also
 * paid its relocation and signing bonus on its start date; the scenario's job its bonus in December; every job its RSU vests. Those are
 * withheld at the supplemental rates.
 */
export function futurePaychecks(job: JobDetail, stubs: PayStub[], year: number, today: string, ctx: PayContext): Paycheck[] {
  // a job that's over still owes the checks for its last periods worked
  if (job.status === 'declined' || (job.status === 'past' && !(job.endDate && stubs.length))) return [];
  const start = `${year}-01-01`;
  const end = job.endDate && job.endDate < `${year}-12-31` ? job.endDate : `${year}-12-31`;
  const name = job.employer;
  const sorted = stubs.toSorted((a, b) => a.payDate.localeCompare(b.payDate));
  const regular = sorted.filter((s) => s.kind === 'regular');
  const last = regular.at(-1);
  const hasPeriod = regular.some((s) => s.periodEnd);
  // the earliest stub marked final is the cutoff, as on the job screen
  const final = sorted.find((s) => s.kind === 'final');
  // a job that's over whose regular stubs print no period: how far its last stub paid is unknown, so it is taken as the last
  const left = hasLeft(job, today);
  if (stubs.length && left && !hasPeriod) return [];
  const schedule = job.paySchedule ?? job.proposedPaySchedule ?? 'biweekly';
  const periods = PER_YEAR[schedule];
  const gross = last ? median(regular.slice(-3).map((s) => s.grossCents)) : Math.round((job.baseCents ?? (job.monthlyCents !== null ? job.monthlyCents * 12
    : job.hourlyCents !== null && job.hoursPerWeek !== null ? job.hourlyCents * job.hoursPerWeek * 52 : 0)) / periods);
  const annual = gross * periods;
  // a job with regular stubs keeps its latest one's state lines (each state's wages as the same share of gross); a new job pays in its work
  // state, else where the owner lives
  const linesOn = (date: string) => (last ? stubLines(last).map((l) => ({ state: l.state, wages: l.wagesCents === null || !last.grossCents ? null : l.wagesCents / last.grossCents }))
    : [{ state: job.state ?? ctx.stateOn(date), wages: null }]);

  const recent = regular.filter((s) => s.grossCents > 0).slice(-3);
  const avg = (part: (s: PayStub) => number) => recent.reduce((a, s) => a + part(s) / s.grossCents, 0) / recent.length;
  const fedRate = recent.length ? avg((s) => s.federalCents)
    : annual ? w4Tax(job, Math.round(annual * (1 - (ctx.deferralShare ?? 0))), periods, ctx.figures) / annual : 0;
  const stateRate = (code: string | null) => (recent.length ? avg((s) => stubLines(s).find((l) => l.state === code)?.withheldCents ?? 0)
    : code && annual ? (ctx.stateTax(code, annual) ?? 0) / annual : 0);
  const check = (date: string, grossCents: number, fed: number, rate: (code: string | null) => number, assumption: string, needsInput = false): Paycheck => ({
    date, grossCents, federalCents: Math.round(grossCents * fed), estimated: true, assumption, needsInput,
    states: linesOn(date).map((l) => ({ state: l.state, withheldCents: Math.round(grossCents * rate(l.state)), wagesCents: l.wages === null ? null : Math.round(grossCents * l.wages) })),
  });

  const notes = [`${name}: paid ${HOW[schedule]}; future checks ${last ? 'at the usual pay of the last 3 regular stubs' : 'from the recorded pay'}, for work through ${end}`];
  if (!recent.length) notes.push(`Estimated withholding: ${job.w4 ? 'from its W-4' : 'a standard W-4'} by the IRS percentage method${ctx.deferralShare ? ', after pre-tax 401(k)' : ''}`);
  else notes.push(`${name}: withholding at the last 3 stubs' rates (at their 401(k) contributions)`);
  const out: Paycheck[] = [];
  if (gross > 0) {
    if (!last && !job.startDate) notes.push(`${name}: no start date or pay stubs, so pay before ${today} isn't counted`);
    if (last && !hasPeriod) notes.push(`${name}: no stub prints its pay period, so each check is taken to pay through its payday`);
    const jobEnd = job.endDate ?? '9999-12-31';
    const begin = job.startDate ?? today;
    for (const p of payPeriods(schedule, job.payDays ?? job.proposedPayDays ?? null, regular, begin)) {
      // a stub marked final stops pay dated on or after it; checks before it that were never saved are still owed
      const from = p.since ?? p.from;
      const first = !last && begin > from ? begin : from;
      if (p.date > `${year}-12-31` || first > jobEnd || (final && p.date >= final.payDate)) break;
      if (p.date < start || p.from > p.to) continue;
      // a job with no stub yet started inside its first period, or in the period of a payday that fell before its start (paid at this period's daily rate)
      const worked = (days(first, jobEnd < p.to ? jobEnd : p.to) + 1) / (days(p.from, p.to) + 1);
      for (const { state: code } of linesOn(p.date)) if (!recent.length && code && ctx.stateTax(code, annual) === null) notes.push(`No ${code} figures: state withholding not estimated`);
      out.push(check(p.date, Math.round(gross * worked), fedRate, stateRate, ''));
    }
  } else if (!final && !last) {
    out.push(check(end, 0, 0, () => 0, `${name}: no pay recorded, so no paychecks counted`, true));
  }
  const note = [...new Set(notes)].join('; ');
  // a schedule proposed from the stubs, or stated without the days it needs (the 15th and last, or the latest pay date's day, are assumed)
  const ask = !job.paySchedule ? `Confirm how often ${name} pays` : !job.payDays && periods < 26 ? `Confirm which days ${name} pays` : undefined;
  for (const c of out) if (!c.assumption) Object.assign(c, { assumption: note, needsInput: !last && !job.startDate, ...(left && { oneOff: true }), ...(ask && { ask }) });

  // supplemental pay stops with a final stub too
  const until = final && final.payDate <= end ? addDays(final.payDate, -1) : end;
  const supplemental = (date: string, cents: number | null, what: string) => {
    if (!cents || date <= today || date < start || date > until) return;
    out.push({ ...check(date, cents, ctx.figures.supplementalRate, (code) => (code ? ctx.stateSupplementalRate(code) ?? stateRate(code) : 0),
      `${name}: ${what}, withheld at the supplemental rate`), oneOff: true });
  };
  if (job.startDate) {
    const s = ctx.scenario?.relocationCents ?? null;
    supplemental(job.startDate, s ?? job.relocationCents, `relocation ${s === null ? 'as recorded on the job' : 'from the scenario'} paid on the start date`);
    supplemental(job.startDate, job.signingBonusCents, 'signing bonus paid on the start date');
  }
  if (ctx.scenario) {
    const s = ctx.scenario.bonusCents;
    const target = job.bonusTargetPct !== null && job.baseCents !== null ? Math.round(job.baseCents * job.bonusTargetPct / 100) : null;
    supplemental(`${year}-12-15`, s ?? target, `bonus ${s === null ? 'at the target' : 'from the scenario'} paid in December`);
  }
  for (const g of job.grants.filter((x) => x.kind === 'rsu')) {
    for (const v of vestEvents(g, today > `${year - 1}-12-31` ? today : `${year - 1}-12-31`, 1000)) {
      if (v.valueCents === null && v.date <= until) out.push(check(v.date, 0, 0, () => 0, `${name}: an RSU vest on ${v.date} has no value recorded, so it isn't counted`, true));
      else supplemental(v.date, v.valueCents, "RSU vests valued at the grant's value");
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** The newest regular stub of a job that has left with no stub marked final, while a regular check is still projected for it in a year
 *  still open (last year until its filing deadline, this year, the next): the owner is asked whether that stub is the final one. */
export function suggestFinalStub(job: JobDetail, today: string): string | undefined {
  const newest = job.stubs.find((s) => s.kind === 'regular');
  if (!newest || !hasLeft(job, today) || job.stubs.some((s) => s.kind === 'final')) return undefined;
  const year = Number(today.slice(0, 4));
  const ctx = { figures: federalFigures(year).figures, scenario: null, stateOn: () => null, stateTax: () => null, stateSupplementalRate: () => null };
  // without its supplemental pay, a check with pay on it is a regular one
  const bare = { ...job, grants: [], signingBonusCents: null, relocationCents: null };
  return openYears(today).some((y) => futurePaychecks(bare, job.stubs, y, today, ctx).some((c) => c.grossCents > 0)) ? newest.id : undefined;
}
