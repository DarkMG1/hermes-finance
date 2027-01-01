import { test } from 'node:test';
import assert from 'node:assert/strict';
import { payPeriods, proposePayDays, proposeSchedule, scheduleFromPeriod } from '../src/tax/schedule.ts';

const both = (dates: string[], job: Parameters<typeof proposeSchedule>[0] = { baseCents: 100, monthlyCents: null }) => {
  const s = proposeSchedule(job, dates);
  return [s, proposePayDays(s, dates)];
};

test('the proposal: no stubs, weekly, every two weeks', () => {
  assert.deepEqual(both([]), ['biweekly', null]);
  assert.deepEqual(both([], { baseCents: null, monthlyCents: 300000 }), ['monthly', null]);
  assert.deepEqual(both(['2026-03-06']), ['biweekly', null]);
  assert.deepEqual(both(['2026-01-09', '2026-01-23', '2026-02-06', '2026-02-20', '2026-03-06']), ['biweekly', null]);
  assert.deepEqual(both(['2026-11-06', '2026-11-13', '2026-11-20']), ['weekly', null]);
  // an off-cycle regular stub: a gap of 3 or 4 days rules out twice a month, and nothing else fits
  assert.deepEqual(both(['2026-07-24', '2026-08-07', '2026-08-10']), ['biweekly', null]);
  assert.deepEqual(both(['2026-11-06', '2026-11-20', '2026-11-24']), ['biweekly', null]);
});

test('the proposal: twice a month, also when weekends moved the pay earlier', () => {
  assert.deepEqual(both(['2026-01-15', '2026-01-31', '2026-02-15', '2026-02-28', '2026-03-15']), ['semimonthly', [15, 31]]);
  assert.deepEqual(both(['2026-01-15', '2026-01-30', '2026-02-13', '2026-02-27', '2026-03-13']), ['semimonthly', [15, 31]]);
  assert.deepEqual(both(['2026-10-15', '2026-10-31', '2026-11-15']), ['semimonthly', [15, 31]]);
  // three such stubs exactly 14 days apart cannot be told from every two weeks; the owner states it
  assert.deepEqual(both(['2026-02-13', '2026-02-27', '2026-03-13']), ['biweekly', null]);
  // 13 and the last day are 18 apart: no pay days are proposed, so a stated semimonthly falls back to the 15th and the last day
  assert.equal(proposePayDays('semimonthly', ['2026-02-13', '2026-02-27', '2026-03-13']), null);
});

test('the proposal: monthly, with month-end pay staying on the last day', () => {
  assert.deepEqual(both(['2026-01-30', '2026-02-27']), ['monthly', [31]], 'both Fridays before a weekend month end');
  assert.deepEqual(both(['2026-01-25', '2026-02-25']), ['monthly', [25]]);
  assert.deepEqual(both(['2026-06-01', '2026-07-01', '2026-07-31']), ['monthly', [1]], '08-01 is a Saturday');
  assert.deepEqual(both(['2026-01-30', '2026-03-02']), ['monthly', [2]], 'a tie goes to the latest stub');
});

const take = (n: number, ...a: Parameters<typeof payPeriods>) => {
  const out = [];
  for (const p of payPeriods(...a)) { out.push(p); if (out.length === n) break; }
  return out;
};
const P = (date: string, from: string, to: string) => ({ date, from, to });
const S = (payDate: string, periodEnd: string | null = null) => ({ payDate, periodEnd });

test('weekly and every two weeks count days from the latest regular stub', () => {
  assert.deepEqual(take(2, 'biweekly', null, [], '2026-06-01'), [P('2026-06-15', '2026-06-01', '2026-06-14'), P('2026-06-29', '2026-06-15', '2026-06-28')]);
  assert.deepEqual(take(1, 'biweekly', null, [S('2026-03-06')], 'x'), [P('2026-03-20', '2026-03-07', '2026-03-20')]);
  assert.deepEqual(take(1, 'biweekly', null, [S('2026-02-27', '2026-02-22'), S('2026-03-13', '2026-03-08')], 'x'), [P('2026-03-27', '2026-03-09', '2026-03-22')]);
  // the stub that prints its period was paid a day early; the periods keep stepping 14 days
  assert.deepEqual(take(1, 'biweekly', null, [S('2026-03-12', '2026-03-08'), S('2026-03-27')], 'x'), [P('2026-04-10', '2026-03-23', '2026-04-05')]);
  assert.deepEqual(take(1, 'weekly', null, [S('2026-11-20', '2026-11-15')], 'x'), [P('2026-11-27', '2026-11-16', '2026-11-22')]);
});

test('twice a month and monthly step on the pay days, weekends move to Friday, an early stub stands for its payday', () => {
  const semi = take(5, 'semimonthly', [15, 31], [S('2026-03-13')], 'x');   // 03-13 stood for Sunday 03-15
  assert.deepEqual(semi.map((p) => p.date), ['2026-03-31', '2026-04-15', '2026-04-30', '2026-05-15', '2026-05-29']);
  assert.deepEqual([semi[0], semi[4]], [P('2026-03-31', '2026-03-16', '2026-03-31'), P('2026-05-29', '2026-05-16', '2026-05-31')]);
  assert.deepEqual(take(4, 'monthly', [31], [S('2026-01-30'), S('2026-02-27')], 'x').map((p) => p.date), ['2026-03-31', '2026-04-30', '2026-05-29', '2026-06-30']);
  assert.equal(take(1, 'monthly', [31], [S('2026-03-30')], 'x')[0]!.date, '2026-04-30', 'not a second check on 03-31');
  assert.deepEqual(take(2, 'monthly', [1], [], '2026-06-01'), [P('2026-07-01', '2026-06-01', '2026-06-30'), P('2026-07-31', '2026-07-01', '2026-07-31')]);
  assert.deepEqual(take(2, 'monthly', null, [], '2026-01-31'), [P('2026-02-27', '2026-01-31', '2026-02-27'), P('2026-03-31', '2026-02-28', '2026-03-30')]);
  // day 30 in February; semimonthly with no days
  assert.deepEqual(take(2, 'monthly', [30], [S('2026-01-30')], 'x').map((p) => p.date), ['2026-02-27', '2026-03-30']);
  assert.deepEqual(take(2, 'semimonthly', null, [], '2026-06-01').map((p) => p.date), ['2026-06-15', '2026-06-30']);
  // no stub: a calendar period is the whole one before its payday, also when the job started inside it
  assert.deepEqual(take(1, 'semimonthly', [15, 31], [], '2026-06-01'), [P('2026-06-15', '2026-05-31', '2026-06-14')]);
  assert.deepEqual(take(1, 'monthly', [31], [], '2026-06-15'), [P('2026-06-30', '2026-05-31', '2026-06-29')]);
  // the 1st of February is a Sunday, paid Friday 01-30, before the start on Saturday 01-31: no such check
  assert.deepEqual(take(2, 'semimonthly', [1, 16], [], '2026-01-31'), [{ ...P('2026-02-16', '2026-02-01', '2026-02-15'), since: '2026-01-16' }, P('2026-02-27', '2026-02-16', '2026-02-28')]);
  // monthly on the 1st from Friday 01-30: the skipped payday's period (from 01-01) is owed on the next check
  assert.deepEqual(take(2, 'monthly', [1], [], '2026-01-30'), [{ ...P('2026-02-27', '2026-02-01', '2026-02-28'), since: '2026-01-01' }, P('2026-04-01', '2026-03-01', '2026-03-31')]);
  // 2028-01-01 is a Saturday: paid in the earlier tax year
  assert.equal(take(1, 'monthly', [1], [S('2027-12-01')], 'x')[0]!.date, '2027-12-31');
});

test('calendar periods come from the printed ones, by pay day', () => {
  // periods from the 31st to the 30th: February's 28th does not shorten them
  assert.deepEqual(take(2, 'monthly', [5], [S('2026-02-05', '2026-01-30'), S('2026-03-05', '2026-02-28')], 'x'),
    [P('2026-04-03', '2026-03-01', '2026-03-30'), P('2026-05-05', '2026-03-31', '2026-04-30')]);
  // every printed period ends on a month's last day: the month's last day
  assert.deepEqual(take(2, 'monthly', [25], [S('2026-01-25', '2026-01-31'), S('2026-02-25', '2026-02-28')], 'x'),
    [P('2026-03-25', '2026-03-01', '2026-03-31'), P('2026-04-24', '2026-04-01', '2026-04-30')]);
  const five = [S('2026-01-15', '2026-01-10'), S('2026-01-31', '2026-01-26'), S('2026-02-15', '2026-02-10'), S('2026-02-28', '2026-02-23'), S('2026-03-15', '2026-03-10')];
  const two = [P('2026-03-31', '2026-03-11', '2026-03-26'), P('2026-04-15', '2026-03-27', '2026-04-10')];
  assert.deepEqual(take(2, 'semimonthly', [15, 31], five, 'x'), two);
  // a printed calendar half (to the 15th or the last day): the pay day with none printed pays the other half
  assert.deepEqual(take(1, 'semimonthly', [15, 31], [S('2026-03-13', '2026-02-28')], 'x'), [P('2026-03-31', '2026-03-01', '2026-03-15')]);
  assert.deepEqual(take(3, 'semimonthly', [15, 31], [S('2026-01-15', '2025-12-31')], 'x'),
    [P('2026-01-30', '2026-01-01', '2026-01-15'), P('2026-02-13', '2026-01-16', '2026-01-31'), P('2026-02-27', '2026-02-01', '2026-02-15')]);
  // only one pay day's stub prints a period, not a calendar half: the other ends as many days before its payday
  assert.deepEqual(take(2, 'semimonthly', [15, 31], [S('2026-03-15', '2026-03-10')], 'x'), two);
});

test('a printed period says the schedule only when it is plain', () => {
  const f = scheduleFromPeriod;
  assert.deepEqual([f('2026-03-01', '2026-03-07'), f('2026-03-02', '2026-03-15'), f('2026-03-01', '2026-03-15'), f('2026-02-16', '2026-02-28'), f('2026-03-16', '2026-03-31')],
    ['weekly', 'biweekly', 'semimonthly', 'semimonthly', 'semimonthly']);
  assert.deepEqual([f('2026-03-01', '2026-03-31'), f('2026-02-01', '2026-02-28'), f('2026-03-05', '2026-03-19'), f(null, '2026-03-15'), f('2026-01-01', '2026-12-31')],
    ['monthly', 'monthly', null, null, null]);
  // 13 to 16 days say twice a month only from the 1st or 16th, or to the 15th or the month's last day
  assert.deepEqual([f('2026-03-03', '2026-03-15'), f('2026-03-16', '2026-03-30'), f('2026-03-10', '2026-03-24'), f('2026-03-01', '2026-03-13'), f('2026-03-01', '2026-03-08')],
    ['semimonthly', 'semimonthly', null, 'semimonthly', null]);
  // a whole calendar half is twice a month even at 14 days (a leap February); 14 days with one end on a half's edge stay every two weeks
  assert.deepEqual([f('2028-02-16', '2028-02-29'), f('2026-03-02', '2026-03-15'), f('2026-03-01', '2026-03-14')], ['semimonthly', 'biweekly', 'biweekly']);
});

test('reversed pay days preserve printed halves across leap day', () => {
  const printed = [S('2028-01-14', '2027-12-31'), S('2028-01-31', '2028-01-15')];
  assert.deepEqual(take(3, 'semimonthly', [31, 15], printed, '2027-12-01'), [
    P('2028-02-15', '2028-01-16', '2028-01-31'), P('2028-02-29', '2028-02-01', '2028-02-15'), P('2028-03-15', '2028-02-16', '2028-02-29'),
  ]);
});

test('a period spanning months is not a calendar half', () => {
  assert.equal(scheduleFromPeriod('2026-01-16', '2026-02-28'), null);
  assert.equal(scheduleFromPeriod('2026-01-01', '2026-02-15'), null);
});

test('the proposal: days of the month are a circle, so a 1st paid early on the last days of the month before is still the 1st', () => {
  // 08-01 is a Saturday (paid 07-31), 08-16 a Sunday (paid 08-14)
  assert.deepEqual(both(['2026-07-16', '2026-07-31', '2026-08-14', '2026-09-01']), ['semimonthly', [1, 16]]);
  assert.deepEqual(both(['2026-07-01', '2026-07-16', '2026-07-31']), ['semimonthly', [1, 16]]);
  assert.deepEqual(both(['2026-06-01', '2026-06-16', '2026-07-01', '2026-07-16', '2026-07-31', '2026-08-14', '2026-09-01']), ['semimonthly', [1, 16]]);
  // 02-01 is a Sunday: Friday 01-30 opposite a 16th is the 1st paid early, not the last day
  assert.deepEqual(both(['2026-01-16', '2026-01-30', '2026-02-16']), ['semimonthly', [1, 16]]);
  // 04-01 is a Wednesday: Tuesday 03-31 is the last day
  assert.deepEqual(both(['2026-03-16', '2026-03-31', '2026-04-16']), ['semimonthly', [16, 31]]);
  // the 15th and the last day around a short February (01-31 and 02-28 are Sundays): gaps of 14, 17, 11 and 17 days
  assert.deepEqual(both(['2027-01-15', '2027-01-29', '2027-02-15', '2027-02-26', '2027-03-15']), ['semimonthly', [15, 31]]);
  // the 15th and the 30th: two stubs dated the 30th when the 31st was a weekday (03-31 a Tuesday, 07-31 a Friday), none the 31st
  const thirtieth = ['2026-03-30', '2026-04-15', '2026-04-30', '2026-05-15', '2026-05-29', '2026-06-15', '2026-06-30', '2026-07-15', '2026-07-30'];
  assert.deepEqual(both(thirtieth), ['semimonthly', [15, 30]]);
  assert.deepEqual(both([...thirtieth, '2026-08-14', '2026-08-31']), ['semimonthly', [15, 31]]);
  // one such stub is enough: 03-30 is a Monday, and the 15th and last day would have paid Tuesday 03-31
  assert.deepEqual(both(['2026-03-13', '2026-03-30', '2026-04-15', '2026-04-30']), ['semimonthly', [15, 30]]);
  // 01-31 is a Saturday: Friday 01-30 is what the last day would pay too, so nothing says the 30th
  assert.deepEqual(both(['2026-01-15', '2026-01-30', '2026-02-13', '2026-02-27']), ['semimonthly', [15, 31]]);
});

test('the proposal: monthly up to 34 days apart, on the latest day of its dates taken as a circle', () => {
  // the 25th was a Sunday in January (paid Friday 01-23): 33 days
  assert.deepEqual(both(['2026-01-23', '2026-02-25']), ['monthly', [25]]);
  // 03-01 was a Sunday (paid Friday 02-27)
  assert.deepEqual(both(['2026-02-27', '2026-04-01']), ['monthly', [1]]);
  assert.deepEqual(both(['2026-03-13', '2026-04-15']), ['monthly', [15]]);
  // pay only moves earlier: the 15th, not the mode or the latest stub's 13th
  assert.deepEqual(both(['2026-01-15', '2026-02-13']), ['monthly', [15]]);
  // 2027-05-01 is a Saturday (paid 04-30) and 08-01 a Sunday (paid 07-30)
  assert.deepEqual(both(['2027-04-30', '2027-06-01', '2027-07-01', '2027-07-30']), ['monthly', [1]]);
});

test("the proposal: the latest regular stub's printed period says it before the gaps do", () => {
  const job = { baseCents: 100, monthlyCents: null };
  assert.equal(proposeSchedule(job, ['2026-03-06'], { periodStart: '2026-02-01', periodEnd: '2026-02-28' }), 'monthly');
  assert.equal(proposeSchedule(job, ['2026-02-20', '2026-03-06'], { periodStart: '2026-02-16', periodEnd: '2026-02-28' }), 'semimonthly');
  assert.equal(proposeSchedule(job, ['2026-02-27', '2026-03-06'], { periodStart: null, periodEnd: '2026-02-28' }), 'weekly', 'no plain period: the gaps');
});
