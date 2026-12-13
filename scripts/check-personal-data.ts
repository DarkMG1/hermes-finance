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

// UTF-16 text is decoded: by its BOM, or without one when nearly every NUL sits at odd (LE) or even (BE) offsets; any other file
// with a NUL byte is binary and gives no text.
export function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  if (!buf.includes(0)) return buf.toString('utf8');
  let odd = 0, even = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0) { if (i % 2) odd++; else even++; }
  // mostly-ASCII UTF-16: a third of the bytes are NULs, nearly all on one side (U+3000 or an emoji puts a few on the other)
  const utf16 = !(buf.length % 2) && (odd + even) * 3 >= buf.length && (odd > 10 * even || even > 10 * odd);
  return utf16 ? new TextDecoder(odd > even ? 'utf-16le' : 'utf-16be').decode(buf) : '';
}

export type ScanFile = { path: string; content: string; added?: Set<number>; wrap?: boolean };

// A binary file is scanned as its runs of 4 or more printable ASCII characters, one per line and never joined.
export function fileText(buf: Buffer): Omit<ScanFile, 'path'> {
  const content = decodeText(buf);
  if (content || !buf.includes(0)) return { content };
  return { content: (buf.toString('latin1').match(/[\t\x20-\x7e]{4,}/g) ?? []).join('\n'), wrap: false };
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

// A multi-word term can also wrap over as many lines as it has words: an occurrence that spans a window of 2..w lines from
// its first line to its last (counted by inclusion-exclusion, for each way a line can match) is reported at the last line.
// An allowlisted line, or a window of allowlisted lines, is skipped. added: the other lines are unchanged context, reported
// only as part of a window that holds an added line. wrap = false: the lines are separate values (file names).
export function findPersonalData(
  files: ScanFile[],
  terms: string[],
  allow: Set<string> = new Set(),
): Finding[] {
  const out: Finding[] = [];
  const st = terms.map(spaced);
  for (const { path, content, added, wrap = true } of files) {
    if (path.startsWith('docs/')) out.push({ path, line: 0, kind: 'docs' });
    if (/\.(csv|pdf|age|db|sqlite\w*)$/i.test(path)) out.push({ path, line: 0, kind: 'file' });
    const lines = content.split('\n');
    const allowed = lines.map((text) => allow.has(`${path}\t${text.replace(/\r$/, '')}`));
    const sp = lines.map(spaced);
    const low = lines.map((l, i) => `${l} ${sp[i]}`.toLowerCase());
    lines.forEach((text, i) => {
      const line = i + 1;
      if (allowed[i] || added?.has(line) === false) return;
      terms.forEach((term, termIndex) => {
        if (term && matches(text, sp[i]!, term, st[termIndex]!)) out.push({ path, line, kind: 'term', termIndex });
      });
      if (text.includes('@') && (text.match(EMAIL) ?? []).some((m) => !ALLOWED_EMAIL.test(m))) {
        out.push({ path, line, kind: 'email' });
      }
    });
    // a wrapped line's \r, indent and (after the first line) comment or quote marker are not part of the text
    const strip = (l: string, j: number) => (j ? l.replace(/^\s*(?:#+|\*+|>+|\||\/\/+)?\s*/, '') : l).trim();
    terms.forEach((term, termIndex) => {
      const t = st[termIndex]!;
      const words = t.toLowerCase().split(' ').filter(Boolean);
      // joined raw text against the term, and joined split text against the term and its spaced form
      const n = (a: number, b: number) => {
        const raw = lines.slice(a, b).map(strip).join(' ');
        const s = sp.slice(a, b).map(strip).join(' ').replace(/ +/g, ' ');
        return [countTerm(raw, term), countTerm(s, term), countTerm(s, t)];
      };
      for (let k = 2; wrap && term && k <= t.split(' ').length; k++) {
        for (let i = 0; i + k <= lines.length; i++) {
          // a wrap falls between words, so the first line holds the first word and the last line the last (a cheap skip)
          if (!low[i]!.includes(words[0]!) || !low[i + k - 1]!.includes(words.at(-1)!) || allowed.slice(i, i + k).every(Boolean)) continue;
          if (added && !lines.slice(i, i + k).some((_, j) => added.has(i + j + 1))) continue;
          const all = n(i, i + k);
          if (!all.some(Boolean)) continue;
          const [a, b, c] = [n(i + 1, i + k), n(i, i + k - 1), n(i + 1, i + k - 1)];
          if (all.some((x, j) => x - a[j]! - b[j]! + c[j]! > 0)) out.push({ path, line: i + k, kind: 'term', termIndex });
        }
      }
    });
  }
  return out;
}

export const findMessagePersonalData = (message: string, terms: string[], allow: Set<string> = new Set(), path = 'commit message'): Finding[] =>
  findPersonalData([{ path, content: message }], terms, allow);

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

function stagedFiles(): ScanFile[] {
  const names = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const files: ScanFile[] = [];
  for (const path of names) {
    files.push({ path, ...fileText(execFileSync('git', ['show', `:${path}`], { maxBuffer: 256 * 1024 * 1024 })) });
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
