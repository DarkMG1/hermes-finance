import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Finding = { path: string; line: number; kind: 'term' | 'email' | 'docs' | 'file'; termIndex?: number };

const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const ALLOWED_EMAIL = /(@users\.noreply\.github\.com|@example\.com|@example\.org|\.test)$/i;
const alnum = (c: string | undefined) => c !== undefined && /[A-Za-z0-9]/.test(c);

function hasTerm(line: string, term: string): boolean {
  const hay = line.toLowerCase();
  const needle = term.toLowerCase();
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    if (!alnum(line[i - 1]) && !alnum(line[i + needle.length])) return true;
  }
  return false;
}

// Terms are written as words; code and names join them in camelCase (zorblaxRate, ZORBLAXBank).
export const splitCamel = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2');

export function parseDenylist(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

// '<path>\t<exact line text>' per entry; one trailing \r is dropped, as on scanned lines
export function parseAllowlist(text: string): Set<string> {
  return new Set(text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l && !l.startsWith('#')));
}

export function findPersonalData(
  files: { path: string; content: string }[],
  terms: string[],
  allow: Set<string> = new Set(),
): Finding[] {
  const out: Finding[] = [];
  for (const { path, content } of files) {
    if (path.startsWith('docs/')) out.push({ path, line: 0, kind: 'docs' });
    if (/\.(csv|pdf|age|db|sqlite\w*)$/i.test(path)) out.push({ path, line: 0, kind: 'file' });
    content.split('\n').forEach((text, i) => {
      const line = i + 1;
      const split = splitCamel(text);
      if (allow.has(`${path}\t${text.replace(/\r$/, '')}`)) return;
      terms.forEach((term, termIndex) => {
        if (term && (hasTerm(text, term) || (split !== text && hasTerm(split, term)))) out.push({ path, line, kind: 'term', termIndex });
      });
      if (text.includes('@') && (text.match(EMAIL) ?? []).some((m) => !ALLOWED_EMAIL.test(m))) {
        out.push({ path, line, kind: 'email' });
      }
    });
  }
  return out;
}

export function findMessagePersonalData(message: string, terms: string[], allow?: Set<string>): Finding[] {
  return findPersonalData([{ path: 'commit message', content: message }], terms, allow);
}

export function formatFinding(f: Finding): string {
  if (f.kind === 'docs') return `${f.path}: docs/ must never be committed`;
  if (f.kind === 'file') return `${f.path}: statements, exports, backups and databases must never be committed`;
  if (f.kind === 'email') return `${f.path}:${f.line}: email address`;
  return `${f.path}:${f.line}: personal data (term #${f.termIndex})`;
}

// Throws on a missing or empty denylist; a missing allowlist is an empty one.
export function loadLists(): { terms: string[]; allow: Set<string> } {
  const denylist =
    process.env['HERMES_DENYLIST'] ?? join(homedir(), '.config', 'hermes', 'personal-denylist.txt');
  if (!existsSync(denylist)) throw new Error(`personal-data check: denylist not found at ${denylist}`);
  const terms = parseDenylist(readFileSync(denylist, 'utf8'));
  if (!terms.length) throw new Error(`personal-data check: denylist at ${denylist} has no terms`);
  const allowlist =
    process.env['HERMES_ALLOWLIST'] ?? join(homedir(), '.config', 'hermes', 'personal-allowlist.txt');
  return { terms, allow: existsSync(allowlist) ? parseAllowlist(readFileSync(allowlist, 'utf8')) : new Set() };
}

function stagedFiles(): { path: string; content: string }[] {
  const names = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const files: { path: string; content: string }[] = [];
  for (const path of names) {
    const buf = execFileSync('git', ['show', `:${path}`], { maxBuffer: 256 * 1024 * 1024 });
    // a binary file is listed with no text, so its name is still checked
    files.push({ path, content: buf.includes(0) ? '' : buf.toString('utf8') });
  }
  return files;
}

function main(): void {
  let lists: ReturnType<typeof loadLists>;
  try {
    lists = loadLists();
  } catch (e) {
    console.log((e as Error).message);
    process.exit(1);
  }
  const { terms, allow } = lists;
  const messageFile = process.argv[2] === '--message' ? process.argv[3] : undefined;
  if (process.argv[2] === '--message' && !messageFile) {
    console.log('personal-data check: --message needs a file');
    process.exit(1);
  }
  const findings = messageFile
    ? findMessagePersonalData(readFileSync(messageFile, 'utf8'), terms, allow)
    : findPersonalData(stagedFiles(), terms, allow);
  for (const f of findings) console.log(formatFinding(f));
  if (findings.length) process.exit(1);
  console.log('personal-data check: clean');
}

if (import.meta.main) main();
