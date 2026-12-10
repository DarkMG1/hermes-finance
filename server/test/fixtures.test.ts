import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AppleCardImportResult, Bank, Home, InboxList, Investments, Itemization, LinkSession, NetWorthHistory, PayeeHistory, PaybackChoices, PersonDetail, ProfileReadResult, RecurringList, Reimbursements, ReimbursementsCleanup, Spending, SyncStatus, TaxHeadsUp, TaxInputs, TaxLots, TaxProjection, TaxScenario, TaxWhatIf, Transaction, TransactionPage } from '@hermes/shared';
import { buildFixtures, FIXTURE_DIR } from './fixtures/generate.ts';

const root = join(import.meta.dirname, '..', '..');

test('committed iOS fixtures match what the server returns today (run `npm run fixtures` to refresh)', async () => {
  const fresh = await buildFixtures();
  const dir = join(root, FIXTURE_DIR);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.json')).sort(), Object.keys(fresh).sort());
  for (const [name, content] of Object.entries(fresh)) assert.equal(readFileSync(join(dir, name), 'utf8'), content, `${name} is stale`);
});

test('fixtures satisfy the shared contract', async () => {
  const f = Object.fromEntries(Object.entries(await buildFixtures()).map(([k, v]) => [k, JSON.parse(v) as unknown]));
  Home.parse(f['home.json']);
  PayeeHistory.parse(f['payee-history.json']);
  TransactionPage.parse(f['transactions-page.json']);
  Transaction.parse(f['transaction.json']);
  assert.equal(Transaction.parse(f['transaction-iou.json']).iou!.paidBack[0]!.lineId, 'line-2');
  assert.equal(PersonDetail.parse(f['person.json']).openItems[0]!.paybacks[0]!.transactionId, 'txn-4');
  assert.deepEqual(PaybackChoices.parse(f['payback-choices.json']).linked.map((l) => l.lineId), ['line-2']);
  assert.equal(ReimbursementsCleanup.parse(f['reimbursements-cleanup.json']).rows[0]!.transaction.id, 'txn-10');
  Spending.parse(f['spending.json']);
  NetWorthHistory.parse(f['net-worth.json']);
  Investments.parse(f['investments.json']);
  Itemization.parse(f['itemization.json']);
  assert.equal(InboxList.parse(f['inbox.json']).waiting[0]!.forPersonId, 'person-1');
  assert.deepEqual(InboxList.parse(f['inbox.json']).waiting[0]!.taggedPersonIds, ['person-1']);
  NetWorthHistory.parse(f['investments-history.json']);
  NetWorthHistory.parse(f['investments-history-excluded.json']);
  NetWorthHistory.parse(f['holding-history.json']);
  NetWorthHistory.parse(f['holding-history-estimated.json']);
  Bank.array().parse(f['banks.json']);
  SyncStatus.parse(f['sync-status.json']);
  LinkSession.parse(f['link-session.json']);
  Bank.parse(f['link-complete.json']);
  AppleCardImportResult.parse(f['apple-card-import.json']);
  RecurringList.parse(f['recurring.json']);
  Transaction.parse(f['transaction-recurring.json']);
  Reimbursements.parse(f['reimbursements.json']);
  assert.ok(Transaction.parse(f['transaction-recurring.json']).recurring);
  assert.deepEqual(PayeeHistory.parse(f['payee-history.json']).names, [{ name: 'Synthetic Split Extra', excluded: true }]);
  const proj = TaxProjection.parse(f['tax-projection.json']);
  assert.deepEqual(proj.returns.map((r) => r.jurisdiction), ['federal', 'XA', 'XB']);
  assert.ok(proj.returns.every((r) => r.supported));
  assert.ok(proj.returns[0]!.safeHarborCents! > 0 && proj.returns[0]!.unusedCarryover);
  assert.ok(proj.assumptions.every((a) => !a.includes('25 projected paychecks')));
  assert.ok(TaxWhatIf.parse(f['tax-what-if.json']).sales.length > 0);
  TaxHeadsUp.parse(f['tax-heads-up.json']);
  TaxInputs.parse(f['tax-inputs.json']);
  TaxScenario.parse(f['tax-scenario.json']);
  const lots = TaxLots.parse(f['tax-lots.json']);
  assert.deepEqual([lots.lots.map((l) => l.entryId ?? null), lots.unresolved.map((u) => u.quantity)], [[null, 'entry-1'], [4]]);
  assert.ok(TaxWhatIf.parse(f['tax-what-if.json']).sales.every((x) => x.term !== 'short' || x.longTermOn));
  for (const kind of ['tax-return', 'tax-form', 'pay-stub', 'offer', 'w4', 'state-w4']) assert.equal(ProfileReadResult.parse(f[`profile-read-${kind}.json`]).kind, kind.replace('-', '_'));
  // what the Swift decode tests of the pay schedule and stub kind read
  const read = f['profile-read-pay-stub.json'] as { draft: Record<string, unknown>; stubs: { draft: Record<string, unknown> }[] };
  assert.deepEqual([read.draft, ...read.stubs.map((s) => s.draft)].map((d) => [d.kind, d.paySchedule]), Array(3).fill(['bonus', 'biweekly']));
  const offer = (f['profile-read-offer.json'] as { draft: Record<string, unknown> }).draft;
  assert.deepEqual([offer.paySchedule, offer.payDays], ['semimonthly', [15, 31]]);
  const job = f['job.json'] as Record<string, unknown> & { stubs: { kind: string }[] };
  assert.deepEqual([job.paySchedule, job.payDays, job.proposedPaySchedule, job.stubs[0]!.kind], [null, null, 'biweekly', 'regular']);
  assert.deepEqual(['proposedPayDays', 'suggestFinalStubId', 'stubAfterFinal'].filter((k) => k in job), []);
});
