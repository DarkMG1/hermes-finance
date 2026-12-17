import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { linkDocument, listDocuments, purgeUnlinked, replaceLink, saveDocument, unlinkRecord } from '../src/documents.ts';
import { ProfileDrafts, type ProfileKind } from '@hermes/shared';
import { AUTH, makeTestDeps } from './helpers.ts';
import { stubRead } from './fake-reader.ts';

const page = (n: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, n, n, n]);

function setup() {
  const t = makeTestDeps();
  const app = buildApp(t.deps);
  let n = 0;
  const get = (url: string) => app.inject({ method: 'GET', url, headers: AUTH });
  const send = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, key = `k${(n += 1)}`) =>
    app.inject({ method, url, headers: { ...AUTH, 'idempotency-key': key }, ...(payload ? { payload } : {}) });
  /** reads `pages` pages and returns the kept document's id */
  const read = async (pages = 1, kind = 'pay_stub') => {
    const res = await app.inject({ method: 'POST', url: '/v1/profile/read', headers: AUTH,
      payload: { kind, pages: Array.from({ length: pages }, (_, i) => page(i + 1).toString('base64')) } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().documentId as string;
  };
  const docs = async (recordType: string, recordId: string) => (await get(`/v1/documents?recordType=${recordType}&recordId=${encodeURIComponent(recordId)}`)).json().documents as { id: string }[];
  const exists = (id: string) => !!t.deps.db.prepare('SELECT 1 FROM documents WHERE id = ?').get(id);
  const job = async () => (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'current' })).json().id as string;
  return { ...t, app, get, send, read, docs, exists, job };
}

test('replacing one of several links drops only orphan pages and keeps unrelated records', () => {
  const { deps: { db, now }, exists } = setup();
  const [single, shared, fresh] = [1, 2, 3].map((i) => saveDocument(db, 'pay_stub', [page(i)], now())) as [string, string, string];
  for (const id of [single, shared, fresh]) linkDocument(db, id, 'pay_stub', 'quill');
  linkDocument(db, shared, 'pay_stub', 'wren');
  replaceLink(db, fresh, 'pay_stub', 'quill');
  assert.deepEqual(listDocuments(db).map((d) => [d.id, d.links[0]!.recordId]), [[fresh, 'quill'], [shared, 'wren']]);
  assert.equal(exists(single), false);
  unlinkRecord(db, 'pay_stub', 'quill');
  assert.deepEqual(listDocuments(db).map((d) => d.id), [shared]);
});

test('a read keeps exactly its pages, served one by one; out of range or unknown is 404', async () => {
  const { get, read, profileReader } = setup();
  const id = await read(3);
  assert.equal(profileReader.calls.length, 1);
  const doc = (await get(`/v1/documents/${id}`)).json();
  assert.deepEqual(doc, { id, kind: 'pay_stub', createdAt: '2026-03-15T12:00:00.000Z', pageCount: 3, links: [] });
  for (const n of [1, 2, 3]) {
    const res = await get(`/v1/documents/${id}/pages/${n}`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'image/jpeg');
    assert.deepEqual(res.rawPayload, page(n));
  }
  for (const n of ['0', '4', 'x']) assert.equal((await get(`/v1/documents/${id}/pages/${n}`)).statusCode, 404, n);
  assert.equal((await get('/v1/documents/nope')).statusCode, 404);
  assert.equal((await get('/v1/documents/nope/pages/1')).statusCode, 404);
});

test('a failed read keeps nothing', async () => {
  const { app, profileReader, get } = setup();
  profileReader.next = new Error('boom');
  const res = await app.inject({ method: 'POST', url: '/v1/profile/read', headers: AUTH, payload: { kind: 'w4', pages: [page(1).toString('base64')] } });
  assert.equal(res.statusCode, 502);
  assert.deepEqual((await get('/v1/documents')).json(), { documents: [] });
});

test('every save route links its document; an unknown documentId is a 400 that saves nothing', async () => {
  const { send, read, docs, job, deps } = setup();
  const count = (table: string) => deps.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  const jobId = await job();

  const stubs = await read(2);
  const a = (await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-27', grossCents: 1000, netCents: 1000, documentId: stubs })).json().id as string;
  const b = (await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-13', grossCents: 1000, netCents: 1000, documentId: stubs })).json().id as string;
  assert.deepEqual((await docs('pay_stub', a)).map((d) => d.id), [stubs]);
  assert.deepEqual((await docs('pay_stub', b)).map((d) => d.id), [stubs]);

  const formDoc = await read(1, 'tax_form');
  const form = (await send('POST', '/v1/tax-forms', { year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER', amountCents: 100, documentId: formDoc })).json().id as string;
  assert.deepEqual((await docs('tax_form', form)).map((d) => d.id), [formDoc]);

  const returnDoc = await read(1, 'tax_return');
  const ret = (await send('PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal', documentId: returnDoc })).json().id as string;
  assert.deepEqual((await docs('tax_return', ret)).map((d) => d.id), [returnDoc]);

  const offerDoc = await read(1, 'offer');
  const offer = (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'offered', documentId: offerDoc })).json().id as string;
  assert.deepEqual((await docs('job', offer)).map((d) => d.id), [offerDoc]);

  const w4Doc = await read(1, 'w4');
  assert.equal((await send('PUT', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single', documentId: w4Doc })).statusCode, 200);
  assert.deepEqual((await docs('w4', jobId)).map((d) => d.id), [w4Doc]);

  const stateDoc = await read(1, 'state_w4');
  assert.equal((await send('PUT', `/v1/jobs/${jobId}/state-w4/XA`, { allowances: 1, documentId: stateDoc })).statusCode, 200);
  assert.deepEqual((await docs('state_w4', `${jobId}:XA`)).map((d) => d.id), [stateDoc]);

  const before = ['pay_stubs', 'tax_forms', 'tax_returns', 'jobs', 'w4s', 'state_w4s', 'document_links'].map(count);
  for (const [method, url, body] of [
    ['POST', '/v1/pay-stubs', { payDate: '2026-01-02', grossCents: 1000, netCents: 1000 }],
    ['POST', '/v1/tax-forms', { year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER', amountCents: 100 }],
    ['PUT', '/v1/tax-returns', { year: 2024, jurisdiction: 'federal' }],
    ['POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'offered' }],
    ['PUT', `/v1/jobs/${offer}/w4`, { filingStatus: 'single' }],
    ['PUT', `/v1/jobs/${offer}/state-w4/XB`, { allowances: 1 }],
  ] as const) {
    const res = await send(method, url, { ...body, documentId: 'nope' });
    assert.equal(res.statusCode, 400, url);
    assert.equal(res.json().field, 'documentId', url);
  }
  assert.deepEqual(['pay_stubs', 'tax_forms', 'tax_returns', 'jobs', 'w4s', 'state_w4s', 'document_links'].map(count), before);
});

test('deleting a record keeps a document still linked elsewhere; the last link takes it', async () => {
  const { send, read, exists, job, get } = setup();
  const jobId = await job();
  const doc = await read(2);
  const a = (await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-27', grossCents: 1000, netCents: 1000, documentId: doc })).json().id as string;
  const b = (await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-13', grossCents: 1000, netCents: 1000, documentId: doc })).json().id as string;
  assert.equal((await send('DELETE', `/v1/pay-stubs/${a}`)).statusCode, 200);
  assert.ok(exists(doc));
  assert.deepEqual((await get(`/v1/documents/${doc}`)).json().links, [{ recordType: 'pay_stub', recordId: b }]);
  assert.equal((await send('DELETE', `/v1/pay-stubs/${b}`)).statusCode, 200);
  assert.ok(!exists(doc));

  // the other record deletes, each the last link of its document
  const formDoc = await read(1, 'tax_form');
  const form = (await send('POST', '/v1/tax-forms', { year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER', amountCents: 100, documentId: formDoc })).json().id as string;
  const returnDoc = await read(1, 'tax_return');
  const ret = (await send('PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal', documentId: returnDoc })).json().id as string;
  const w4Doc = await read(1, 'w4');
  await send('PUT', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single', documentId: w4Doc });
  const stateDoc = await read(1, 'state_w4');
  await send('PUT', `/v1/jobs/${jobId}/state-w4/XA`, { allowances: 1, documentId: stateDoc });
  await send('DELETE', `/v1/tax-forms/${form}`);
  await send('DELETE', `/v1/tax-returns/${ret}`);
  await send('DELETE', `/v1/jobs/${jobId}/w4`);
  await send('DELETE', `/v1/jobs/${jobId}/state-w4/XA`);
  assert.deepEqual([formDoc, returnDoc, w4Doc, stateDoc].map(exists), [false, false, false, false]);

  // a job's delete takes its W-4 and state forms with it, and their documents; its pay stubs stay (unassigned), and so does their document
  const offerDoc = await read(1, 'offer');
  const offer = (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'offered', documentId: offerDoc })).json().id as string;
  const w4b = await read(1, 'w4');
  await send('PUT', `/v1/jobs/${offer}/w4`, { filingStatus: 'single', documentId: w4b });
  const stateB = await read(1, 'state_w4');
  await send('PUT', `/v1/jobs/${offer}/state-w4/XB`, { allowances: 1, documentId: stateB });
  const stubs = await read(2);
  for (const payDate of ['2026-02-27', '2026-03-13']) await send('POST', '/v1/pay-stubs', { jobId: offer, payDate, grossCents: 2000, netCents: 2000, documentId: stubs });
  assert.equal((await send('DELETE', `/v1/jobs/${offer}`)).statusCode, 200);
  assert.deepEqual([offerDoc, w4b, stateB, stubs].map(exists), [false, false, false, true]);
  assert.deepEqual((await get(`/v1/documents/${stubs}`)).json().links.map((l: { recordType: string }) => l.recordType), ['pay_stub', 'pay_stub']);
});

test('re-saving a W-4, state form or tax return with a new document replaces its link; the same document re-sent stays', async () => {
  const { send, read, exists, job, docs, deps } = setup();
  const jobId = await job();
  for (const [kind, url, body, recordId] of [
    ['w4', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single' }, () => jobId],
    ['state_w4', `/v1/jobs/${jobId}/state-w4/XA`, { allowances: 1 }, () => `${jobId}:XA`],
    ['tax_return', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal' }, () => deps.db.prepare("SELECT id FROM tax_returns WHERE year = 2025").pluck().get() as string],
  ] as const) {
    const first = await read(1, kind);
    assert.equal((await send('PUT', url, { ...body, documentId: first })).statusCode, 200, kind);
    assert.equal((await send('PUT', url, { ...body, documentId: first })).statusCode, 200, kind);
    assert.deepEqual((await docs(kind, recordId())).map((d) => d.id), [first], `${kind}: the same document re-sent keeps its link`);
    const second = await read(1, kind);
    await send('PUT', url, { ...body, documentId: second });
    assert.deepEqual((await docs(kind, recordId())).map((d) => d.id), [second], kind);
    assert.ok(!exists(first), `${kind}: the replaced document, linked nowhere else, goes`);
  }
  // a replaced document still linked to another record stays
  const other = await job();
  const shared = await read(1, 'w4');
  await send('PUT', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single', documentId: shared });
  await send('PUT', `/v1/jobs/${other}/w4`, { filingStatus: 'single', documentId: shared });
  await send('PUT', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single', documentId: await read(1, 'w4') });
  assert.deepEqual((await docs('w4', other)).map((d) => d.id), [shared]);
  assert.equal((await docs('w4', jobId)).length, 1);
});

test('a document of another kind is a 400 that saves nothing', async () => {
  const { send, read, job, deps } = setup();
  const count = (table: string) => deps.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  const jobId = await job();
  const stub = await read(1, 'pay_stub');
  const offer = await read(1, 'offer');
  const before = ['tax_forms', 'tax_returns', 'jobs', 'w4s', 'state_w4s', 'pay_stubs', 'document_links'].map(count);
  for (const [method, url, body, documentId] of [
    ['POST', '/v1/tax-forms', { year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER', amountCents: 100 }, stub],
    ['PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal' }, stub],
    ['POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'offered' }, stub],
    ['PUT', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single' }, offer],
    ['PUT', `/v1/jobs/${jobId}/state-w4/XA`, { allowances: 1 }, stub],
    ['POST', '/v1/pay-stubs', { payDate: '2026-01-02', grossCents: 1000, netCents: 1000 }, offer],
  ] as const) {
    const res = await send(method, url, { ...body, documentId });
    assert.equal(res.statusCode, 400, url);
    assert.equal(res.json().field, 'documentId', url);
  }
  assert.deepEqual(['tax_forms', 'tax_returns', 'jobs', 'w4s', 'state_w4s', 'pay_stubs', 'document_links'].map(count), before);
});

test('unlinked documents older than 24 hours are purged on each read, each list and at startup; linked ones stay', async () => {
  const { deps, get, send, read, exists, job } = setup();
  const t0 = Date.parse('2026-03-15T12:00:00Z');
  const old = await read();
  const kept = await read(1, 'w4');
  await send('PUT', `/v1/jobs/${await job()}/w4`, { filingStatus: 'single', documentId: kept });
  deps.now = () => new Date(t0 + 24 * 3_600_000);
  const young = await read();
  assert.ok(exists(old), 'exactly 24 hours is not older');
  deps.now = () => new Date(t0 + 24 * 3_600_000 + 1);
  await read();
  assert.deepEqual([old, kept, young].map(exists), [false, true, true]);
  deps.now = () => new Date(t0 + 48 * 3_600_000 + 1);
  await get('/v1/documents');
  assert.ok(!exists(young), 'and on each list');
  assert.equal(purgeUnlinked(deps.db, new Date(t0 + 49 * 3_600_000)), 1);
  assert.ok(exists(kept));
});

test('a repeated document recordId is a bad filter', async () => {
  const { get } = setup();
  const r = await get('/v1/documents?recordType=w4&recordId=quill&recordId=wren');
  assert.deepEqual([r.statusCode, r.json().field], [400, 'recordId']);
});

test('the list is newest first and filters by record; DELETE drops the pages and keeps the record', async () => {
  const { deps, get, send, read, job } = setup();
  const jobId = await job();
  const first = await read();
  deps.now = () => new Date('2026-03-15T13:00:00Z');
  const second = await read(2, 'w4');
  await send('PUT', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single', documentId: second });
  const all = (await get('/v1/documents')).json().documents as { id: string; pageCount: number; links: unknown[] }[];
  assert.deepEqual(all.map((d) => [d.id, d.pageCount, d.links]), [[second, 2, [{ recordType: 'w4', recordId: jobId }]], [first, 1, []]]);
  assert.deepEqual((await get(`/v1/documents?recordType=w4&recordId=${jobId}`)).json().documents.map((d: { id: string }) => d.id), [second]);
  assert.equal((await get('/v1/documents?recordType=bogus&recordId=x')).json().field, 'recordType');

  assert.equal((await send('DELETE', `/v1/documents/${second}`, undefined, 'del')).statusCode, 200);
  assert.equal((await send('DELETE', `/v1/documents/${second}`, undefined, 'del')).statusCode, 200, 'a retried delete replays');
  assert.equal((await send('DELETE', `/v1/documents/${second}`)).statusCode, 404);
  assert.equal((await get(`/v1/documents/${second}/pages/1`)).statusCode, 404);
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM document_pages WHERE document_id = ?').pluck().get(second), 0);
  assert.equal((await get(`/v1/jobs/${jobId}`)).json().w4.filingStatus, 'single');
});

const rereadOf = (app: ReturnType<typeof setup>['app'], id: string) => app.inject({ method: 'POST', url: `/v1/documents/${id}/read`, headers: AUTH });

test('re-reading a multi-stub document updates the stubs it saved (by pay date) and creates the rest', async () => {
  const { app, get, send, read, docs, job, profileReader, deps } = setup();
  const jobId = await job();
  const saveA = { payDate: '2026-02-27', grossCents: 1000, netCents: 1000 };
  const saveB = { payDate: '2026-03-13', grossCents: 2000, netCents: 2000 };
  const a = { employer: 'SYNTHETIC EMPLOYER', ...saveA };
  const b = { employer: 'SYNTHETIC EMPLOYER', ...saveB };
  profileReader.next = stubRead([a, b]);
  const doc = await read(2);
  const stubA = (await send('POST', '/v1/pay-stubs', { ...saveA, jobId, documentId: doc })).json().id as string;

  // the re-read corrects stub A's amounts: matched by pay date, not by the duplicate test
  profileReader.next = stubRead([{ ...a, grossCents: 1100, netCents: 1100 }, b]);
  const res = await rereadOf(app, doc);
  assert.equal(res.statusCode, 200, res.body);
  const r = res.json();
  assert.equal(r.documentId, doc);
  assert.deepEqual(r.stubs.map((s: { recordId?: string }) => s.recordId), [stubA, undefined]);
  assert.deepEqual(profileReader.calls.at(-1)!.pages, [page(1), page(2)], 'the reader gets the stored pages');
  assert.equal(deps.db.prepare('SELECT COUNT(*) FROM documents').pluck().get(), 1, 'a re-read keeps no new copy');

  assert.equal((await send('PATCH', `/v1/pay-stubs/${stubA}`, { grossCents: 1100, netCents: 1100, documentId: doc })).statusCode, 200);
  const created = await send('POST', '/v1/pay-stubs', { ...saveB, jobId, documentId: doc });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal((await get(`/v1/pay-stubs/${stubA}`)).json().grossCents, 1100);
  assert.deepEqual((await docs('pay_stub', created.json().id)).map((d) => d.id), [doc]);
  assert.deepEqual((await docs('pay_stub', stubA)).map((d) => d.id), [doc]);

  // a fresh read of the same stubs finds both by the duplicate test
  profileReader.next = stubRead([{ ...a, grossCents: 1100, netCents: 1100 }, b]);
  const fresh = (await app.inject({ method: 'POST', url: '/v1/profile/read', headers: AUTH, payload: { kind: 'pay_stub', pages: [page(1).toString('base64')] } })).json();
  assert.deepEqual(fresh.stubs.map((s: { recordId?: string; saved: boolean }) => [s.recordId, s.saved]), [[stubA, true], [created.json().id, true]]);
});

test('a re-read pairs same-day stubs by their amounts, and a stub whose pay date reads differently with one the document already saved', async () => {
  const { app, send, read, job, profileReader } = setup();
  const jobId = await job();
  const regular = { employer: 'SYNTHETIC EMPLOYER', payDate: '2026-02-27', grossCents: 1000, netCents: 1000 };
  const bonus = { ...regular, grossCents: 5000, netCents: 5000 };
  profileReader.next = stubRead([regular, bonus]);
  const doc = await read(2);
  // saved in the other order than the pages
  const bonusId = (await send('POST', '/v1/pay-stubs', { ...bonus, employer: undefined, jobId, documentId: doc })).json().id as string;
  const regularId = (await send('POST', '/v1/pay-stubs', { ...regular, employer: undefined, jobId, documentId: doc })).json().id as string;
  const recordIds = async () => (await rereadOf(app, doc)).json().stubs.map((s: { recordId?: string }) => s.recordId);
  assert.deepEqual(await recordIds(), [regularId, bonusId]);
  for (const [i, s] of [[0, regular], [1, bonus]] as const) {
    const res = await send('PATCH', `/v1/pay-stubs/${[regularId, bonusId][i]}`, { ...s, employer: undefined, documentId: doc });
    assert.equal(res.statusCode, 200, res.body);
  }
  // the regular stub was corrected by hand to the 16th; the re-read still says the 15th
  await send('PATCH', `/v1/pay-stubs/${regularId}`, { payDate: '2026-02-16' });
  await send('PATCH', `/v1/pay-stubs/${bonusId}`, { payDate: '2026-02-20' });
  profileReader.next = stubRead([{ ...regular, payDate: '2026-02-15' }, { ...bonus, payDate: '2026-02-15' }]);
  assert.deepEqual(await recordIds(), [regularId, bonusId], 'same amounts first');
  profileReader.next = stubRead([{ ...regular, payDate: '2026-02-15', grossCents: 1001, netCents: 1001 }, { ...bonus, payDate: '2026-02-15', grossCents: 5001, netCents: 5001 }]);
  assert.deepEqual(await recordIds(), [regularId, bonusId], 'then by pay date');
  profileReader.next = stubRead([{ ...regular, payDate: '2026-02-15' }]);
  const fresh = (await app.inject({ method: 'POST', url: '/v1/profile/read', headers: AUTH, payload: { kind: 'pay_stub', pages: [page(1).toString('base64')] } })).json();
  assert.equal(fresh.stubs[0].recordId, undefined, 'a fresh read pairs only by the duplicate test');
});

test('a stub PATCH runs the duplicate test only when job, pay date or amounts change; its own old document, linked nowhere else, goes', async () => {
  const { send, read, docs, exists, job, deps } = setup();
  const jobId = await job();
  const stub = { jobId, payDate: '2026-02-27', grossCents: 1000, netCents: 1000 };
  const old = await read();
  const a = (await send('POST', '/v1/pay-stubs', { ...stub, documentId: old })).json().id as string;
  // a duplicate saved before the duplicate test existed
  deps.db.prepare(`INSERT INTO pay_stubs (id, job_id, pay_date, gross_cents, federal_cents, state_cents, social_security_cents, medicare_cents,
    retirement_cents, other_deductions_cents, net_cents, created_at) VALUES ('legacy', ?, ?, ?, 0, 0, 0, 0, 0, 0, ?, 'x')`).run(jobId, stub.payDate, stub.grossCents, stub.netCents);
  const doc = await read();
  assert.equal((await send('PATCH', `/v1/pay-stubs/${a}`, { documentId: doc })).statusCode, 200);
  assert.deepEqual([exists(old), (await docs('pay_stub', a)).map((d) => d.id)], [false, [doc]]);
  assert.equal((await send('PATCH', '/v1/pay-stubs/legacy', { grossCents: 900, netCents: 900 })).statusCode, 200);
  assert.equal((await send('PATCH', '/v1/pay-stubs/legacy', { grossCents: 1000, netCents: 1000 })).json().code, 'DUPLICATE_STUB');
});

test('a state form moved to another state keeps its document once the old state is deleted', async () => {
  const { send, read, docs, exists, job } = setup();
  const jobId = await job();
  const doc = await read(1, 'state_w4');
  await send('PUT', `/v1/jobs/${jobId}/state-w4/XA`, { allowances: 1, documentId: doc });
  assert.equal((await send('PUT', `/v1/jobs/${jobId}/state-w4/XB`, { allowances: 1, documentId: doc })).statusCode, 200);
  assert.equal((await send('DELETE', `/v1/jobs/${jobId}/state-w4/XA`)).statusCode, 200);
  assert.ok(exists(doc));
  assert.deepEqual((await docs('state_w4', `${jobId}:XB`)).map((d) => d.id), [doc]);
});

test('reading a single-record kind returns the record it updates: the linked one on a re-read, an obvious existing one on a fresh read', async (t) => {
  const logged = t.mock.method(console, 'log', () => {});
  const differences = () => logged.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes('profile read differs'));
  const { app, send, read, job, profileReader, deps, docs, exists } = setup();
  const jobId = await job();
  const single = (kind: ProfileKind, draft: object) => { profileReader.next = { kind, draft: ProfileDrafts[kind].parse(draft), uncertain: [], model: 'fake-model' } as never; };
  const freshRead = async (kind: ProfileKind) => (await app.inject({ method: 'POST', url: '/v1/profile/read', headers: AUTH, payload: { kind, pages: [page(1).toString('base64')] } })).json();
  const returnId = () => deps.db.prepare('SELECT id FROM tax_returns').pluck().get() as string;
  const formId = () => deps.db.prepare('SELECT id FROM tax_forms').pluck().get() as string;
  for (const [kind, draft, method, url, body, recordId] of [
    ['w4', { employer: 'synthetic employer ', filingStatus: 'single', exempt: false }, 'PUT', `/v1/jobs/${jobId}/w4`, { filingStatus: 'single', exempt: false, deductionsCents: 300 }, () => jobId],
    ['state_w4', { employer: 'SYNTHETIC EMPLOYER', state: 'XA', allowances: 1 }, 'PUT', `/v1/jobs/${jobId}/state-w4/XA`, { allowances: 1 }, () => `${jobId}:XA`],
    ['tax_return', { year: 2025, jurisdiction: 'federal', claimedAsDependent: true }, 'PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal', claimedAsDependent: true, agiCents: 300 }, returnId],
    ['tax_form', { year: 2025, kind: 'w2', payer: 'Synthetic Employer', amountCents: 100 }, 'POST', '/v1/tax-forms', { year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER', amountCents: 100 }, formId],
  ] as const) {
    single(kind, draft);
    const first = await freshRead(kind);
    assert.equal(first.recordId, undefined, `${kind}: nothing saved yet`);
    assert.ok([200, 201].includes((await send(method, url, { ...body, documentId: first.documentId })).statusCode), kind);
    const again = await rereadOf(app, first.documentId);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual([again.json().recordId, again.json().documentId], [recordId(), first.documentId], `${kind}: re-read`);
    // the same values: the new pages are kept with the record, in place of the old, and nothing is left to review
    const same = await freshRead(kind);
    assert.deepEqual([same.recordId, same.saved], [recordId(), true], `${kind}: fresh read finds the saved one`);
    assert.deepEqual((await docs(kind, recordId())).map((d) => d.id), [same.documentId], `${kind}: kept`);
    assert.ok(!exists(first.documentId), `${kind}: the old pages go`);
    // a value the pages don't show is no difference, and comes back as saved for a review
    if (kind === 'w4') assert.equal(same.draft.deductionsCents, 300);
    if (kind === 'tax_return') assert.equal(same.draft.agiCents, 300);
    // pages showing only what found the record are reviewed
    single(kind, Object.fromEntries(Object.entries(draft).filter(([k]) => ['employer', 'year', 'jurisdiction', 'kind', 'payer', 'state'].includes(k))));
    assert.deepEqual([(await freshRead(kind)).recordId, (await freshRead(kind)).saved], [recordId(), undefined], `${kind}: nothing but the match`);
    assert.equal(differences().at(-1), `[hermes] profile read differs kind=${kind} fields=none-read`);
    // one value differs: reviewed
    const [field, other] = kind === 'tax_form' ? ['amountCents', 200] : kind === 'tax_return' ? ['wagesCents', 5] : ['extraWithholdingCents', 5];
    single(kind, { ...draft, [field]: other });
    const differs = await freshRead(kind);
    assert.deepEqual([differs.recordId, differs.saved], [recordId(), undefined], `${kind}: a different value is reviewed`);
    // the log names the field, and nothing of its value
    assert.equal(differences().at(-1), `[hermes] profile read differs kind=${kind} fields=${field}`);
    assert.deepEqual((await docs(kind, recordId())).map((d) => d.id), [same.documentId], `${kind}: not kept unreviewed`);
  }
  // a state form for another state, or a W-4 when two jobs share the employer name, isn't obvious
  single('state_w4', { employer: 'SYNTHETIC EMPLOYER', state: 'XB' });
  assert.equal((await freshRead('state_w4')).recordId, undefined);
  await send('PUT', `/v1/jobs/${await job()}/w4`, { filingStatus: 'single' });
  single('w4', { employer: 'SYNTHETIC EMPLOYER' });
  assert.equal((await freshRead('w4')).recordId, undefined);

  // an offer: the linked job on a re-read
  single('offer', { employer: 'SYNTHETIC EMPLOYER', baseCents: 100 });
  const offerDoc = await read(1, 'offer');
  const offer = (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'offered', documentId: offerDoc })).json().id as string;
  assert.equal((await rereadOf(app, offerDoc)).json().recordId, offer);
  // a fresh one: the employer's one job with its start date
  const add = async (employer: string, startDate?: string) => {
    const res = await send('POST', '/v1/jobs', { employer, status: 'accepted', startDate });
    assert.equal(res.statusCode, 201, res.body);
    return res.json().id as string;
  };
  const found = async (employer: string, startDate?: string) => { single('offer', { employer, startDate }); return (await freshRead('offer')).recordId as string | undefined; };
  assert.equal(await found('Synthetic Other', '2026-05-18'), undefined, 'no job there yet');
  const intern = await add('Synthetic Other', '2026-05-18');
  const fullTime = await add('Synthetic Other', '2026-09-07');
  assert.deepEqual([await found(' synthetic other ', '2026-05-18'), await found('Synthetic Other', '2026-09-07')], [intern, fullTime]);
  assert.equal(await found('Synthetic Other', '2026-11-02'), undefined, 'another start date is a new job');
  await add('Synthetic Other', '2026-05-18');
  assert.equal(await found('Synthetic Other', '2026-05-18'), undefined, 'two jobs start that day');
  await add('Synthetic Third');
  const dated = await add('Synthetic Fourth', '2026-01-05');
  assert.deepEqual([await found('Synthetic Third', '2026-05-18'), await found('Synthetic Third'), await found('Synthetic Fourth')], [undefined, undefined, undefined], 'a missing start date matches nothing');
  assert.equal(await found('Synthetic Fourth', '2026-01-05'), dated);
});

test('PATCH replaces a record\'s document (an old one linked nowhere else goes); a bad documentId saves nothing', async () => {
  const { send, read, docs, exists, job, deps } = setup();
  const jobId = await job();
  const run = await read(2);
  const stubId = (await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-27', grossCents: 1000, netCents: 1000, documentId: run })).json().id as string;
  const otherStub = (await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-13', grossCents: 1000, netCents: 1000, documentId: run })).json().id as string;
  const oldForm = await read(1, 'tax_form');
  const formId = (await send('POST', '/v1/tax-forms', { year: 2025, kind: 'w2', payer: 'SYNTHETIC EMPLOYER', amountCents: 100, documentId: oldForm })).json().id as string;
  const oldOffer = await read(1, 'offer');
  const offerId = (await send('POST', '/v1/jobs', { employer: 'SYNTHETIC EMPLOYER', status: 'offered', documentId: oldOffer })).json().id as string;
  for (const [url, recordType, recordId, documentId, body] of [
    [`/v1/pay-stubs/${stubId}`, 'pay_stub', stubId, await read(1, 'pay_stub'), { netCents: 1000 }],
    [`/v1/tax-forms/${formId}`, 'tax_form', formId, await read(1, 'tax_form'), { amountCents: 200 }],
    [`/v1/jobs/${offerId}`, 'job', offerId, await read(1, 'offer'), { baseCents: 100 }],
  ] as const) {
    const before = deps.db.prepare('SELECT COUNT(*) FROM document_links').pluck().get();
    for (const bad of ['nope', recordType === 'job' ? await read(1, 'w4') : await read(1, 'offer')]) {
      const res = await send('PATCH', url, { ...body, documentId: bad });
      assert.deepEqual([res.statusCode, res.json().field], [400, 'documentId'], url);
    }
    assert.equal(deps.db.prepare('SELECT COUNT(*) FROM document_links').pluck().get(), before);
    assert.equal((await send('PATCH', url, { documentId }, `p-${recordType}`)).statusCode, 200, url);
    assert.equal((await send('PATCH', url, { documentId }, `p-${recordType}`)).statusCode, 200, `${url}: a retried PATCH replays`);
    assert.deepEqual((await docs(recordType, recordId)).map((d) => d.id), [documentId], url);
  }
  assert.equal(deps.db.prepare('SELECT amount_cents FROM tax_forms').pluck().get(), 100, 'a refused PATCH changes nothing');
  assert.deepEqual([run, oldForm, oldOffer].map(exists), [true, false, false], 'a stub run still linked to another stub stays');
  assert.deepEqual((await docs('pay_stub', otherStub)).map((d) => d.id), [run]);
});

test('a PATCH that makes a stub a duplicate of another is a 409', async () => {
  const { send, job } = setup();
  const jobId = await job();
  await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-02-27', grossCents: 1000, netCents: 1000 });
  const b = (await send('POST', '/v1/pay-stubs', { jobId, payDate: '2026-03-13', grossCents: 1000, netCents: 1000 })).json().id as string;
  const res = await send('PATCH', `/v1/pay-stubs/${b}`, { payDate: '2026-02-27' });
  assert.deepEqual([res.statusCode, res.json().code], [409, 'DUPLICATE_STUB']);
  assert.equal((await send('PATCH', `/v1/pay-stubs/${b}`, { payDate: '2026-03-13', grossCents: 1000 })).statusCode, 200, 'matching itself is fine');
});

test('a W-4, state form, return or offer document links to one record of its type: saving it to another moves the link', async () => {
  const { send, read, docs, job, deps } = setup();
  const [a, b] = [await job(), await job()];
  for (const [kind, save, recordId] of [
    ['w4', (j: string, documentId: string) => send('PUT', `/v1/jobs/${j}/w4`, { filingStatus: 'single', documentId }), (j: string) => j],
    ['state_w4', (j: string, documentId: string) => send('PUT', `/v1/jobs/${j}/state-w4/XA`, { allowances: 1, documentId }), (j: string) => `${j}:XA`],
    ['offer', (j: string, documentId: string) => send('PATCH', `/v1/jobs/${j}`, { documentId }), (j: string) => j],
  ] as const) {
    const doc = await read(1, kind);
    assert.equal((await save(a, doc)).statusCode, 200, kind);
    assert.equal((await save(b, doc)).statusCode, 200, kind);
    const type = kind === 'offer' ? 'job' : kind;
    assert.deepEqual([(await docs(type, recordId(a))).length, (await docs(type, recordId(b))).map((d) => d.id)], [0, [doc]], kind);
  }
  const doc = await read(1, 'tax_return');
  await send('PUT', '/v1/tax-returns', { year: 2024, jurisdiction: 'federal', documentId: doc });
  await send('PUT', '/v1/tax-returns', { year: 2025, jurisdiction: 'federal', documentId: doc });
  assert.deepEqual(deps.db.prepare("SELECT r.year FROM document_links l JOIN tax_returns r ON r.id = l.record_id WHERE l.document_id = ?").pluck().all(doc), [2025]);
});

test('a document deleted while it is re-read is a 404', async () => {
  const { app, send, read, profileReader } = setup();
  const doc = await read();
  let release!: () => void;
  profileReader.hold = new Promise<void>((r) => { release = r; });
  const reread = rereadOf(app, doc);
  while (profileReader.calls.length < 2) await new Promise((r) => setImmediate(r));
  assert.equal((await send('DELETE', `/v1/documents/${doc}`)).statusCode, 200);
  release();
  const res = await reread;
  assert.deepEqual([res.statusCode, res.json().code], [404, 'NOT_FOUND']);
});

test('a re-read shares the reader guard; an unknown document is 404', async () => {
  const { app, read, profileReader } = setup();
  const doc = await read();
  assert.equal((await rereadOf(app, 'nope')).statusCode, 404);
  let release!: () => void;
  profileReader.hold = new Promise<void>((r) => { release = r; });
  const busy = app.inject({ method: 'POST', url: '/v1/profile/read', headers: AUTH, payload: { kind: 'pay_stub', pages: [page(1).toString('base64')] } });
  while (profileReader.calls.length < 2) await new Promise((r) => setImmediate(r));
  const res = await rereadOf(app, doc);
  assert.deepEqual([res.statusCode, res.json().code], [409, 'READ_IN_PROGRESS']);
  release();
  assert.equal((await busy).statusCode, 200);
});
