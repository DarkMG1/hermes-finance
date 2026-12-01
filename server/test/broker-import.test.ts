import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { parseBrokerCsv, relinkImported, trimImported } from '../src/broker-import.ts';
import { syncItem } from '../src/sync/run.ts';
import { listRothContributions } from '../src/tax/inputs.ts';
import { buildLots } from '../src/tax/lots.ts';
import { project, whatIf } from '../src/tax/projection.ts';
import { AUTH, makeTestDeps, seedAccount, seedItem } from './helpers.ts';

const TODAY = '2026-03-15';
const HEADER = '"Activity Date","Process Date","Settle Date","Instrument","Description","Trans Code","Quantity","Price","Amount"';
const END = ['""', '"","","","","","","","","","Synthetic disclaimer text, not advice."'];
const row = (date: string, instrument: string, description: string, code: string, quantity: string, price: string, amount: string, settle = date) =>
  [date, date, settle, instrument, description, code, quantity, price, amount].map((f) => `"${f}"`).join(',');
const csv = (...rows: string[]) => [HEADER, ...rows, ...END].join('\n');
const CALL = 'SYNA 1/16/2026 Call $20.00';
// newest first, like the export; SYNA splits 2-for-1, SYNC has shares received with no cost, an option opens, partly closes and expires
const BROKERAGE = [
  HEADER,
  row('2/1/2026', 'SYNA', 'Synthetic Alpha ETF\nCUSIP: 000000001', 'Buy', '1', '$700.00', '($700.00)'),
  row('1/20/2026', 'SYNB', 'Synthetic Beta Corp\nCUSIP: 000000002', 'Sell', '10', '$40.00', '$400.00'),
  row('1/16/2026', 'SYNA', `Option Expiration for ${CALL}`, 'OEXP', '4S', '', ''),
  row('1/15/2026', 'SYNA', 'Synthetic Alpha ETF\nCUSIP: 000000001', 'Sell', '3', '$450.10', '$1,350.30'),
  row('1/5/2026', 'SYNA', 'Synthetic Alpha ETF\nCUSIP: 000000001', 'CDIV', '', '', '$1.25'),
  row('12/1/2025', 'SYNA', CALL, 'STC', '2', '$0.80', '$160.00'),
  row('11/3/2025', 'SYNA', CALL, 'BTO', '6', '$0.52', '($315.00)'),
  row('10/1/2025', 'SYNA', 'SYNA 1/16/2026 Put $10.00', 'STO', '1', '$0.30', '$30.00'),
  row('5/1/2025', 'SYNC', 'Synthetic Gamma Inc\nCUSIP: 000000003', 'REC', '0.25', '', ''),
  row('4/1/2025', 'SYNC', 'Synthetic Gamma Inc\nCUSIP: 000000003', 'Buy', '1', '$100.00', '($100.00)'),
  row('3/3/2025', '', 'Synthetic mystery', 'ZZZ', '', '', '$1.00'),
  row('3/2/2025', '', 'Synthetic mystery', 'ZZZ', '', '', '$1.00'),
  row('2/3/2025', '', 'ACH Deposit', 'ACH', '', '', '$500.00'),
  row('2/3/2025', 'SYNB', 'Synthetic Beta Corp\nCUSIP: 000000002', 'Buy', '10', '$50.00', '($500.00)'),
  row('9/2/2024', 'SYNA', 'Synthetic Alpha ETF\nCUSIP: 000000001', 'Buy', '1.5', '$700.00', '($1,050.00)'),
  row('6/3/2024', 'SYNA', 'Synthetic Alpha ETF\nCUSIP: 000000001', 'SPL', '2', '', ''),
  row('3/1/2024', 'SYNA', 'Synthetic Alpha ETF\nCUSIP: 000000001', 'Buy', '2', '$100.00', '($200.00)'),
  ...END,
].join('\n');
const ROTH = csv(
  row('3/1/2025', '', 'Interest on Contribution (IRA Match)', 'MTCH', '', '', '$10.00'),
  row('3/1/2025', '', 'Current Year Contribution', 'CFIR', '', '', '$1,000.00'),
  row('2/1/2025', '', 'Prior Year Contribution', 'CFIR', '', '', '$500.00'),
);

function setup() {
  const { deps, prices } = makeTestDeps();
  const { db } = deps;
  const app = buildApp(deps);
  let n = 0;
  const post = (accountId: string, body: string, dryRun?: boolean) => app.inject({ method: 'POST', url: '/v1/imports/broker-activity',
    headers: { ...AUTH, 'idempotency-key': `k${(n += 1)}` }, payload: { accountId, csv: body, ...(dryRun === undefined ? {} : { dryRun }) } });
  seedAccount(db, { id: 'brk', type: 'investment', subtype: 'individual' });
  seedAccount(db, { id: 'roth', type: 'investment', subtype: 'roth' });
  seedAccount(db, { id: 'chk', type: 'depository', subtype: 'checking' });
  const sec = db.prepare('INSERT INTO securities (id, name, ticker, type, is_cash, updated_at) VALUES (?, ?, ?, ?, 0, \'x\')');
  for (const [id, ticker] of [['sa', 'SYNA'], ['sc', 'SYNC'], ['sd', 'SYND'], ['se', 'SYNE'], ['sf', 'SYNF'], ['sw', 'SYNW'], ['sg', 'SYNG'], ['sr', 'SYNR'], ['sv', 'SYNV']]) sec.run(id, `Synthetic ${ticker}`, ticker, 'equity');
  const hold = db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price_cents, value_cents, cost_basis_cents, updated_at) VALUES ('brk', ?, ?, 1, 1, NULL, 'x')");
  hold.run('sa', 2.5);
  hold.run('sc', 1.25);
  const plaid = db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at)
    VALUES (?, 'brk', ?, ?, ?, ?, ?, ?, 'x')`);
  // Plaid's history for the brokerage starts Feb 1, 2026
  plaid.run('p1', null, '2026-02-01', 'cash', 'dividend', 0, -100);
  // entered before the history existed: SYNA's is explained by it, SYNC's covered what turn out to be one bought and a quarter received share
  db.prepare("INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents) VALUES ('e-a', 'brk', 'sa', '2020-01-02', 2.5, 1000), ('e-c', 'brk', 'sc', '2025-05-01', 0.25, 2500)").run();
  return { deps, db, app, post, sec, hold, plaid, prices };
}

const imported = (db: ReturnType<typeof setup>['db']) => db.prepare("SELECT id, date, type, quantity, amount_cents AS amount FROM investment_transactions WHERE source = 'broker' ORDER BY id").all();
const lotsOf = (db: ReturnType<typeof setup>['db'], securityId: string) => buildLots(db, TODAY).lots.filter((l) => l.securityId === securityId)
  .map((l) => [l.acquiredOn, l.quantity, l.costCents, l.status]);

test('the report parses quoted multi-line fields, amounts, option contracts as shares, and skips the closing rows', () => {
  const f = parseBrokerCsv(BROKERAGE, TODAY);
  assert.equal(f.rows.length, 13);
  const exp = f.rows.find((r) => r.kind === 'optionExpire')!;
  assert.deepEqual([exp.ticker, exp.label, exp.quantity, exp.amountCents], ['SYNA260116C00020000', CALL, -400, 0]);
  assert.deepEqual(f.rows.filter((r) => r.option).map((r) => r.quantity), [-400, -200, 600]);
  assert.deepEqual(f.rows.filter((r) => r.kind === 'sell').map((r) => [r.ticker, r.quantity, r.amountCents]), [['SYNB', -10, -40000], ['SYNA', -3, -135030]]);
  assert.deepEqual(f.rows.filter((r) => r.kind === 'buy').map((r) => r.amountCents), [70000, 10000, 50000, 105000, 20000]);
  assert.deepEqual(f.rows.filter((r) => r.kind === 'dividend').map((r) => [r.ticker, r.type, r.subtype, r.amountCents]), [[null, 'cash', 'dividend', -125]]);
  assert.deepEqual([...f.notImported], [['STO', 1], ['ZZZ', 2]]);
  assert.throws(() => parseBrokerCsv('Date,Amount\n1/1/2026,$1.00', TODAY), /header/);
  assert.throws(() => parseBrokerCsv([HEADER, row('13/1/2025', 'SYNA', 'x', 'Buy', '1', '', '($1.00)')].join('\n'), TODAY), /row 2: Activity Date/);
  assert.throws(() => parseBrokerCsv([HEADER, row('1/1/2025', 'SYNA', 'x', 'Buy', 'one', '', '($1.00)')].join('\n'), TODAY), /Quantity/);
});

test('CRLF and a BOM parse; disclaimers anywhere, blank amounts, reversed contributions and short options are not imported', () => {
  const f = parseBrokerCsv(`﻿${[HEADER, row('1/5/2005', 'SYNA', 'x', 'Buy', '1', '$1.00', '($1.00)'), '"","","","","Synthetic note in the description"', ...END].join('\r\n')}`, TODAY);
  assert.deepEqual(f.rows.map((r) => [r.date, r.quantity]), [['2005-01-05', 1]]);
  assert.deepEqual([...f.notImported], []);
  assert.throws(() => parseBrokerCsv(csv(row('12/31/1999', 'SYNA', 'x', 'Buy', '1', '$1.00', '($1.00)')), TODAY), /from 2000/);
  const put = 'SYNA 3/21/2025 Put $5.00';
  const odd = parseBrokerCsv(csv(
    row('3/21/2025', 'SYNA', `Option Expiration for ${put}`, 'OEXP', '1S', '', ''),
    row('2/3/2025', 'SYNA', put, 'STO', '1', '$0.10', '$10.00'),
    row('2/2/2025', '', 'Contribution reversal', 'CFIR', '', '', '($50.00)'),
    row('2/1/2025', 'SYNA', 'x', 'Sell', '', '$1.00', '$1.00'),
    row('2/1/2025', 'SYNA', 'x', 'Buy', '1', '$1.00', ''),
  ), TODAY);
  assert.deepEqual(odd.rows, []);
  assert.deepEqual([...odd.notImported].sort(), [['Buy', 1], ['CFIR', 1], ['OEXP', 1], ['STO', 1], ['Sell', 1]]);
  // a re-export that rewords the description and moves the settle date keeps the row's id
  const base = (description: string, settle?: string) => parseBrokerCsv(csv(row('2/1/2025', 'SYNA', description, 'Buy', '1', '$1.00', '($1.00)', settle)), TODAY).rows[0]!.base;
  assert.equal(base('Old words'), base('New words', '2/4/2025'));
});

test('a dry run reports the import and leaves no trace, not even an idempotency key', async () => {
  const { db, post } = setup();
  const r = await post('brk', BROKERAGE, true);
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.dryRun, true);
  assert.equal(body.plaidFrom, '2026-02-01');
  assert.deepEqual(body.rows, { sell: 2, optionExpire: 1, optionClose: 1, optionOpen: 1, received: 1, buy: 4, split: 1, dividend: 1 });
  assert.deepEqual(body.notImported, [{ code: 'STO', count: 1 }, { code: 'ZZZ', count: 2 }]);
  assert.deepEqual([body.coveredByPlaid, body.boundaryMatched, body.rothAlreadyEntered, body.contributions], [1, 0, 0, []]);
  assert.deepEqual(body.supersededLots, [{ ticker: 'SYNA', acquiredOn: '2020-01-02', quantity: 2.5, costCents: 1000 }]);
  assert.deepEqual(body.securities.map((s: { label: string; importedShares: number; heldShares: number; status: string }) => [s.label, s.importedShares, s.heldShares, s.status]), [
    ['SYNA', 2.5, 2.5, 'verified'], [CALL, 0, 0, 'verified'], ['SYNB', 0, 0, 'verified'], ['SYNC', 1.25, 1.25, 'verified'],
  ]);
  assert.deepEqual(imported(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) FROM lot_entries').pluck().get(), 2);
  assert.equal(db.prepare("SELECT COUNT(*) FROM securities WHERE id LIKE 'import:%'").pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM idempotency_keys').pluck().get(), 0);
});

test('imported buys, splits, options (in shares) and sales make lots and realized sales; received shares are their own lot until their cost is entered', async () => {
  const { app, deps, db, post } = setup();
  db.prepare("DELETE FROM lot_entries WHERE id = 'e-c'").run();
  const r = (await post('brk', BROKERAGE)).json();
  assert.equal(r.dryRun, false);
  assert.ok(!(imported(db) as { date: string }[]).some((x) => x.date >= '2026-02-01'));
  assert.deepEqual(lotsOf(db, 'sa'), [['2024-03-01', 1, 5000, 'known'], ['2024-09-02', 1.5, 105000, 'known']]);
  // the quarter share arrived May 1: a sale before then couldn't have taken it
  assert.deepEqual(lotsOf(db, 'sc'), [['2025-05-01', 0.25, 0, 'unverified'], ['2025-04-01', 1, 10000, 'known']]);
  const b = buildLots(db, TODAY);
  const ids = new Map((db.prepare('SELECT ticker, id FROM securities').all() as { ticker: string; id: string }[]).map((s) => [s.ticker, s.id]));
  const opt = ids.get('SYNA260116C00020000')!;
  assert.deepEqual(b.sales.map((s) => [s.securityId, s.date, s.quantity, s.proceedsCents || 0, s.costCents, s.acquiredOn, s.term]), [
    [opt, '2025-12-01', 200, 16000, 10500, '2025-11-03', 'short'],
    ['sa', '2026-01-15', 3, 135030, 15000, '2024-03-01', 'long'],
    [opt, '2026-01-16', 400, 0, 21000, '2025-11-03', 'short'],
    [ids.get('SYNB'), '2026-01-20', 10, 40000, 50000, '2025-02-03', 'short'],
  ]);
  // this year's realized gain: 1,200.30 long less 210 and 100 short
  assert.equal(project(deps, 2026, TODAY).returns.find((x) => x.jurisdiction === 'federal')!.lines.find((l) => l.key === 'capitalGain')?.cents, 89030);
  assert.equal(ids.get('SYNB'), 'import:SYNB');
  assert.equal(db.prepare("SELECT type FROM securities WHERE id = 'import:SYNB'").pluck().get(), null);

  const receivedId = (b.lots.find((l) => l.id.startsWith('received:'))!.id).slice('received:'.length);
  const enter = (quantity: number) => app.inject({ method: 'POST', url: '/v1/tax/lots', headers: { ...AUTH, 'idempotency-key': `lot${quantity}` },
    payload: { accountId: 'brk', securityId: 'sc', acquiredOn: '2024-12-02', quantity, costCents: 2000, receivedId } });
  assert.equal((await enter(0.5)).statusCode, 400);
  assert.equal((await enter(0.25)).statusCode, 201);
  assert.deepEqual(lotsOf(db, 'sc'), [['2024-12-02', 0.25, 2000, 'entered'], ['2025-04-01', 1, 10000, 'known']]);
});

test('entered lots the imported purchases explain are set aside, never deleted, and come back when the rows go', async () => {
  const { db, post } = setup();
  await post('brk', BROKERAGE);
  assert.deepEqual(db.prepare('SELECT id FROM lot_entries ORDER BY id').pluck().all(), ['e-a', 'e-c']);
  assert.ok(!buildLots(db, TODAY).lots.some((l) => l.entryId === 'e-a'));
  // the lot entered for the quarter share is that received row's cost: shown once, as many shares as held
  assert.deepEqual(lotsOf(db, 'sc'), [['2025-04-01', 1, 10000, 'known'], ['2025-05-01', 0.25, 2500, 'entered']]);
  // a report without those purchases
  await post('brk', csv(row('2/3/2025', 'SYNB', 'Synthetic Beta Corp', 'Buy', '10', '$50.00', '($500.00)')));
  assert.deepEqual(lotsOf(db, 'sa'), [['2020-01-02', 2.5, 1000, 'entered']]);
  assert.deepEqual(lotsOf(db, 'sc'), [[null, 1, 0, 'unverified'], ['2025-05-01', 0.25, 2500, 'entered']]);
});

test('a split alone, or a history adding up to more shares than held, never sets an entered lot aside', async () => {
  const { db, post, hold } = setup();
  hold.run('sd', 10);
  db.prepare("INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents) VALUES ('e-d', 'brk', 'sd', '2021-01-04', 10, 3000)").run();
  const split = (await post('brk', csv(row('6/2/2025', 'SYND', 'Synthetic Delta', 'SPL', '5', '', '')))).json();
  assert.deepEqual(split.supersededLots, []);
  assert.ok(buildLots(db, TODAY).lots.some((l) => l.entryId === 'e-d'));
  const over = (await post('brk', csv(row('6/2/2025', 'SYNA', 'Synthetic Alpha', 'Buy', '20', '$5.00', '($100.00)')))).json();
  assert.deepEqual([over.supersededLots, over.securities[0].status], [[], 'unmatched']);
  assert.equal(db.prepare('SELECT COUNT(*) FROM lot_entries').pluck().get(), 3);
});

test('re-importing replaces the account\'s imported rows with the same ids and drops import securities nothing uses', async () => {
  const { db, post } = setup();
  await post('brk', BROKERAGE);
  const first = imported(db);
  assert.equal(first.length, 12);
  await post('brk', BROKERAGE);
  assert.deepEqual(imported(db), first);
  // a newer report with one more old row adds just that row
  await post('brk', BROKERAGE.replace(HEADER, `${HEADER}\n${row('1/30/2026', 'SYNC', 'Synthetic Gamma Inc', 'Buy', '1', '$10.00', '($10.00)')}`));
  assert.equal(imported(db).length, first.length + 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM securities WHERE id LIKE 'import:%'").pluck().get(), 2);
  await post('brk', csv(row('4/1/2025', 'SYNC', 'Synthetic Gamma Inc', 'Buy', '1', '$100.00', '($100.00)')));
  assert.equal(db.prepare("SELECT COUNT(*) FROM securities WHERE id LIKE 'import:%'").pluck().get(), 0);
});

test('the cutover goes by settle date, and a row settling just before it that Plaid already holds is matched, not doubled', async () => {
  const { db, post, plaid } = setup();
  db.prepare("DELETE FROM investment_transactions WHERE id = 'p1'").run();
  // Plaid's first trade: 2 SYNA, dated by its settle day, Feb 2
  plaid.run('p2', 'sa', '2026-02-02', 'buy', 'buy', 2, 20000);
  const r = (await post('brk', csv(
    row('1/30/2026', 'SYNA', 'Synthetic Alpha', 'Buy', '1', '$50.00', '($50.00)', '2/2/2026'),
    row('1/28/2026', 'SYNA', 'Synthetic Alpha', 'Buy', '2', '$100.00', '($200.20)', '1/29/2026'),
    row('1/20/2026', 'SYNA', 'Synthetic Alpha', 'Buy', '0.5', '$100.00', '($50.00)', '1/22/2026'),
  ))).json();
  assert.deepEqual([r.plaidFrom, r.rows, r.coveredByPlaid, r.boundaryMatched], ['2026-02-02', { buy: 1 }, 1, 1]);
  assert.deepEqual(imported(db).map((x) => (x as { date: string }).date), ['2026-01-20']);
});

test('a split whose added shares the report rounds snaps to its whole ratio, and a rounding difference leaves every lot verified', async () => {
  const { db, post, hold } = setup();
  hold.run('sg', 0.013101);
  const r = (await post('brk', csv(
    row('6/2/2025', 'SYNG', 'Synthetic Gee', 'SPL', '0.0087', '', ''),
    row('1/6/2025', 'SYNG', 'Synthetic Gee', 'Buy', '0.004367', '$1,000.00', '($4.37)'),
  ))).json();
  assert.deepEqual(lotsOf(db, 'sg').map(([on, q, cost, status]) => [on, +(q as number).toFixed(6), cost, status]), [['2025-01-06', 0.013101, 437, 'known']]);
  assert.deepEqual(r.securities.map((s: { importedShares: number; status: string }) => [s.importedShares, s.status]), [[0.013067, 'verified']]);
  assert.deepEqual(buildLots(db, TODAY).mismatched, []);
});

test('received shares count in the imported shares; once sold they stay listed until their cost is entered, and a sold-out position is verified', async () => {
  const { app, db, post } = setup();
  const r = (await post('brk', csv(
    row('5/1/2025', 'SYNR', 'Synthetic Arr', 'Sell', '0.0311', '$90.00', '$2.80'),
    row('3/3/2025', 'SYNR', 'Synthetic Arr', 'REC', '0.0311', '', ''),
  ))).json();
  assert.deepEqual(r.securities.map((s: { importedShares: number; heldShares: number; status: string }) => [s.importedShares, s.heldShares, s.status]), [[0, 0, 'verified']]);
  const [open] = buildLots(db, TODAY).unresolved.filter((u) => u.securityId === 'sr');
  assert.deepEqual([open?.quantity, open?.receivedOn], [0.0311, '2025-03-03']);
  const lot = await app.inject({ method: 'POST', url: '/v1/tax/lots', headers: { ...AUTH, 'idempotency-key': 'rec' },
    payload: { accountId: 'brk', securityId: 'sr', acquiredOn: '2024-11-04', quantity: 0.0311, costCents: 150, receivedId: open!.receivedId } });
  assert.equal(lot.statusCode, 201);
  const b = buildLots(db, TODAY);
  assert.deepEqual(b.unresolved.filter((u) => u.securityId === 'sr'), []);
  assert.deepEqual(b.sales.filter((s) => s.securityId === 'sr').map((s) => [s.costCents, s.proceedsCents, s.term]), [[150, 280, 'short']]);
});

test('Plaid\'s DRIP buy on a dividend date is never doubled by the report\'s buy of the same shares a few days later', async () => {
  const { db, post, plaid } = setup();
  db.prepare("DELETE FROM investment_transactions WHERE id = 'p1'").run();
  // Plaid's history starts with a DRIP buy on its dividend date; a second one comes later
  plaid.run('r1', 'sv', '2026-01-29', 'buy', 'drip', 0.0421, 210);
  plaid.run('r2', 'sv', '2026-02-20', 'buy', 'drip', 0.0388, 205);
  const r = (await post('brk', csv(
    row('2/23/2026', 'SYNV', 'Synthetic Vee', 'Buy', '0.0388', '$52.84', '($2.05)', '2/24/2026'),
    row('1/31/2026', 'SYNV', 'Synthetic Vee', 'Buy', '0.0421', '$49.88', '($2.10)', '2/2/2026'),
    row('1/26/2026', 'SYNV', 'Synthetic Vee', 'Buy', '0.0421', '$49.88', '($2.10)', '1/27/2026'),
  ))).json();
  assert.deepEqual([r.plaidFrom, r.coveredByPlaid, r.boundaryMatched, r.rows], ['2026-01-29', 2, 1, {}]);
  assert.deepEqual(imported(db), []);
});

test('a ticker two securities share goes to the one this account trades, never a new one', async () => {
  const { db, post, sec, plaid } = setup();
  sec.run('sb1', 'Synthetic Beta Note', 'SYNB', 'fixed income');
  sec.run('sb2', 'Synthetic Beta Corp', 'SYNB', 'equity');
  // sold out: Plaid holds only the sale
  plaid.run('p3', 'sb2', '2026-02-10', 'sell', 'sell', -10, -45000);
  await post('brk', csv(row('2/3/2025', 'SYNB', 'Synthetic Beta Corp', 'Buy', '10', '$50.00', '($500.00)')));
  assert.deepEqual(db.prepare("SELECT security_id FROM investment_transactions WHERE source = 'broker'").pluck().all(), ['sb2']);
  assert.equal(db.prepare("SELECT COUNT(*) FROM securities WHERE ticker = 'SYNB'").pluck().get(), 2);
  assert.deepEqual(buildLots(db, TODAY).sales.map((s) => [s.securityId, s.costCents, s.proceedsCents]), [['sb2', 50000, 45000]]);
});

test('contributions count for their tax year in a Roth only; one entered by hand is not suggested again, a reversal is listed', async () => {
  const { db, post } = setup();
  db.prepare("INSERT INTO roth_contributions (id, date, amount_cents, tax_year) VALUES ('m1', '2025-03-04', 100000, 2025)").run();
  const r = (await post('roth', ROTH.replace(HEADER, `${HEADER}\n${row('4/1/2025', '', 'Contribution reversal', 'CFIR', '', '', '($200.00)')}`))).json();
  assert.deepEqual([r.contributions, r.rothAlreadyEntered, r.rows], [[{ taxYear: 2024, amountCents: 50000 }], 1, { contribution: 2 }]);
  assert.deepEqual(r.notImported, [{ code: 'CFIR', count: 1 }]);
  assert.equal(r.plaidFrom, null);
  assert.deepEqual(listRothContributions(db, 2025).map((c) => [c.id, c.amountCents]), [['m1', 100000]]);
  assert.deepEqual(listRothContributions(db, 2024).map((c) => [c.date, c.amountCents]), [['2025-02-01', 50000]]);
  const brk = (await post('brk', ROTH)).json();
  assert.deepEqual([brk.contributions, brk.rothAlreadyEntered], [[], 0]);
});

test('a Roth contribution Plaid posts six days after the report\'s date is matched, not counted twice', async () => {
  const { db, post } = setup();
  const ins = db.prepare("INSERT INTO investment_transactions (id, account_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, 'roth', ?, ?, ?, 0, ?, 'x')");
  ins.run('q1', '2026-02-03', 'cash', 'dividend', -40);
  ins.run('q2', '2026-02-04', 'transfer', 'transfer', -65000);
  const r = (await post('roth', csv(row('1/29/2026', '', 'Current Year Contribution', 'CFIR', '', '', '$650.00')))).json();
  assert.deepEqual([r.boundaryMatched, r.contributions], [1, []]);
  assert.deepEqual(listRothContributions(db, 2026).map((c) => [c.transactionId, c.amountCents]), [['q2', 65000]]);
});

test('a hand-entered Roth contribution stands for one imported contribution, and one Plaid deposit covers one', async () => {
  const { db, post } = setup();
  db.prepare("INSERT INTO roth_contributions (id, date, amount_cents, tax_year) VALUES ('m2', '2025-03-06', 40000, 2025)").run();
  const twice = (a: string, b: string, amount: string) => csv(row(b, '', 'Current Year Contribution', 'CFIR', '', '', amount), row(a, '', 'Current Year Contribution', 'CFIR', '', '', amount));
  const hand = (await post('roth', twice('3/3/2025', '3/9/2025', '$400.00'))).json();
  assert.deepEqual([hand.contributions, hand.rothAlreadyEntered], [[{ taxYear: 2025, amountCents: 40000 }], 1]);
  db.prepare("INSERT INTO investment_transactions (id, account_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES ('d9', 'roth', '2025-04-08', 'cash', 'deposit', 0, -30000, 'x')").run();
  const plaid = (await post('roth', twice('4/1/2025', '4/7/2025', '$300.00'))).json();
  assert.deepEqual([plaid.boundaryMatched, plaid.contributions], [1, [{ taxYear: 2025, amountCents: 30000 }]]);
});

test('a contribution is matched to Plaid\'s deposit wherever it falls; one Plaid hasn\'t posted yet stays until its row arrives', async () => {
  const { db, post, sec } = setup();
  const ins = db.prepare("INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES (?, 'roth', ?, ?, ?, ?, ?, ?, 'x')");
  sec.run('sh', 'Synthetic Aitch', 'SYNH', 'equity');
  // Plaid's history opens with a deposit weeks before its first trade
  ins.run('d7', null, '2025-05-10', 'cash', 'deposit', 0, -25000);
  ins.run('b7', 'sh', '2025-06-20', 'buy', 'buy', 1, 20000);
  const r = (await post('roth', csv(
    row('7/1/2025', '', 'Current Year Contribution', 'CFIR', '', '', '$250.00'),
    row('5/4/2025', '', 'Current Year Contribution', 'CFIR', '', '', '$250.00'),
  ))).json();
  assert.deepEqual([r.boundaryMatched, r.coveredByPlaid, r.contributions], [1, 0, [{ taxYear: 2025, amountCents: 25000 }]]);
  ins.run('d8', null, '2025-07-07', 'cash', 'deposit', 0, -25000);
  trimImported(db, null);
  assert.deepEqual(imported(db), []);
  assert.deepEqual(listRothContributions(db, 2025).map((c) => c.transactionId), ['d7', 'd8']);
});

test('an entered lot on an import\'s own security moves to Plaid\'s once Plaid has that ticker, with no imported row left', async () => {
  const { db, post, sec } = setup();
  await post('brk', csv(row('2/3/2025', 'SYNZ', 'Synthetic Zed', 'Buy', '1', '$10.00', '($10.00)')));
  db.prepare("INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents) VALUES ('e-z', 'brk', 'import:SYNZ', '2024-02-05', 1, 900)").run();
  await post('brk', csv(row('2/3/2025', 'SYNC', 'Synthetic Gamma', 'Buy', '1', '$10.00', '($10.00)')));
  sec.run('pz', 'Synthetic Zed', 'SYNZ', 'equity');
  relinkImported(db);
  assert.deepEqual(db.prepare("SELECT security_id FROM lot_entries WHERE id = 'e-z'").pluck().all(), ['pz']);
  assert.equal(db.prepare("SELECT COUNT(*) FROM securities WHERE id LIKE 'import:%'").pluck().get(), 0);
});

test('with no import, a Plaid split row is skipped as before: its shares stay in the unverified lot', () => {
  const { db, plaid, hold } = setup();
  hold.run('sd', 20);
  plaid.run('k1', 'sd', '2025-01-06', 'buy', 'buy', 10, 10000);
  plaid.run('k2', 'sd', '2025-06-02', 'transfer', 'stock split', 10, 0);
  const b = buildLots(db, TODAY);
  assert.deepEqual(lotsOf(db, 'sd'), [[null, 10, 0, 'unverified'], ['2025-01-06', 10, 10000, 'known']]);
  assert.deepEqual([b.mismatched, b.sales], [[], []]);
});

test('a split goes before that day\'s trades and scales only what was held before its day; a reverse split shrinks the lots', async () => {
  const { db, post, hold } = setup();
  hold.run('sd', 160);
  hold.run('se', 14);
  hold.run('sf', 2);
  // SYNE's entered lots: one bought before the split, one on its day (already in post-split shares)
  db.prepare("INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents) VALUES ('e-s', 'brk', 'se', '2024-12-02', 5, 500), ('e-t', 'brk', 'se', '2025-03-03', 4, 400)").run();
  await post('brk', csv(
    row('3/3/2025', 'SYND', 'Synthetic Delta', 'Buy', '10', '$2.00', '($20.00)'),
    row('3/3/2025', 'SYND', 'Synthetic Delta', 'Sell', '50', '$1.60', '$80.00'),
    row('3/3/2025', 'SYND', 'Synthetic Delta', 'SPL', '100', '', ''),
    row('3/3/2025', 'SYNE', 'Synthetic Epsilon', 'SPL', '5', '', ''),
    row('2/3/2025', 'SYNF', 'Synthetic Phi', 'SPL', '-8', '', ''),
    row('1/6/2025', 'SYNF', 'Synthetic Phi', 'Buy', '10', '$10.00', '($100.00)'),
    row('1/6/2025', 'SYND', 'Synthetic Delta', 'Buy', '100', '$1.00', '($100.00)'),
  ));
  assert.deepEqual(buildLots(db, TODAY).sales.map((s) => [s.securityId, s.quantity, s.proceedsCents, s.costCents]), [['sd', 50, 8000, 2500]]);
  assert.deepEqual(lotsOf(db, 'sd'), [['2025-01-06', 150, 7500, 'known'], ['2025-03-03', 10, 2000, 'known']]);
  assert.deepEqual(lotsOf(db, 'se'), [['2024-12-02', 10, 500, 'entered'], ['2025-03-03', 4, 400, 'entered']]);
  assert.deepEqual(lotsOf(db, 'sf'), [['2025-01-06', 2, 10000, 'known']]);
});

test('dividends and interest before Plaid\'s history count once in that year\'s income', async () => {
  const { deps, post } = setup();
  await post('brk', csv(
    row('1/30/2026', 'SYNA', 'Synthetic Alpha ETF', 'CDIV', '', '', '$1.00', '2/1/2026'),
    row('6/30/2025', '', 'Synthetic stock lending', 'SLIP', '', '', '$2.00'),
    row('6/30/2025', '', 'Interest Payment', 'INT', '', '', '$5.00'),
    row('6/2/2025', 'SYNA', 'Synthetic Alpha ETF', 'CDIV', '', '', '$30.00'),
  ));
  const lines = (year: number) => project(deps, year, TODAY).returns.find((x) => x.jurisdiction === 'federal')!.lines;
  assert.deepEqual(['ordinaryDividends', 'interest'].map((k) => lines(2025).find((l) => l.key === k)?.cents), [3000, 700]);
  // Plaid's own Feb 1 dividend is the only one in 2026
  assert.equal(lines(2026).find((l) => l.key === 'ordinaryDividends')?.cents, 100);
});

test('an import changes no chart: net worth and investment history read the same before and after', async () => {
  const { app, db, post } = setup();
  db.prepare("INSERT INTO holding_syncs VALUES ('brk', '2026-03-01'), ('roth', '2026-03-01')").run();
  db.prepare("INSERT INTO holding_snapshots VALUES ('brk', 'sa', '2026-03-01', 2.5, 25000), ('roth', 'sc', '2026-03-01', 1, 1000)").run();
  db.prepare("INSERT INTO balance_snapshots VALUES ('brk', '2026-03-01', 25000), ('roth', '2026-03-01', 1000)").run();
  db.prepare("INSERT INTO security_prices (ticker, date, close_cents) VALUES ('SYNA', '2024-01-02', 5000), ('SYNA', '2026-02-27', 10000)").run();
  // the other account's own Plaid history starts earlier than this one's
  db.prepare("INSERT INTO investment_transactions (id, account_id, date, type, subtype, quantity, amount_cents, updated_at) VALUES ('p9', 'roth', '2025-06-02', 'cash', 'deposit', 0, -500, 'x')").run();
  const read = () => Promise.all(['/v1/net-worth?range=all', '/v1/investments/history?range=all', '/v1/investments/holding-history?key=SYNA&range=all',
    '/v1/investments/holding-history?key=SYNC&range=all'].map(async (url) => (await app.inject({ method: 'GET', url, headers: AUTH })).body));
  const before = await read();
  await post('brk', BROKERAGE);
  // a position sold out before Plaid's history, in another account
  await post('roth', csv(row('4/1/2025', 'SYNA', 'Synthetic Alpha ETF', 'Sell', '1', '$12.00', '$12.00'), row('3/3/2025', 'SYNA', 'Synthetic Alpha ETF', 'Buy', '1', '$10.00', '($10.00)')));
  assert.deepEqual(await read(), before);
});

test('a report near the 2 MB limit is read, not refused for its JSON size', async () => {
  const { post } = setup();
  const line = row('3/3/2025', 'SYNA', `Synthetic ${'x'.repeat(60)}\nCUSIP: 000000001`, 'ZZZ', '', '', '$1.00');
  const big = [HEADER, ...Array.from({ length: 1_950_000 / (line.length + 2) }, () => line)].join('\r\n');
  const r = await post('brk', big, true);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.ok(JSON.stringify({ csv: big }).length > 2 * 1024 * 1024);
});

test('imported options close against Plaid\'s sales in shares, and a held contract the report bought is verified', async () => {
  const { db, post, sec, plaid } = setup();
  sec.run('o1', 'SYNA 01/16/26 20.00 Call', 'SYNA260116C00020000', 'derivative');
  sec.run('o2', 'SYNA 02/20/26 25.00 Call', 'SYNA260220C00025000', 'derivative');
  plaid.run('p4', 'o1', '2026-02-10', 'sell', 'sell to close', -300, -24000);
  db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price_cents, value_cents, cost_basis_cents, updated_at) VALUES ('brk', 'o2', 200, 1, 1, NULL, 'x')").run();
  const r = (await post('brk', csv(
    row('12/2/2025', 'SYNA', 'SYNA 2/20/2026 Call $25.00', 'BTO', '2', '$0.40', '($80.00)'),
    row('12/1/2025', 'SYNA', CALL, 'BTO', '3', '$0.50', '($150.00)'),
  ))).json();
  assert.deepEqual(buildLots(db, TODAY).sales.map((s) => [s.securityId, s.quantity, s.costCents, s.proceedsCents, s.term]), [['o1', 300, 15000, 24000, 'short']]);
  assert.deepEqual(r.securities.map((s: { securityId: string; importedShares: number; heldShares: number; status: string }) => [s.securityId, s.importedShares, s.heldShares, s.status]),
    [['o1', 300, 0, 'verified'], ['o2', 200, 200, 'verified']]);
});

test('imported buys wash a loss on Plaid\'s sale, and a what-if sale plans on imported lots', async () => {
  const { deps, db, post, hold, plaid } = setup();
  hold.run('sw', 1);
  plaid.run('p5', 'sw', '2026-02-03', 'sell', 'sell', -1, -6000);
  await post('brk', csv(
    row('1/26/2026', 'SYNW', 'Synthetic Omega', 'Buy', '1', '$50.00', '($50.00)'),
    row('1/2/2025', 'SYNW', 'Synthetic Omega', 'Buy', '1', '$100.00', '($100.00)'),
  ));
  assert.deepEqual(buildLots(db, TODAY).sales.map((s) => [s.acquiredOn, s.costCents, s.proceedsCents, s.washDisallowedCents]), [['2025-01-02', 10000, 6000, 4000]]);
  const w = whatIf(deps, 2026, TODAY, { sell: [{ accountId: 'brk', securityId: 'sw', quantity: 1 }] });
  assert.deepEqual([w.blocked, w.sales.map((s) => s.costCents)], [null, [9000]]);
});

test('only an investment account takes a report; a bad file is a 400', async () => {
  const { post } = setup();
  assert.equal((await post('chk', ROTH)).json().code, 'INVALID_REQUEST');
  const bad = await post('brk', 'not,a,report');
  assert.deepEqual([bad.statusCode, bad.json().code], [400, 'INVALID_CSV']);
});

test('received shares get a lot at the closing price of the last trading day up to the day they arrived; a lot the owner entered, a dry run or no price leaves them alone', async () => {
  const { db, post, prices } = setup();
  const file = csv(
    row('5/1/2025', 'SYNR', 'Synthetic Arr', 'Sell', '0.0311', '$90.00', '$2.80'),
    row('3/3/2025', 'SYNR', 'Synthetic Arr', 'REC', '0.0311', '', ''),
    row('3/3/2025', 'SYNV', 'Synthetic Vee', 'REC', '2', '', ''),
  );
  // 3/1 and 3/2 are a weekend: Friday's close counts, not the next day's
  prices.series.set('SYNR', [{ date: '2025-02-28', close: 80, splitFactor: 1 }, { date: '2025-03-04', close: 999, splitFactor: 1 }]);
  const entries = () => db.prepare('SELECT security_id, acquired_on, quantity, cost_cents FROM lot_entries WHERE received_id IS NOT NULL ORDER BY security_id').raw().all();
  await post('brk', file, true);
  assert.deepEqual(entries(), []);
  await post('brk', file);
  assert.deepEqual(entries(), [['sr', '2025-03-03', 0.0311, 249]]);
  const b = buildLots(db, TODAY);
  assert.deepEqual(b.unresolved.filter((u) => u.securityId === 'sr'), []);
  assert.deepEqual(b.sales.filter((s) => s.securityId === 'sr').map((s) => [s.costCents, s.proceedsCents]), [[249, 280]]);
  // importing again adds nothing; the owner's own lot in its place is kept
  await post('brk', file);
  db.prepare('UPDATE lot_entries SET cost_cents = 150 WHERE received_id IS NOT NULL').run();
  prices.series.set('SYNV', [{ date: '2025-03-03', close: 10, splitFactor: 1 }]);
  await post('brk', file);
  assert.deepEqual(entries(), [['sr', '2025-03-03', 0.0311, 150], ['sv', '2025-03-03', 2, 2000]]);
  // two requests at once enter one lot; a re-export that rewords the quantity unlinks the old lot, which still covers the same shares
  db.prepare("DELETE FROM lot_entries WHERE security_id = 'sv'").run();
  await Promise.all([post('brk', file), post('brk', file)]);
  assert.equal(entries().length, 2);
  await post('brk', file.replace('"0.0311","",""', '"0.03110001","",""'));
  assert.deepEqual(db.prepare("SELECT received_id, cost_cents FROM lot_entries WHERE security_id = 'sr'").raw().all(), [[null, 150]]);
  assert.deepEqual(buildLots(db, TODAY).unresolved.filter((u) => u.securityId === 'sr'), []);
});

function synced() {
  const t = makeTestDeps();
  seedItem(t.deps, { id: 'i1', plaidItemId: 'p1', institutionName: 'Synthetic Brokerage', accessToken: 'tok' });
  t.plaid.accounts = [{ accountId: 'pinv', name: 'Synthetic Brokerage', mask: '0002', type: 'investment', subtype: 'brokerage', currentBalance: 0, availableBalance: null }];
  const app = buildApp(t.deps);
  const post = async (body: string) => (await app.inject({ method: 'POST', url: '/v1/imports/broker-activity', headers: { ...AUTH, 'idempotency-key': body.length.toString() },
    payload: { accountId: t.deps.db.prepare("SELECT id FROM accounts WHERE plaid_account_id = 'pinv'").pluck().get(), csv: body } })).json();
  return { ...t, post };
}
const security = (securityId: string, ticker: string) => ({ securityId, name: `Synthetic ${ticker}`, ticker, type: 'equity', isCash: false, closePrice: 10 });
const trade = (id: string, securityId: string | null, date: string, type: string, subtype: string, quantity: number, amount: number) =>
  ({ id, accountId: 'pinv', securityId, date, type, subtype, quantity, amount, price: null });

test('a first sync after an import into an account with no Plaid rows moves the imported rows to Plaid\'s security, keeping buys with sales', async () => {
  const { deps, plaid, post } = synced();
  await syncItem(deps, 'i1');
  const r = await post(csv(
    row('2/10/2026', 'SYNQ', 'Synthetic Q', 'Sell', '10', '$15.00', '$150.00', '2/11/2026'),
    row('3/3/2025', 'SYNQ', 'Synthetic Q', 'Buy', '10', '$10.00', '($100.00)'),
  ));
  assert.deepEqual([r.plaidFrom, r.rows], [null, { buy: 1, sell: 1 }]);
  plaid.holdings = { securities: [security('pq', 'SYNQ')], holdings: [] };
  plaid.investmentTxns = { accountIds: ['pinv'], securities: [security('pq', 'SYNQ')], transactions: [trade('s1', 'pq', '2026-02-11', 'sell', 'sell', -10, -150)] };
  await syncItem(deps, 'i1');
  const { db } = deps;
  assert.deepEqual(db.prepare("SELECT security_id, date FROM investment_transactions WHERE source = 'broker'").raw().all(), [['pq', '2025-03-03']]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM securities WHERE id LIKE 'import:%'").pluck().get(), 0);
  assert.deepEqual(buildLots(db, TODAY).sales.map((s) => [s.securityId, s.costCents, s.proceedsCents, s.acquiredOn]), [['pq', 10000, 15000, '2025-03-03']]);
});

test('a sync trims only what Plaid\'s history now covers: a stray old cash row moves nothing, and the imported split stays the only one applied', async () => {
  const { deps, plaid, post } = synced();
  const { db } = deps;
  const pp = security('pp', 'SYNP');
  plaid.holdings = { securities: [pp], holdings: [{ accountId: 'pinv', securityId: 'pp', quantity: 45, price: 10, value: 450, costBasis: null }] };
  const first = trade('b3', 'pp', '2026-03-01', 'buy', 'buy', 5, 50);
  plaid.investmentTxns = { accountIds: ['pinv'], securities: [pp], transactions: [first] };
  await syncItem(deps, 'i1');
  const account = db.prepare("SELECT id FROM accounts WHERE plaid_account_id = 'pinv'").pluck().get() as string;
  db.prepare("INSERT INTO lot_entries (id, account_id, security_id, acquired_on, quantity, cost_cents) VALUES ('e1', ?, 'pp', '2025-12-01', 20, 999)").run(account);
  const r = await post(csv(
    row('1/5/2026', 'SYNP', 'Synthetic P', 'Buy', '20', '$20.00', '($400.00)', '1/6/2026'),
    row('6/2/2025', 'SYNP', 'Synthetic P', 'SPL', '10', '', ''),
    row('2/3/2025', 'SYNP', 'Synthetic P', 'Buy', '10', '$10.00', '($100.00)'),
  ));
  assert.equal(r.supersededLots.length, 1);
  plaid.investmentTxns.transactions = [first, trade('c1', null, '2025-01-02', 'cash', 'deposit', 0, -10)];
  await syncItem(deps, 'i1');
  assert.equal(db.prepare("SELECT COUNT(*) FROM investment_transactions WHERE source = 'broker'").pluck().get(), 3);
  plaid.investmentTxns.transactions = [first, trade('b2', 'pp', '2026-01-06', 'buy', 'buy', 20, 400), trade('x1', 'pp', '2025-06-02', 'transfer', 'split', 10, 0)];
  await syncItem(deps, 'i1');
  assert.deepEqual(db.prepare("SELECT date FROM investment_transactions WHERE source = 'broker' ORDER BY date").pluck().all(), ['2025-02-03', '2025-06-02']);
  assert.deepEqual(lotsOf(db, 'pp').filter((l) => l[3] === 'known'), [['2025-02-03', 20, 10000, 'known'], ['2026-01-06', 20, 40000, 'known'], ['2026-03-01', 5, 5000, 'known']]);
  // the entered lot is no longer explained by imported purchases alone: it's back
  assert.ok(buildLots(db, TODAY).lots.some((l) => l.entryId === 'e1'));
});
