import { readFileSync, writeFileSync } from 'node:fs';
import { findPersonalData, formatFinding, loadLists } from './check-personal-data.ts';

type Kind = 'inline' | 'file';
// '<long> <short> <kind>' per flag; short letters differ by command (-t is pr merge's subject, -d is repo edit's description).
const spec = (s: string) => new Map(s.split(',').flatMap((f) => {
  const [long, short, kind] = f.trim().split(' ') as [string, string, string];
  const k: Kind = kind === 'f' ? 'file' : 'inline';
  return [[`--${long}`, k], [`-${short}`, k]] as const;
}));
const TITLED = spec('title t i, body b i, body-file F f');
const BODY = spec('body b i, body-file F f');
const RELEASE = spec('title t i, notes n i, notes-file F f');
const COMMENT = spec('comment c i');
const DESCRIPTION = spec('description d i');
const NAMED = new Set(['label create', 'label edit']);
const LABEL_VALUE = new Set(['-c', '--color', '-d', '--description', '-n', '--name', '-R', '--repo']);
const SPECS: Record<string, Map<string, Kind>> = {
  'pr create': TITLED, 'pr edit': TITLED, 'issue create': TITLED, 'issue edit': TITLED,
  'pr comment': BODY, 'pr review': BODY, 'issue comment': BODY,
  'release create': RELEASE, 'release edit': RELEASE,
  'pr merge': spec('subject t i, body b i, body-file F f'),
  'pr close': COMMENT, 'pr reopen': COMMENT, 'issue close': COMMENT, 'issue reopen': COMMENT,
  'repo edit': spec('description d i, homepage h i'),
  'label create': DESCRIPTION, 'label edit': spec('description d i, name n i'),
};

// Indexes of the two command words. Like cobra: a two-letter or --long flag without '=' takes the next arg, unless it is --help.
function commandAt(args: string[]): number[] {
  const at: number[] = [];
  for (let i = 0; i < args.length && at.length < 2 && args[i] !== '--'; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) at.push(i);
    else if ((/^-[^-]$/.test(a) || /^--[^=]+$/.test(a)) && a !== '-h' && a !== '--help') i++;
  }
  return at;
}

export const command = (args: string[]) => commandAt(args).map((i) => args[i]).join(' ');

type Hit = { kind: Kind; at: number; from: number };

// Each hit: the arg index holding the value and the value's offset in that arg ('-dtX', '--body-file=x').
function hits(args: string[]): Hit[] {
  const at = commandAt(args);
  const name = at.map((i) => args[i]).join(' ');
  const flags = SPECS[name];
  if (!flags) return [];
  const out: Hit[] = [];
  // a label's name is positional: any non-flag arg past the command words that is not a value flag's value
  if (NAMED.has(name)) args.forEach((a, i) => { if (i > at[1]! && !a.startsWith('-') && !LABEL_VALUE.has(args[i - 1]!)) out.push({ kind: 'inline', at: i, from: 0 }); });
  const take = (kind: Kind, i: number, from: number) => {
    if (from < args[i]!.length) out.push({ kind, at: i, from });
    else if (i + 1 < args.length) out.push({ kind, at: i + 1, from: 0 });
  };
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    const before = out.length;
    const long = a.match(/^(--[^=]+)(=?)/);
    if (long) {
      const kind = flags.get(long[1]!);
      if (kind) take(kind, i, long[2] ? long[0].length : a.length);
    } else if (/^-[^-]/.test(a)) {
      // a short cluster: the first text letter takes the rest of the arg ('=' dropped), or the next arg
      for (let k = 1; k < a.length; k++) {
        const kind = flags.get(`-${a[k]}`);
        if (kind) { take(kind, i, a[k + 1] === '=' ? k + 2 : k + 1); break; }
      }
    } else continue;
    if (out.length > before && out.at(-1)!.at === i + 1) i++;
  }
  return out;
}

function collect(args: string[], h: Hit[]): { inline: string[]; files: string[]; stdin: boolean } {
  const r = { inline: [] as string[], files: [] as string[], stdin: false };
  for (const { kind, at, from } of h) {
    const v = args[at]!.slice(from);
    if (kind === 'inline') r.inline.push(v);
    else if (v === '-') r.stdin = true;
    else r.files.push(v);
  }
  return r;
}

export const messageArgs = (args: string[]) => collect(args, hits(args));

// an owner/hermes-finance repo or URL anywhere in the args (-R value, positional URL or repo) or in GH_REPO
const HERMES = /\/hermes-finance(\.git)?(?=[/#?]|$)/i;

export const namesHermes = (args: string[], envRepo = '') => [envRepo, ...args].some((a) => HERMES.test(a));

function main(): void {
  const args = process.argv.slice(2);
  const outside = !!process.env['GH_CHECKED_OUTSIDE'];
  if (outside && !namesHermes(args, process.env['GH_REPO'])) {
    process.stdout.write(args.map((a) => `${a}\0`).join(''));
    return;
  }
  if (!outside && /^gist (create|edit)$/.test(command(args))) {
    console.error('personal-data check: gist create/edit is not allowed from a Hermes checkout (gist text is not checked)');
    process.exit(1);
  }
  const h = hits(args);
  const { inline, files, stdin } = collect(args, h);
  if (h.length) {
    try {
      const { terms, allow } = loadLists();
      const texts = [...inline.map((t) => ({ path: 'gh text', content: t })), ...files.map((f) => ({ path: 'gh body file', content: readFileSync(f, 'utf8') }))];
      const target = process.env['GH_CHECKED_STDIN'];
      if (stdin && !target) throw new Error('gh-checked: GH_CHECKED_STDIN is not set');
      const body = stdin ? readFileSync(0, 'utf8') : '';
      if (stdin) texts.push({ path: 'gh stdin', content: body });
      const findings = findPersonalData(texts, terms, allow);
      for (const f of findings) console.error(formatFinding(f));
      if (findings.length) process.exit(1);
      if (stdin) {
        writeFileSync(target!, body);
        for (const { kind, at, from } of h) if (kind === 'file' && args[at]!.slice(from) === '-') args[at] = args[at]!.slice(0, from) + target;
      }
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  }
  process.stdout.write(args.map((a) => `${a}\0`).join(''));
}

if (import.meta.main) main();
