import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Finding = { path: string; line: number; kind: 'term' | 'email' | 'docs' | 'file'; termIndex?: number };

// the last label starts with a letter and has 2+ characters, so node@24.18.0, checkout@v7.0.1 and binary noise like x@Y.h are not addresses
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z][A-Za-z0-9-]+(?![A-Za-z0-9-]|\.[A-Za-z0-9]{2})/g;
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

// UTF-16 text is decoded: by its BOM, or without one when the NULs sit mostly at odd (LE) or even (BE) offsets and the result
// reads as text; any other file with a NUL byte gives no text here.
const CONTROL = '\\x01-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f\\ufffd';
export function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  if (!buf.includes(0)) return buf.toString('utf8');
  let odd = 0, even = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0) { if (i % 2) odd++; else even++; }
  // U+3000 or an emoji puts a few NULs on the other side
  if (buf.length % 2 || (odd <= 3 * even && even <= 3 * odd)) return '';
  // 8-bit text with a few stray NULs is not UTF-16; in mostly-ASCII UTF-16 a third of the bytes or more are NULs
  if ((odd + even) * 3 < buf.length && !new RegExp(`[${CONTROL}]`).test(buf.toString('utf8'))) return '';
  const text = new TextDecoder(odd > even ? 'utf-16le' : 'utf-16be').decode(buf);
  return (text.match(new RegExp(`[\\0${CONTROL}]`, 'g'))?.length ?? 0) * 10 <= text.length ? text : '';
}

export type ScanFile = { path: string; content: string; added?: Set<number>; joins?: Set<number>; wrap?: boolean };

// A file with a NUL byte and no BOM is also scanned as its runs of 4 or more printable ASCII characters (8-bit or UTF-16), one
// per line and never joined. lines: git diffs the file as text (a diff attribute), so NUL-split text that is not UTF-16 is
// scanned as lines, the way pre-push scans its diff.
const RUNS = [/[\t\x20-\x7e]{4,}/g, /(?:[\t\x20-\x7e]\0){4,}/g, /(?:\0[\t\x20-\x7e]){4,}/g];
// NULs dropped and as spaces (NUL-separated fields), so either form keeps its word boundaries
export const nulForms = (content: string) => [content.replace(/\0/g, ''), content.replace(/\0/g, ' ')];
export function fileText(buf: Buffer, lines = false): Omit<ScanFile, 'path'>[] {
  const content = decodeText(buf);
  if (!buf.includes(0) || (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) return [{ content }];
  if (lines && !content) return nulForms(buf.toString('utf8')).map((c) => ({ content: c }));
  const bytes = buf.toString('latin1');
  const runs = RUNS.flatMap((re) => bytes.match(re) ?? []).map((r) => r.replace(/\0/g, ''));
  return [...(content ? [{ content }] : []), { content: [...new Set(runs)].join('\n'), wrap: false }];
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
// only as part of a window that holds an added line, or two lines a deletion brought together (joins: the
// second one). wrap = false: the lines are separate values (identity lines, a binary's runs).
export function findPersonalData(
  files: ScanFile[],
  terms: string[],
  allow: Set<string> = new Set(),
): Finding[] {
  const out: Finding[] = [];
  const st = terms.map(spaced);
  // A run that a text line of the same file already reported, or the allowlist cleared, for the same term is that occurrence
  // again: the line's own ASCII runs, whole or read one byte off (a UTF-16 run then loses a character at one end and takes a
  // byte of the neighbouring character at the other).
  const hit = new Map<string, Set<string>>();
  const again = (key: string, text: string, wrap: boolean) => {
    const runs = hit.get(key) ?? new Set<string>();
    if (!wrap) return [text, text.slice(1), text.slice(0, -1)].some((x) => runs.has(x));
    hit.set(key, runs);
    for (const r of text.match(RUNS[0]!) ?? []) runs.add(r).add(r.slice(1)).add(r.slice(0, -1));
    return false;
  };
  for (const { path, content, added, joins, wrap = true } of files) {
    if (path.startsWith('docs/')) out.push({ path, line: 0, kind: 'docs' });
    if (/\.(csv|pdf|age|db|sqlite\w*)$/i.test(path)) out.push({ path, line: 0, kind: 'file' });
    const lines = content.split('\n');
    const allowed = lines.map((text) => allow.has(`${path}\t${text.replace(/\r$/, '')}`));
    const sp = lines.map(spaced);
    const low = lines.map((l, i) => `${l} ${sp[i]}`.toLowerCase());
    lines.forEach((text, i) => {
      const line = i + 1;
      if (added?.has(line) === false) return;
      terms.forEach((term, termIndex) => {
        if (term && matches(text, sp[i]!, term, st[termIndex]!) && !again(`${path}\t${termIndex}`, text, wrap) && !allowed[i]) out.push({ path, line, kind: 'term', termIndex });
      });
      if (text.includes('@') && (text.match(EMAIL) ?? []).some((m) => !ALLOWED_EMAIL.test(m)) && !again(`${path}\temail`, text, wrap) && !allowed[i]) {
        out.push({ path, line, kind: 'email' });
      }
    });
    // a wrapped line's \r and indent are not part of the text; its comment or quote marker (after the first line) is tried both
    // ways, since a term's own word can start with one (CHECK #1234)
    const strips = [(l: string) => l.trim(), (l: string, j: number) => (j ? l.replace(/^\s*(?:#+|\*+|>+|\||\/\/+)?\s*/, '') : l).trim()];
    terms.forEach((term, termIndex) => {
      const t = st[termIndex]!;
      const words = t.toLowerCase().split(' ').filter(Boolean);
      // joined raw text against the term, and joined split text against the term and its spaced form
      const n = (a: number, b: number) => strips.flatMap((strip) => {
        const raw = lines.slice(a, b).map(strip).join(' ');
        const s = sp.slice(a, b).map(strip).join(' ').replace(/ +/g, ' ');
        return [countTerm(raw, term), countTerm(s, term), countTerm(s, t)];
      });
      for (let k = 2; wrap && term && k <= t.split(' ').length; k++) {
        for (let i = 0; i + k <= lines.length; i++) {
          // a wrap falls between words, so the first line holds the first word and the last line the last (a cheap skip)
          if (!low[i]!.includes(words[0]!) || !low[i + k - 1]!.includes(words.at(-1)!) || allowed.slice(i, i + k).every(Boolean)) continue;
          if (added && !lines.slice(i, i + k).some((_, j) => added.has(i + j + 1) || (j && joins?.has(i + j + 1)))) continue;
          const all = n(i, i + k);
          if (!all.some(Boolean)) continue;
          const [a, b, c] = [n(i + 1, i + k), n(i, i + k - 1), n(i + 1, i + k - 1)];
          if (all.some((x, j) => x - a[j]! - b[j]! + c[j]! > 0)) out.push({ path, line: i + k, kind: 'term', termIndex });
        }
      }
    });
  }
  // a file can come as several entries (NULs dropped and as spaces, text and runs)
  return [...new Map(out.map((f) => [JSON.stringify(f), f])).values()];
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

// git's own verdict, as pre-push reads it from the diff: numstat counts are "-" for a file it diffs as binary
function stagedFiles(): ScanFile[] {
  const stat = execFileSync('git', ['diff', '--cached', '--numstat', '--no-renames', '--no-textconv', '--diff-filter=ACMRT', '-z'], {
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
  const files: ScanFile[] = [];
  for (const entry of stat) {
    const [add, , ...name] = entry.split('\t');
    const path = name.join('\t');
    const buf = execFileSync('git', ['show', `:${path}`], { maxBuffer: 256 * 1024 * 1024 });
    for (const text of fileText(buf, add !== '-')) files.push({ path, ...text });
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
