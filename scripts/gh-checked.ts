import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findPersonalData, formatFinding, loadLists } from './check-personal-data.ts';
import { ghEvidence, runCli, sh } from './pipeline-check.ts';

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

// gh's built-in aliases
const ALIAS: Record<string, string> = { 'pr new': 'pr create', 'issue new': 'issue create', 'release new': 'release create', 'gist new': 'gist create' };
export const command = (args: string[]) => { const c = commandAt(args).map((i) => args[i]).join(' '); return ALIAS[c] ?? c; };

// In a Hermes checkout only the commands whose text is checked, and read-only ones, may run.
const READ = /^(api|browse|search|version|help)( |$)|^(\S+ (view|list|ls|status|checks|diff)|auth status|run watch|pr checkout|repo clone|)$/;
const METHOD = /^(POST|PATCH|PUT|DELETE)$/i;

export function refusal(args: string[], inside: boolean): string | null {
  const cmd = command(args);
  if (inside && /^gist (create|edit)$/.test(cmd)) return 'personal-data check: gist create/edit is not allowed from a Hermes checkout (gist text is not checked)';
  if (/^(alias (set|import)|(extensions?|ext) install)$/.test(cmd)) return 'gh-checked: gh aliases and extensions run past the text check';
  if (/^api( |$)/.test(cmd)) {
    const write = args.some((a, i) => /^-[A-Za-z]*[fF]|^--(raw-)?field\b|^--input\b/.test(a) ||
      METHOD.test(a.match(/^(?:-[A-Za-z]*X|--method=)(.+)$/)?.[1] ?? '') || (/^(-[A-Za-z]*X|--method)$/.test(a) && METHOD.test(args[i + 1] ?? '')));
    const query = cmd === 'api graphql' && !args.some((a) => /mutation|=@|^--input/i.test(a));
    if (write && !query) return 'gh-checked: gh api writes bypass the text check';
  }
  if (inside && !SPECS[cmd] && !READ.test(cmd) && !args.includes('--help') && !args.includes('-h')) return 'gh-checked: not allowed in this checkout; the owner runs it with /opt/homebrew/bin/gh';
  return null;
}

// gh pr merge <number|url>: exactly one PR named, past the text flags' values
export function mergePr(args: string[]): number | null {
  const at = commandAt(args);
  const values = new Set(hits(args).map((h) => h.at));
  const pos = args.filter((a, i) => i > at[1]! && !a.startsWith('-') && !values.has(i));
  const m = pos.length === 1 ? pos[0]!.match(/^(\d+)$|\/pull\/(\d+)(?:[/?#]|$)/) : null;
  return m ? Number(m[1] ?? m[2]) : null;
}

type Hit = { kind: Kind; at: number; from: number };

// Each hit: the arg index holding the value and the value's offset in that arg ('-dtX', '--body-file=x').
function hits(args: string[]): Hit[] {
  const at = commandAt(args);
  const name = command(args);
  const flags = SPECS[name];
  if (!flags) return [];
  const out: Hit[] = [];
  // a label's name is positional: any non-flag arg past the command words that is not a value flag's value
  if (NAMED.has(name)) args.forEach((a, i) => { if (i > at[1]! && !a.startsWith('-') && !LABEL_VALUE.has(args[i - 1]!)) out.push({ kind: 'inline', at: i, from: 0 }); });
  // eq: a '=' value is the value even when empty ('--body=' does not take the next arg)
  const take = (kind: Kind, i: number, from: number, eq: boolean) => {
    if (eq || from < args[i]!.length) out.push({ kind, at: i, from });
    else if (i + 1 < args.length) out.push({ kind, at: i + 1, from: 0 });
  };
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    const before = out.length;
    const long = a.match(/^(--[^=]+)(=?)/);
    if (long) {
      const kind = flags.get(long[1]!);
      if (kind) take(kind, i, long[2] ? long[0].length : a.length, !!long[2]);
    } else if (/^-[^-]/.test(a)) {
      // a short text flag must lead its arg: past the first letter we cannot tell flags from another flag's value (-Bweb, -Rfoo/Finance)
      const kind = flags.get(`-${a[1]}`);
      if (kind) take(kind, i, a[2] === '=' ? 3 : 2, a[2] === '=');
      else if ([...a.slice(2)].some((c) => flags.has(`-${c}`))) throw new Error(`gh-checked: write short text flags separately (${a})`);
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
  try {
    const no = refusal(args, !outside);
    if (no) throw new Error(no);
    const h = hits(args);
    const target = process.env['GH_CHECKED_STDIN'];
    if (h.length) {
      const { terms, allow } = loadLists();
      // body files are scanned under their own path and sent as a copy, so the file gh reads is the file that was checked
      const files = h.filter((x) => x.kind === 'file').map((x) => {
        const v = args[x.at]!.slice(x.from);
        return { x, path: v === '-' ? 'gh stdin' : v, content: readFileSync(v === '-' ? 0 : v, 'utf8') };
      });
      if (files.length && !target) throw new Error('gh-checked: GH_CHECKED_STDIN is not set');
      const texts = [...h.filter((x) => x.kind === 'inline').map((x) => ({ path: 'gh text', content: args[x.at]!.slice(x.from) })), ...files];
      const findings = findPersonalData(texts, terms, allow);
      for (const f of findings) console.error(formatFinding(f));
      if (findings.length) process.exit(1);
      files.forEach(({ x, content }, n) => {
        writeFileSync(`${target}.${n}`, content);
        args[x.at] = args[x.at]!.slice(0, x.from) + `${target}.${n}`;
      });
    }
    if (command(args) === 'pr merge') {
      const pr = mergePr(args);
      if (pr === null) throw new Error('gh-checked: gh pr merge needs exactly one PR number or URL');
      let top = '';
      try { top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* outside a checkout: no ledgers, refused below */ }
      const problems = runCli(['merge', String(pr)], { ev: ghEvidence(sh(process.env['GH_CHECKED_REAL'] || '/opt/homebrew/bin/gh')), dir: join(top || '/nonexistent', '.superpowers', 'pipeline') });
      if (problems.length) throw new Error(problems.join('\n'));
    }
    // gh release create makes a missing tag itself, past the pre-push check
    if (command(args) === 'release create' && !args.includes('--verify-tag')) args.splice(commandAt(args)[1]! + 1, 0, '--verify-tag');
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  process.stdout.write(args.map((a) => `${a}\0`).join(''));
}

if (import.meta.main) main();
