import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Finding = { path: string; line: number; kind: 'term' | 'email' | 'docs' | 'file'; termIndex?: number };

// the last label starts with a letter, so node@24.18.0 and checkout@v7.0.1 are not addresses
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z][A-Za-z0-9-]*(?![A-Za-z0-9-]|\.[A-Za-z0-9])/g;
const ALLOWED_EMAIL = /(@users\.noreply\.github\.com|@example\.com|@example\.org|\.test)$|^noreply@github\.com$/i;
const alnum = (c: string | undefined) => c !== undefined && /[A-Za-z0-9]/.test(c);

function countTerm(line: string, term: string): number {
  const hay = line.toLowerCase();
  const needle = term.toLowerCase();
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    // hay, not line: lowercasing can change the length (İ)
    if (!alnum(hay[i - 1]) && !alnum(hay[i + needle.length])) n++;
  }
  return n;
}
const hasTerm = (line: string, term: string) => countTerm(line, term) > 0;

// Terms are written as words; code and names join them in camelCase (zorblaxRate, ZORBLAXBank).
export const splitCamel = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2');
// Multi-word terms are written with one space; text joins words with - _ . / camelCase or several spaces.
export const spaced = (s: string) => splitCamel(s).replace(/[-_./\s]+/g, ' ');
// st: the term spaced the same way, so a term written Zorblax-Bank matches zorblax bank
// sp against the term itself: a one-word term (MossBank) inside glued camelCase (mossbankRate) shows only in the split text
const matches = (text: string, sp: string, term: string, st: string) => hasTerm(text, term) || hasTerm(sp, term) || hasTerm(sp, st);

// UTF-16 text (with its BOM) is decoded; any other file with a NUL byte is binary and gives no text, so only its name is checked.
export function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  return buf.includes(0) ? '' : buf.toString('utf8');
}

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
  const st = terms.map(spaced);
  for (const { path, content } of files) {
    if (path.startsWith('docs/')) out.push({ path, line: 0, kind: 'docs' });
    if (/\.(csv|pdf|age|db|sqlite\w*)$/i.test(path)) out.push({ path, line: 0, kind: 'file' });
    content.split('\n').forEach((text, i) => {
      const line = i + 1;
      const split = spaced(text);
      if (allow.has(`${path}\t${text.replace(/\r$/, '')}`)) return;
      terms.forEach((term, termIndex) => {
        if (term && matches(text, split, term, st[termIndex]!)) out.push({ path, line, kind: 'term', termIndex });
      });
      if (text.includes('@') && (text.match(EMAIL) ?? []).some((m) => !ALLOWED_EMAIL.test(m))) {
        out.push({ path, line, kind: 'email' });
      }
    });
  }
  return out;
}

// A multi-word term can wrap over as many lines as it has words: an occurrence that spans a window of 2..w lines from
// its first line to its last (counted by inclusion-exclusion) is reported at the last line. A window of allowlisted lines is skipped.
export function findMessagePersonalData(message: string, terms: string[], allow: Set<string> = new Set(), path = 'commit message'): Finding[] {
  const out = findPersonalData([{ path, content: message }], terms, allow);
  const lines = message.split('\n');
  terms.forEach((term, termIndex) => {
    const st = spaced(term);
    const n = (a: number, b: number) => countTerm(spaced(lines.slice(a, b).join(' ')), st);
    for (let k = 2; term && k <= st.split(' ').length; k++) {
      for (let i = 0; i + k <= lines.length; i++) {
        if (lines.slice(i, i + k).every((l) => allow.has(`${path}\t${l.replace(/\r$/, '')}`))) continue;
        if (n(i, i + k) - n(i + 1, i + k) - n(i, i + k - 1) + n(i + 1, i + k - 1) > 0) out.push({ path, line: i + k, kind: 'term', termIndex });
      }
    }
  });
  return out;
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
  const names = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const files: { path: string; content: string }[] = [];
  for (const path of names) {
    files.push({ path, content: decodeText(execFileSync('git', ['show', `:${path}`], { maxBuffer: 256 * 1024 * 1024 })) });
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
