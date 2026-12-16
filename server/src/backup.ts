import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = /^hermes-\d{8}T\d{6}Z\.db\.age$/;
const dbFiles = (path: string) => [`${path}-wal`, `${path}-shm`, `${path}-journal`, path];

// SQLite can replay an old log over a newly restored database.
function assertUnused(path: string): void {
  const existing = dbFiles(path).find(existsSync);
  if (existing) throw new Error(`refusing to overwrite ${existing}`);
}

function reserveCopy(path: string): void {
  assertUnused(path);
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
}

export function backupName(now: Date): string {
  return `hermes-${now.toISOString().replace(/\.\d{3}/, '').replace(/[-:]/g, '')}.db.age`;
}

// Throws unless `path` is an intact Hermes database (has the migrations table).
function assertIntact(path: string): void {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('integrity check failed');
    db.prepare('SELECT MAX(version) FROM migrations').get();
  } finally {
    db.close();
  }
}

export async function createBackup(opts: { dbPath: string; dir: string; recipient: string; now: Date }): Promise<string> {
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  // A killed run leaves plaintext behind, but recent files may still be in use.
  for (const n of readdirSync(opts.dir)) {
    const suffix = n.match(/\.(?:tmp-db(?:-wal|-shm|-journal)?|partial)$/);
    if (!suffix || !NAME.test(n.slice(0, suffix.index))) continue;
    const path = join(opts.dir, n);
    // gone already when the running backup renamed or removed it
    const mtime = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (mtime !== undefined && Date.now() - mtime > 3600_000) rmSync(path, { force: true });
  }
  const final = join(opts.dir, backupName(opts.now));
  const tmp = `${final}.tmp-db`;
  const partial = `${final}.partial`;
  if (existsSync(partial)) throw new Error(`refusing to overwrite ${partial}`);
  reserveCopy(tmp);
  try {
    if (existsSync(final)) throw new Error('a backup with this timestamp already exists');
    // separate read-only connection: safe while the server writes; includes committed WAL frames
    const src = new Database(opts.dbPath, { readonly: true, fileMustExist: true });
    try {
      await src.backup(tmp);
    } finally {
      src.close();
    }
    assertIntact(tmp);
    execFileSync('age', ['-r', opts.recipient, '-o', partial, tmp], { stdio: ['ignore', 'ignore', 'pipe'] });
    renameSync(partial, final);
    return final;
  } finally {
    rmSync(partial, { force: true });
    for (const file of dbFiles(tmp)) rmSync(file, { force: true });
  }
}

const RECENT_MS = 48 * 3600_000;
const stampMs = (n: string): number => Date.UTC(+n.slice(7, 11), +n.slice(11, 13) - 1, +n.slice(13, 15), +n.slice(16, 18), +n.slice(18, 20), +n.slice(20, 22));

export function pruneBackups(dir: string, keepDaily = 14, keepMonthly = 12, now: Date = new Date()): string[] {
  const names = readdirSync(dir).filter((n) => NAME.test(n)).sort().reverse();
  // everything from the last 48 h stays, so a pre-deploy backup outlives a later backup the same day
  const keep = new Set<string>(names.filter((n) => now.getTime() - stampMs(n) < RECENT_MS));
  for (const [digits, limit] of [[8, keepDaily], [6, keepMonthly]] as const) {
    const seen = new Set<string>();
    for (const n of names) {
      if (seen.size >= limit) break;
      const period = n.slice(7, 7 + digits);
      if (!seen.has(period)) keep.add(n);
      seen.add(period);
    }
  }
  const removed = names.filter((n) => !keep.has(n));
  for (const n of removed) rmSync(join(dir, n), { force: true });
  return removed;
}

export function restoreBackup(opts: { archive: string; identity: string; out: string }): void {
  const partial = `${opts.out}.partial`;
  reserveCopy(partial);
  try {
    assertUnused(opts.out);
    execFileSync('age', ['-d', '-i', opts.identity, '-o', partial, opts.archive], { stdio: ['ignore', 'ignore', 'pipe'] });
    assertIntact(partial);
    renameSync(partial, opts.out);
  } finally {
    for (const file of dbFiles(partial)) rmSync(file, { force: true });
  }
}
