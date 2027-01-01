import type { TaxScenario } from '@hermes/shared';
import { addDays } from '../days.ts';
import type { Deps } from '../deps.ts';
import { ApiError } from '../errors.ts';
import { getJob, getProfile, getReturn, listJobs, payStubs } from '../profile.ts';
import { advise, usd } from './advice.ts';
import { computeFederal } from './federal.ts';
import { federalFigures, openYears, stateFigures } from './figures.ts';
import { getScenario, getTaxInputs } from './inputs.ts';
import { buildLots, planSales, SHELTERED } from './lots.ts';
import { futurePaychecks, stubLines, type Paycheck } from './paychecks.ts';
import { hasLeft } from './schedule.ts';
import { computeState, type Residency, type StateInput } from './state.ts';
import type { ReturnResult, TaxNote, TaxProjection, WhatIf } from './types.ts';

export type { TaxProjection, WhatIf };

export { openYears };

const PAYOUT = 'dividend';
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
const line = (r: ReturnResult, key: string) => r.lines.find((l) => l.key === key)?.cents ?? 0;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** What a year's returns cost after refundable credits: savings compare this, so a withholding change can't look like a saving. */
export const liability = (returns: ReturnResult[]) => sum(returns.filter((r) => r.supported), (r) => r.withheldCents - r.balanceCents);

type Options = { advice?: boolean; harvest?: boolean };
const METHOD = { fifo: 'FIFO', hifo: 'highest cost first', specific: 'specific lots' } as const;

function capEstimates(checks: Paycheck[], through: string, missing: number) {
  const covered = checks.filter((p) => p.date <= through && p.grossCents);
  const estimated = sum(covered, (p) => p.grossCents);
  if (estimated <= missing) return checks;
  let total = 0, allocated = 0;
  for (const p of covered) {
    total += p.grossCents;
    const gross = Math.round(total * missing / estimated) - allocated;
    allocated += gross;
    const scale = (cents: number) => Math.round(cents * gross / p.grossCents);
    p.federalCents = scale(p.federalCents);
    for (const l of p.states) {
      l.withheldCents = scale(l.withheldCents);
      if (l.wagesCents !== null) l.wagesCents = scale(l.wagesCents);
    }
    p.grossCents = gross;
  }
  return checks.filter((p) => p.grossCents || !covered.includes(p));
}

/** Advice is computed only for the plain projection (no change), and never inside its own what-ifs; `harvest: false` skips the sale what-ifs. */
function assemble(deps: Deps, year: number, today: string, change: WhatIf = {}, opts?: Options) {
  const { db } = deps;
  // needsInput: the owner can clear it by entering something
  const notes: TaxNote[] = [];
  const note = (text: string, needsInput = false) => { if (!notes.some((n) => n.text === text)) notes.push({ text, needsInput }); };
  const ask = (text: string) => note(text, true);
  const thisYear = Number(today.slice(0, 4));
  if (year > thisYear + 1) throw new ApiError(400, 'INVALID_REQUEST', 'year: at most next year', 'year');
  const future = year > thisYear;
  const start = `${year}-01-01`, end = `${year}-12-31`;

  // Who and where
  const profile = getProfile(db);
  const home = profile.state;
  const filingStatus = profile.filingStatus ?? 'single';
  if (!profile.filingStatus) ask('No filing status in the profile: single assumed');
  if (profile.claimedAsDependent === null) ask('Dependent status not set: assumes no one can claim you');
  if (profile.fullTimeStudent === null) ask('Student status not set: assumes not a full-time student');
  if (future) note('Student and dependent status: assumes the same as this year');
  const claimable = profile.claimedAsDependent ?? false;
  const stored = getScenario(db, year);
  const merged = { ...stored, ...change.scenario };
  const scenario: TaxScenario | null = future ? merged : null;
  // the move counts in any year (it stays editable once its year starts); the scenario's other inputs are next year's only
  const move = merged.moveDate && merged.moveTo ? { date: merged.moveDate, to: merged.moveTo } : null;
  const residency: Residency = [
    ...(home && (!move || move.date > start) ? [{ code: home, from: start, to: move ? addDays(move.date, -1) : end }] : []),
    ...(move ? [{ code: move.to, from: move.date, to: end }] : []),
  ];
  if (move) note(`Scenario: moving to ${move.to} on ${move.date}`);
  if (!home) ask(move ? 'No home state in the profile: no resident state return before the move'
    : 'No home state in the profile: no resident state return; pay is taxed only where it was earned');
  const others = (o: object) => Object.entries(o).some(([k, v]) => k !== 'moveDate' && k !== 'moveTo' && k !== 'year' && k !== 'updatedAt' && v !== null && v !== undefined);
  if (!future && (others(stored) || (change.scenario && others(change.scenario)))) {
    note(`Scenario pay and contribution inputs apply to next year only: ignored for ${year}`);
  }
  const stateOn = (date: string) => residency.find((p) => p.from <= date && date <= p.to)?.code ?? null;

  // Figures
  const fed = federalFigures(year);
  if (fed.fallback) note(`${fed.year} federal figures used for ${year} until published`);
  const models = new Map<string, ReturnType<typeof stateFigures>>();
  const modelOf = (code: string) => {
    if (!models.has(code)) {
      const m = stateFigures(deps.config.stateTaxFile, year, code);
      if (m?.fallback) note(`${m.year} ${code} figures used for ${year} until published`);
      models.set(code, m);
    }
    return models.get(code)!;
  };
  const stateInput = (code: string, items: StateInput['incomeByPeriod'], withheldCents: number, otherStateTaxCents: number): StateInput =>
    ({ code, residency, incomeByPeriod: items, totalIncomeCents: sum(items.filter((i) => !i.extra), (i) => i.wagesCents + i.investmentCents), claimable, withheldCents, otherStateTaxCents });

  // Owner inputs: blank is 0, said so
  const inputs = getTaxInputs(db, year);
  const blank = (v: number | null, msg: string) => { if (v === null) ask(msg); return v ?? 0; };

  // Pay: stubs so far (with any earlier pay their year-to-date shows), then the future paychecks of current and accepted jobs (and any job paid
  // this year); the scenario's bonus and relocation go to the job starting latest
  const inYear = (s: { payDate: string }) => s.payDate >= start && s.payDate <= end;
  const allJobs = listJobs(db).map((j) => getJob(db, j.id, today)!);
  // a past job's last check can land in the year after its last stub
  const jobs = allJobs.filter((j) => j.status === 'current' || j.status === 'accepted' || j.stubs.some(inYear)
    || (j.status === 'past' && j.endDate && j.stubs.some((s) => s.payDate.startsWith(`${year - 1}-`))));
  const offers = allJobs.filter((j) => j.status === 'offered' && !jobs.includes(j));
  if (offers.length) note(`Offers not accepted are not counted: ${offers.map((j) => j.employer).join(', ')}`);
  const scenarioJob = jobs.filter((j) => j.status !== 'declined' && j.status !== 'past').sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? ''))[0];
  const stubs = payStubs(db, { from: start, to: end }).stubs;
  const assigned = stubs.filter((s) => s.jobId !== null);
  if (stubs.length > assigned.length) ask(`${plural(stubs.length - assigned.length, 'pay stub')} not assigned to a job: not counted`);
  const ytd = jobs.map((j) => {
    const last = j.stubs.filter((s) => inYear(s) && s.ytdGrossCents !== null)
      .sort((a, b) => b.payDate.localeCompare(a.payDate) || b.ytdGrossCents! - a.ytdGrossCents!)[0];
    if (!last) return null;
    const mine = j.stubs.filter((s) => s.payDate >= start && s.payDate <= last.payDate);
    const missing = last.ytdGrossCents! - sum(mine, (s) => s.grossCents);
    // rounding or a small correction is not a doubled stub: it takes over half the smallest stub that paid anything
    if (-missing > Math.min(...mine.map((s) => s.grossCents).filter(Boolean)) / 2) ask(`${j.employer}: its pay stubs add up to more than the latest stub's year-to-date; one may be saved twice`);
    return { last, date: mine.at(-1)!.payDate, missing: Math.max(0, missing) };
  });
  const paychecks = (deferralShare: number) => jobs.map((j) => futurePaychecks(j, j.stubs, year, today, {
    figures: fed.figures, scenario: j === scenarioJob ? scenario : null, stateOn, deferralShare,
    stateTax: (code, annual) => {
      const m = modelOf(code);
      return m && computeState({ ...stateInput(code, [{ wagesCents: annual, investmentCents: 0, sourceState: code, date: start }], 0, 0),
        residency: [{ code, from: start, to: end }] }, m.model).taxCents;
    },
    stateSupplementalRate: (code) => modelOf(code)?.model.supplementalRate ?? null,
  })).map((checks, i) => {
    const total = ytd[i];
    return total ? capEstimates(checks, total.last.payDate, total.missing) : checks;
  });
  const beforeChecks = notes.length;
  const checks = paychecks(0);
  const fallbackNotes = notes.splice(beforeChecks);
  const earlier = jobs.flatMap((j, i) => {
    if (!ytd[i]) return [];
    const { last, date, missing } = ytd[i];
    const gap = missing - sum(checks[i]!.filter((p) => p.date <= last.payDate), (p) => p.grossCents);
    if (gap <= 0) return [];
    return [{ date, grossCents: gap, federalCents: 0,
      states: stubLines(last).map((l) => ({ state: l.state, withheldCents: 0, wagesCents: l.wagesCents === null || !last.grossCents ? null : Math.round(l.wagesCents * gap / last.grossCents) })),
      assumption: `${j.employer}: ${usd(gap)} earlier pay not in Hermes (from the stub's year-to-date); its withholding isn't counted` }];
  });
  for (const e of earlier) note(e.assumption);
  notes.push(...fallbackNotes);
  let projected = checks.flat();
  const gross = sum(assigned, (s) => s.grossCents) + sum(earlier, (e) => e.grossCents) + sum(projected, (p) => p.grossCents);
  const k401 = Math.min(gross, blank((scenario ?? inputs).k401Cents, `No 401(k) contributions entered for ${year}`));
  // pre-tax 401(k) lowers the wages a W-4 withholds on
  if (k401) projected = paychecks(k401 / gross).flat();
  for (const p of projected) {
    note(p.assumption, p.needsInput);
    if (p.ask) ask(p.ask);
  }
  if (!future && jobs.some((j) => !hasLeft(j, today) && !j.stubs.some((s) => s.kind === 'final') && j.bonusTargetPct && (j.startDate ?? '') <= end)) note('Bonuses not paid yet this year are not projected');
  const pay = [...assigned.map((s) => ({ ...s, date: s.payDate, states: stubLines(s) })), ...earlier, ...projected].map((p) => {
    if (p.states.every((l) => l.state) || p.grossCents === 0) return p;
    ask(home ? `Pay stub state not recorded; counted as ${home}` : 'Pay with no state recorded and no home state: its state tax is not counted');
    return { ...p, states: p.states.map((l) => ({ ...l, state: l.state ?? home })) };
  });
  if (!gross) ask(`No pay stubs or jobs paying in ${year}: no wages counted`);
  else note('Other pre-tax deductions (health insurance, HSA) are not taken off wages');

  const tuitionCents = blank(inputs.tuitionCents, 'No tuition entered: education credit not counted');
  const scholarshipsCents = blank(inputs.scholarshipsCents, 'No scholarships entered');
  const studentLoanInterestCents = blank(inputs.studentLoanInterestCents, 'No student loan interest entered');

  // Investment income in taxable accounts (next year: this year's again, same dates): dividends and short-term capital gain distributions are
  // ordinary dividends, long-term distributions long-term gains, interest interest
  const incomeYear = future ? thisYear : year;
  const cash = (db.prepare(`SELECT t.date, -t.amount_cents AS cents, lower(t.subtype) AS kind, a.subtype FROM investment_transactions t JOIN accounts a ON a.id = t.account_id
    WHERE a.type = 'investment' AND t.type = 'cash' AND (lower(t.subtype) LIKE ? OR lower(t.subtype) = 'interest' OR lower(t.subtype) LIKE '%capital gain%')
      AND t.date BETWEEN ? AND ?`)
    .all(`%${PAYOUT}%`, `${incomeYear}-01-01`, `${incomeYear}-12-31`) as { date: string; cents: number; kind: string; subtype: string | null }[])
    .filter((d) => !SHELTERED.has((d.subtype ?? '').toLowerCase())).map((d) => ({ date: `${year}${d.date.slice(4)}`, cents: d.cents, kind: d.kind }));
  // by the bank's date: the owner moving a row's date doesn't move its interest to another year
  const bank = db.prepare(`SELECT COALESCE(t.bank_date, t.date) AS date, t.amount_cents AS cents, a.subtype FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE a.type = 'depository' AND t.removed_at IS NULL AND t.pending = 0 AND t.amount_cents > 0
      AND t.plaid_category = 'INCOME_INTEREST_EARNED' AND COALESCE(t.bank_date, t.date) BETWEEN ? AND ?`).all(`${incomeYear}-01-01`, `${incomeYear}-12-31`) as { date: string; cents: number; subtype: string | null }[];
  cash.push(...bank.filter((d) => !SHELTERED.has((d.subtype ?? '').toLowerCase())).map((d) => ({ date: `${year}${d.date.slice(4)}`, cents: d.cents, kind: 'interest' })));
  const longDist = cash.filter((d) => d.kind.includes('capital gain') && d.kind.includes('long'));
  const interest = cash.filter((d) => d.kind === 'interest');
  const divs = cash.filter((d) => !longDist.includes(d) && !interest.includes(d));
  if (divs.length) note('Dividends counted as ordinary unless the broker marks them qualified');
  if (cash.some((d) => d.kind.includes('capital gain'))) note('Capital gain distributions: long-term counted as long-term gains, short-term as ordinary dividends');
  const divTotal = sum(divs, (d) => d.cents);
  const divNote = future ? `Next year's dividends = this year's so far (${usd(divTotal)} through ${today})` : null;
  if (divNote) note(divNote);
  else if (year === thisYear) note(`Dividends after ${today} not projected`);
  if (future && (interest.length || longDist.length)) note(`Next year's interest and capital gain distributions = this year's so far (through ${today})`);
  note(`Bank interest: what the bank feed marks as interest${year === thisYear ? ` through ${today}` : ''}`);

  const lots = buildLots(db, today);
  for (const m of lots.mismatched) ask(`${m.ticker ?? m.securityId}: the trade history adds up to more shares than are held, so its lots are unverified`);
  const planned = change.sell?.length
    ? year < thisYear ? { sales: [], blocked: `${year} is over: a sale now counts in ${thisYear}`, washedBySold: false } : planSales(db, lots, change.sell, future ? start : today)
    : { sales: [], blocked: null, washedBySold: false };
  for (const s of change.sell ?? []) {
    const method = lots.methods[s.accountId] ?? 'fifo';
    if (s.lotIds?.length && method !== 'specific') note(`Lots chosen ignored: account matches by ${METHOD[method]}`);
  }
  if (planned.blocked) note(`Proposed sale not counted: ${planned.blocked}`);
  else if (planned.sales.length) {
    note(`Proposed sale on ${planned.sales[0]!.date} at the last synced price; a buy of the same security in the 30 days after would wash a loss`);
    if (future) note(`Sale counted on Jan 1 of ${year} for the holding period`);
    if (planned.washedBySold) note('Shares bought in the 30 days before and already sold count as wash-sale replacements: the disallowed loss would move to that earlier sale');
  }
  const sales = [...lots.sales.filter((s) => s.date >= start && s.date <= end), ...planned.sales];
  const unknown = sales.filter((s) => s.taxable && s.term === 'unknown').length;
  if (unknown) ask(`${plural(unknown, 'sale')} of shares bought before the trade history: cost unknown — enter their cost on the Tax screen`);

  // last year: its return, else its projection while it hasn't happened yet (carryover, and the safe harbor's prior-year tax)
  const prior = getReturn(db, year - 1, 'federal');
  const priorProjection = !prior && future ? assemble(deps, year - 1, today).federal : null;
  let carryover = { shortCents: 0, longCents: 0 };
  if (prior && (prior.capitalLossCarryoverShortCents !== null || prior.capitalLossCarryoverLongCents !== null)) {
    carryover = { shortCents: prior.capitalLossCarryoverShortCents ?? 0, longCents: prior.capitalLossCarryoverLongCents ?? 0 };
  } else if (prior?.capitalLossCarryoverCents) {
    carryover = { shortCents: 0, longCents: prior.capitalLossCarryoverCents };
    ask('Prior-year carryover total treated as long-term');
  } else if (priorProjection) {
    carryover = priorProjection.unusedCarryover;
    if (carryover.shortCents || carryover.longCents) note(`Capital loss carryover from the ${year - 1} projection (its assumptions apply)`);
  } else if (!prior) ask(`No ${year - 1} federal return: no capital loss carryover counted`);
  // the safe harbor's prior-year tax is after refundable credits; a saved return's total tax is before them
  const priorTax = priorProjection ? Math.max(0, priorProjection.taxCents - line(priorProjection, 'refundableCredits')) : prior?.totalTaxCents ?? null;
  const priorAgi = priorProjection ? line(priorProjection, 'agi') : prior?.agiCents ?? null;
  if (priorProjection) note(`Safe harbor uses the ${year - 1} projected tax until its return is filed`);

  // Federal
  const extra = change.extraWithholdingCents ?? 0;
  const count = projected.filter((p) => p.grossCents).length;
  const paySource = count ? 'pay stubs and projected paychecks' : 'pay stubs';
  const projectedNote = (what: string) => count ? `Includes ${what} ${plural(count, 'projected paycheck')} (estimated)` : undefined;
  const extraNote = extra ? `Includes ${usd(extra)} extra withholding (what-if)` : undefined;
  const earlierNote = earlier.length ? `Includes ${usd(sum(earlier, (e) => e.grossCents))} earlier pay from stubs' year-to-date` : undefined;
  const federal = computeFederal({
    filingStatus, claimable, fullTimeStudent: profile.fullTimeStudent ?? false, wagesCents: gross, interestCents: sum(interest, (d) => d.cents),
    ordinaryDividendsCents: divTotal, qualifiedDividendsCents: sum(divs.filter((d) => d.kind === 'qualified dividend'), (d) => d.cents), capitalGainDistributionsCents: sum(longDist, (d) => d.cents), sales, carryover, studentLoanInterestCents,
    k401PreTaxCents: k401, tuitionCents, scholarshipsCents, aotcYearsUsed: null,
    withheldCents: sum(pay, (p) => p.federalCents) + extra,
    priorYearTaxCents: priorTax, priorYearAgiCents: priorAgi,
    sources: { wagesCents: paySource, withheldCents: paySource,
      figures: `IRS figures for ${fed.year}`, ...(future && { ordinaryDividendsCents: `${incomeYear} dividends repeated` }),
      ...(priorProjection && { priorYearTaxCents: `${year - 1} projection` }) },
    assumptions: {
      wagesCents: [projectedNote('pay on'), earlierNote].filter(Boolean).join('; ') || undefined, ordinaryDividendsCents: divNote ?? undefined,
      withheldCents: [projectedNote('withholding on'), extraNote].filter(Boolean).join('; ') || undefined,
      priorYearTaxCents: prior ? 'The return\'s total tax, before any refundable credits' : undefined,
    },
  }, fed.figures);

  // States: pay sourced where earned, investment income where lived; the federal adjustments (401(k), student loan interest) come off wages
  const adjustments = k401 - line(federal, 'studentLoanInterest');
  const share = gross ? Math.max(0, gross - adjustments) / gross : 1;
  const gains = [...sales.filter((s) => s.taxable).map((s) => ({ cents: s.proceedsCents - s.costCents + s.washDisallowedCents, date: s.date })), ...longDist]
    .map((g) => ({ wagesCents: 0, investmentCents: g.cents, sourceState: null, date: g.date }));
  // each check's share rounded on the running total, so the wages add up to the adjusted gross to the cent
  let paid = 0;
  const resident = (code: string | null, date: string) => residency.some((r) => r.code === code && r.from <= date && date <= r.to);
  const payItems = (p: (typeof pay)[number]): StateInput['incomeByPeriod'] => {
    const wagesCents = -Math.round(paid * share) + Math.round((paid += p.grossCents) * share);
    const [first, ...rest] = p.states;
    const item = (cents: number, sourceState: string | null) => ({ wagesCents: cents, investmentCents: 0, sourceState, date: p.date });
    // the first line's state taxes its printed wages (else all of them), the rest of the pay only where lived; each further line taxes its own
    // printed wages, else all of them (a resident state's line taxes all wages); printed wages are already net of pre-tax deductions
    const own = Math.min(first?.wagesCents ?? wagesCents, wagesCents);
    for (const l of rest) {
      if (first?.state && !resident(first.state, p.date) && !resident(l.state, p.date) && l.wagesCents === null) {
        ask(`${first.state} and ${l.state} both tax the same pay (no ${l.state} wages on the stub); no credit between two nonresident returns is counted`);
      }
    }
    return [item(own, first?.state ?? null), ...(own === wagesCents ? [] : [item(wagesCents - own, null)]),
      ...rest.map((l) => ({ ...item(Math.min(l.wagesCents ?? wagesCents, wagesCents), l.state), extra: true as const }))];
  };
  const items: StateInput['incomeByPeriod'] = [
    ...pay.flatMap(payItems),
    ...cash.filter((d) => !longDist.includes(d)).map((d) => ({ wagesCents: 0, investmentCents: d.cents, sourceState: null, date: d.date })),
    ...gains,
  ];
  // the part of an adjustment the wages can't absorb (student loan interest above them) comes off the rest of the income at year end
  if (adjustments > gross) items.push({ wagesCents: 0, investmentCents: gross - adjustments, sourceState: null, date: end });
  // the federal loss limit and carryover spread over the gains and losses by size, on their own dates (at year end when there are none)
  let adjust = line(federal, 'capitalGain') - sum(gains, (g) => g.investmentCents);
  let weight = sum(gains, (g) => Math.abs(g.investmentCents));
  if (adjust && !weight) items.push({ wagesCents: 0, investmentCents: adjust, sourceState: null, date: end });
  // a break-even sale has no weight: skipping it keeps 0/0 out of the totals
  for (const g of gains) {
    if (!g.investmentCents) continue;
    const part = Math.round(adjust * Math.abs(g.investmentCents) / weight);
    weight -= Math.abs(g.investmentCents);
    adjust -= part;
    g.investmentCents += part;
  }
  const codes = [...new Set([...residency.map((p) => p.code), ...pay.flatMap((p) => p.states.map((l) => l.state)).filter((c): c is string => !!c).sort()])];
  if (adjustments && codes.length) note('State follows the federal adjustments (401(k), student loan interest)');
  if (scholarshipsCents > tuitionCents && codes.length) note('Taxable scholarships not included in state income');
  const projectedIn = (code: string) => pay.some((p) => 'estimated' in p && p.grossCents && p.states.some((l) => l.state === code));
  const state = (code: string, other: number) =>
    computeState({ ...stateInput(code, items, sum(pay, (p) => sum(p.states.filter((l) => l.state === code), (l) => l.withheldCents)), other),
      withheldSource: projectedIn(code) ? 'pay stubs and projected paychecks' : 'pay stubs',
      withheldAssumption: projectedIn(code) ? 'Includes withholding on projected paychecks (estimated)' : undefined },
    modelOf(code)?.model ?? null);
  // credit for another state's tax: its tax on the income both states tax, as a share of what it taxes
  const first = new Map(codes.map((c) => [c, state(c, 0)]));
  const shared = new Map<string, number>();
  const states = codes.map((code) => {
    const other = sum(codes.filter((c) => c !== code), (c) => {
      const doubled = sum(items.filter((i) => i.sourceState === c && resident(code, i.date)),
        (i) => i.wagesCents + i.investmentCents);
      const source = first.get(c)!;
      const taxed = line(source, 'stateIncome');
      if (doubled <= 0 || taxed <= 0) return 0;
      const previous = shared.get(c) ?? 0;
      const total = Math.min(previous + doubled, taxed);
      shared.set(c, total);
      return Math.round(source.taxCents * total / taxed) - Math.round(source.taxCents * previous / taxed);
    });
    return other ? state(code, other) : first.get(code)!;
  });

  // a state with no figures has no tax to add: the total leaves it out and says so
  const returns = [federal, ...states];
  const missing = states.filter((r) => !r.supported).map((r) => r.jurisdiction);
  for (const c of missing) note(`${c} not supported: its tax isn't in the total`);
  const projection: TaxProjection = {
    year, openYears: openYears(today), asOf: today, complete: !missing.length,
    combinedBalanceCents: sum(returns.filter((r) => r.supported), (r) => r.balanceCents), returns, assumptions: [], notes,
    figures: { federalYear: fed.year, fallback: fed.fallback }, waysToSave: [], headsUp: [],
  };
  if (opts && opts.advice !== false && !Object.keys(change).length) {
    const delta = (ch: WhatIf) => {
      const a = assemble(deps, year, today, ch);
      return a.planned.blocked ? null : { savedCents: liability(projection.returns) - liability(a.projection.returns), sales: a.planned.sales };
    };
    const regular = projected.filter((x) => x.grossCents && !x.oneOff && x.date > today).map((x) => x.grossCents);
    Object.assign(projection, advise({
      db, year, projection, fed: fed.figures, safeHarborCents: federal.safeHarborCents, claimable, filingStatus, birthYear: profile.birthYear, inputs, scenario, move,
      lots: lots.lots, remainingPaychecks: regular.length, smallestPaycheckCents: regular.length ? Math.min(...regular) : 0, stateModel: (code) => modelOf(code)?.model ?? null, delta,
      harvest: opts.harvest ?? true,
    }, today));
    for (const c of missing) note(`Withholding alerts skip ${c}: its tax isn't known`);
  }
  projection.assumptions = notes.map((n) => n.text);
  return { projection, planned, federal };
}

export const project = (deps: Deps, year: number, today: string, change?: WhatIf, opts: Options = {}): TaxProjection =>
  assemble(deps, year, today, change, opts).projection;

/** The projection before and after a change; a blocked sale changes nothing. deltaCents is the change in the combined balance (+ better). */
export function whatIf(deps: Deps, year: number, today: string, change: WhatIf) {
  const moveDate = change.scenario?.moveDate;
  if (moveDate && Number(moveDate.slice(0, 4)) !== year) throw new ApiError(400, 'INVALID_REQUEST', 'change.scenario.moveDate: must be within the year', 'change.scenario.moveDate');
  const before = assemble(deps, year, today).projection;
  const { projection, planned: { blocked, sales } } = assemble(deps, year, today, change);
  const after = blocked ? before : projection;
  return { before, after, deltaCents: after.combinedBalanceCents - before.combinedBalanceCents, blocked, sales };
}
