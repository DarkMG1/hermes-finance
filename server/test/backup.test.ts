import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { backupName, createBackup, pruneBackups, restoreBackup } from '../src/backup.ts';
import { makeTestDeps, seedAccount, seedTxn } from './helpers.ts';

function ageKeys(dir: string, name = 'identity.txt'): { identity: string; recipient: string } {
  const identity = join(dir, name);
  execFileSync('age-keygen', ['-o', identity], { stdio: 'ignore' });
  return { identity, recipient: execFileSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).trim() };
}

async function liveDbWithBackup() {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'a1' });
  // written through the open WAL connection and not checkpointed: the backup must still contain it
  seedTxn(deps.db, { id: 't1', accountId: 'a1', date: '2026-01-02', amountCents: -1234 });
  const dir = mkdtempSync(join(tmpdir(), 'hermes-backup-'));
  const keys = ageKeys(dir);
  const out = join(dir, 'backups');
  const file = await createBackup({ dbPath: deps.config.dbPath, dir: out, recipient: keys.recipient, now: new Date('2026-10-08T03:45:00Z') });
  return { deps, dir, out, file, ...keys };
}

test('backupName is a sortable UTC stamp', () => {
  assert.equal(backupName(new Date('2026-10-08T03:45:07.123Z')), 'hermes-20261008T034507Z.db.age');
});

test('prune respects the exact 48-hour cutoff and separate day and month limits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-prune-'));
  const names = ['20240302T000000', '20240229T000001', '20240229T000000', '20240131T235959', '20240101T000000']
    .map((stamp) => `hermes-${stamp}Z.db.age`);
  for (const n of names) writeFileSync(join(dir, n), '');
  const now = new Date('2024-03-02T00:00:00Z');
  assert.deepEqual(pruneBackups(dir, 1, 3, now), [names[2], names[4]]);
  assert.deepEqual(pruneBackups(dir, 0, 0, now), [names[3]]);
  assert.deepEqual(readdirSync(dir).sort().reverse(), names.slice(0, 2));
});

test('backup of a live WAL database round-trips through age and restore', async () => {
  const { dir, out, file, identity } = await liveDbWithBackup();
  assert.equal(file, join(out, 'hermes-20261008T034500Z.db.age'));
  assert.deepEqual(readdirSync(out), ['hermes-20261008T034500Z.db.age']); // no tmp/partial leftovers
  assert.ok(!readFileSync(file).includes('SQLite format 3'), 'archive must be encrypted');
  const restored = join(dir, 'restored.db');
  restoreBackup({ archive: file, identity, out: restored });
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.partial')), []);
  const db = new Database(restored, { readonly: true });
  const row = db.prepare('SELECT amount_cents FROM transactions WHERE id = ?').get('t1') as { amount_cents: number };
  db.close();
  assert.equal(row.amount_cents, -1234);
});

test('restore refuses to overwrite an existing file and leaves it untouched', async () => {
  const { dir, file, identity } = await liveDbWithBackup();
  const target = join(dir, 'live.db');
  writeFileSync(target, 'keep');
  assert.throws(() => restoreBackup({ archive: file, identity, out: target }), /refusing to overwrite/);
  assert.equal(readFileSync(target, 'utf8'), 'keep');
});

test('restore leaves another restore in progress alone', async () => {
  const { dir, file, identity } = await liveDbWithBackup();
  const out = join(dir, 'restored.db');
  writeFileSync(`${out}.partial`, 'in progress');
  assert.throws(() => restoreBackup({ archive: file, identity, out }));
  assert.equal(readFileSync(`${out}.partial`, 'utf8'), 'in progress');
  assert.equal(existsSync(out), false);
});

test('restore refuses a leftover SQLite log at either destination', async () => {
  const { deps, dir, file, identity } = await liveDbWithBackup();
  deps.db.prepare("UPDATE transactions SET amount_cents = -2 WHERE id = 't1'").run();
  for (const suffix of ['-wal', '.partial-wal', '-shm', '-journal']) {
    const out = join(dir, `restore${suffix}.db`);
    copyFileSync(`${deps.config.dbPath}-wal`, out + suffix);
    assert.throws(() => restoreBackup({ archive: file, identity, out }), /refusing to overwrite/);
    assert.ok(existsSync(out + suffix) && !existsSync(out) && !existsSync(out + '.partial'));
  }
});

test('a second backup in the same second cannot claim or clean the first copy', async () => {
  const { deps } = makeTestDeps();
  const dir = mkdtempSync(join(tmpdir(), 'hermes-backup-'));
  const { recipient } = ageKeys(dir);
  const opts = { dbPath: deps.config.dbPath, dir, recipient, now: deps.now() };
  const first = createBackup(opts);
  const second = createBackup(opts);
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.deepEqual(readdirSync(dir).sort(), [backupName(opts.now), 'identity.txt']);
  const final = join(dir, backupName(opts.now));
  const archive = readFileSync(final);
  await assert.rejects(createBackup(opts), /already exists/);
  assert.deepEqual(readFileSync(final), archive);
});

test('backup refuses to overwrite an active encryption output', async () => {
  const { deps } = makeTestDeps();
  const dir = mkdtempSync(join(tmpdir(), 'hermes-backup-'));
  const { recipient } = ageKeys(dir);
  const partial = join(dir, backupName(deps.now()) + '.partial');
  writeFileSync(partial, 'in progress');
  await assert.rejects(createBackup({ dbPath: deps.config.dbPath, dir, recipient, now: deps.now() }));
  assert.equal(readFileSync(partial, 'utf8'), 'in progress');
});

test('stale files without a Hermes archive name survive backup cleanup', async () => {
  const { deps } = makeTestDeps();
  const dir = mkdtempSync(join(tmpdir(), 'hermes-backup-'));
  const { recipient } = ageKeys(dir);
  const other = ['synthetic.partial', 'synthetic.tmp-db', 'synthetic.tmp-db-wal'];
  for (const name of other) {
    writeFileSync(join(dir, name), 'keep');
    utimesSync(join(dir, name), 1, 1);
  }
  await createBackup({ dbPath: deps.config.dbPath, dir, recipient, now: deps.now() });
  for (const name of other) assert.equal(readFileSync(join(dir, name), 'utf8'), 'keep');
});

test('restore with the wrong identity fails and leaves no output behind', async () => {
  const { dir, file } = await liveDbWithBackup();
  const other = ageKeys(dir, 'other.txt');
  const target = join(dir, 'nope.db');
  assert.throws(() => restoreBackup({ archive: file, identity: other.identity, out: target }));
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(`${target}.partial`), false);
});

test('backup refuses a database path that does not exist instead of creating an empty one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-backup-'));
  const { recipient } = ageKeys(dir);
  await assert.rejects(createBackup({ dbPath: join(dir, 'missing.db'), dir: join(dir, 'b'), recipient, now: new Date() }));
  assert.equal(existsSync(join(dir, 'missing.db')), false);
});

test('prune keeps the 14 newest plus the newest of each of the last 12 months, and ignores other files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-prune-'));
  mkdirSync(dir, { recursive: true });
  for (let t = Date.UTC(2025, 0, 1); t <= Date.UTC(2026, 2, 15); t += 86_400_000) {
    writeFileSync(join(dir, backupName(new Date(t + 3.5 * 3_600_000))), '');
  }
  writeFileSync(join(dir, 'notes.txt'), 'not a backup');
  pruneBackups(dir);
  const left = readdirSync(dir).sort();
  assert.ok(left.includes('notes.txt'));
  const kept = left.filter((n) => n !== 'notes.txt');
  // 14 daily (2026-03-02..15) + month-ends 2026-02 back to 2025-04 (11) = 25
  assert.equal(kept.length, 25);
  assert.ok(kept.includes('hermes-20260302T033000Z.db.age'));
  assert.ok(!kept.includes('hermes-20260301T033000Z.db.age'));
  assert.ok(kept.includes('hermes-20250430T033000Z.db.age'));
  assert.ok(!kept.includes('hermes-20250331T033000Z.db.age'));
});

test('prune counts days, not files: extra same-day archives do not shrink the daily window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-prune-'));
  for (let d = 1; d <= 20; d += 1) writeFileSync(join(dir, backupName(new Date(Date.UTC(2026, 2, d, 3, 30)))), '');
  for (const h of [9, 15]) writeFileSync(join(dir, backupName(new Date(Date.UTC(2026, 2, 20, h)))), '');
  for (const h of [9, 15]) writeFileSync(join(dir, backupName(new Date(Date.UTC(2026, 2, 10, h)))), '');
  pruneBackups(dir);
  const kept = readdirSync(dir).sort();
  // newest of each of 2026-03-07..20 (14 days); March's newest is the 20th's 15:00 archive
  assert.equal(kept.length, 14);
  assert.ok(kept.includes('hermes-20260307T033000Z.db.age'));
  assert.ok(!kept.includes('hermes-20260306T033000Z.db.age'));
  assert.ok(kept.includes('hermes-20260320T150000Z.db.age'));
  assert.ok(!kept.includes('hermes-20260320T090000Z.db.age'));
  assert.ok(!kept.includes('hermes-20260320T033000Z.db.age'));
  assert.ok(kept.includes('hermes-20260310T150000Z.db.age'));
  assert.ok(!kept.includes('hermes-20260310T033000Z.db.age'));
});

test('pruning keeps every backup from the last 48 hours, so a pre-deploy backup survives a later one the same day', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-prune-'));
  for (const n of ['hermes-20261010T090000Z.db.age', 'hermes-20261010T104500Z.db.age', 'hermes-20261009T104500Z.db.age',
    'hermes-20261001T090000Z.db.age', 'hermes-20261001T104500Z.db.age']) writeFileSync(join(dir, n), '');
  const removed = pruneBackups(dir, 14, 12, new Date('2026-10-10T12:00:00Z'));
  assert.deepEqual(removed, ['hermes-20261001T090000Z.db.age'], 'only an older same-day duplicate goes');
});

test('a backup clears plaintext leftovers from a killed run', async () => {
  const { deps } = makeTestDeps();
  seedAccount(deps.db, { id: 'a1' });
  const dir = mkdtempSync(join(tmpdir(), 'hermes-backup-'));
  const { recipient } = ageKeys(dir);
  const out = join(dir, 'backups');
  mkdirSync(out);
  const stale = ['hermes-20261009T000000Z.db.age.tmp-db', 'hermes-20261009T000000Z.db.age.tmp-db-wal', 'hermes-20261009T000000Z.db.age.partial'];
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  for (const n of stale) {
    writeFileSync(join(out, n), 'plaintext');
    utimesSync(join(out, n), twoHoursAgo, twoHoursAgo);
  }
  // another backup still running: its file is fresh and must survive
  const running = 'hermes-20261010T034400Z.db.age.partial';
  writeFileSync(join(out, running), 'in progress');
  await createBackup({ dbPath: deps.config.dbPath, dir: out, recipient, now: new Date('2026-10-10T03:45:00Z') });
  assert.deepEqual(readdirSync(out).sort(), ['hermes-20261010T034400Z.db.age.partial', 'hermes-20261010T034500Z.db.age']);
});
