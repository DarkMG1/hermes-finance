import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findMessagePersonalData, formatFinding, loadLists } from './check-personal-data.ts';
import { ghEvidence, runCli, sh } from './pipeline-check.ts';

type Kind = 'inline' | 'file';
// '<long> <short> <kind>' per flag; short letters differ by command (-t is pr merge's subject, -d is repo edit's description).
const spec = (s: string) => new Map(s.split(',').flatMap((f) => {
  const [long, short, kind] = f.trim().split(' ') as [string, string, string];
  const k: Kind = kind === 'f' ? 'file' : 'inline';
  return short === '-' ? [[`--${long}`, k] as const] : [[`--${long}`, k], [`-${short}`, k]] as const;
}));
const TITLED = spec('title t i, body b i, body-file F f');
const BODY = spec('body b i, body-file F f');
const RELEASE = spec('title t i, notes n i, notes-file F f');
const COMMENT = spec('comment c i');
const DESCRIPTION = spec('description d i');
// each command's short flags as 'bools values' (gh 2.105 --help), so a cluster is read like pflag does (-dtT is --draft --title T, -rdevops a reviewer);
// a letter in neither is refused, never guessed (-h is help where no flag takes it)
const SHORT: Record<string, string> = {
  'pr create': 'defw aBbFHlmprTtR', 'pr edit': ' BbFmtR', 'issue create': 'ew abFlmpTtR', 'issue edit': ' bFmtR', 'pr comment': 'ew bFR', 'pr review': 'acr bFR', 'issue comment': 'ew bFR',
  'release create': 'dp nFtR', 'release edit': ' nFtR', 'pr merge': 'dmrs AbFtR', 'pr close': 'd cR', 'pr reopen': ' cR', 'issue close': ' crR', 'issue reopen': ' cR', 'repo edit': ' dh',
  'label create': 'f cdR', 'label edit': ' cdnR',
};
const NAMED = new Set(['label create', 'label edit']);
const LABEL_VALUE = new Set(['--color', '--description', '--name', '--repo']);
const SPECS: Record<string, Map<string, Kind>> = {
  'pr create': TITLED, 'pr edit': TITLED, 'issue create': TITLED, 'issue edit': TITLED,
  'pr comment': BODY, 'pr review': BODY, 'issue comment': BODY,
  'release create': RELEASE, 'release edit': RELEASE,
  'pr merge': spec('subject t i, body b i, body-file F f, author-email A i'),
  'pr close': COMMENT, 'pr reopen': COMMENT, 'issue close': COMMENT, 'issue reopen': COMMENT,
  'repo edit': spec('description d i, homepage h i, add-topic - i'),
  'label create': DESCRIPTION, 'label edit': spec('description d i, name n i'),
};

// flags before the command words that take no value
const BOOL = new Set(['--help', '--paginate', '--include', '--silent', '--slurp', '--verbose', '--draft', '--web', '--fill', '--allow-escape-sequences']);
// Index of a short cluster's first letter not in bools: like pflag, that letter takes the rest of the arg (past one '=') or, with nothing left, the next arg.
const lead = (a: string, bools = '') => { let j = 1; while (bools.includes(a[j] ?? '-')) j++; return j; };
// Indexes of the two command words. Like cobra: a two-letter or --long flag without '=' takes the next arg, unless it is a known bool.
function commandAt(args: string[]): number[] {
  const at: number[] = [];
  for (let i = 0; i < args.length && at.length < 2 && args[i] !== '--'; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) at.push(i);
    else if (/^-[^-]/.test(a) ? lead(a, 'hi') === a.length - 1 : /^--[^=]+$/.test(a) && !BOOL.has(a)) i++;
  }
  return at;
}
// non-text flags whose value can be the next arg, past the command words
const VALUE = new Set(['--repo', '--match-head-commit', '--target', '--discussion-category', '--notes-start-tag']);
// a short cluster whose first non-bool letter is its last and takes a value, so it takes the next arg (-sR o/r, -fc fff)
const takesNext = (a: string, name: string) => {
  const [bools, values] = (SHORT[name] ?? ' ').split(' ') as [string, string];
  const j = lead(a, bools);
  return /^-[^-]/.test(a) && j === a.length - 1 && values.includes(a[j]!);
};
const positionals = (args: string[]) => {
  const at = commandAt(args);
  const values = new Set(hits(args).map((h) => h.at));
  const name = command(args);
  return args.filter((a, i) => i > at[1]! && !a.startsWith('-') && !values.has(i) && !VALUE.has(args[i - 1]!) && !takesNext(args[i - 1]!, name));
};

// gh's built-in aliases
const ALIAS: Record<string, string> = { 'pr new': 'pr create', 'issue new': 'issue create', 'release new': 'release create', 'gist new': 'gist create' };
export const command = (args: string[]) => { const c = commandAt(args).map((i) => args[i]).join(' '); return ALIAS[c] ?? c; };

// Only the commands whose text is checked, and read-only ones, may run.
const GROUPS = 'pr|issue|release|repo|label|run|workflow|gist|cache|ruleset|secret|variable|project|org|extension|ext|alias|ssh-key|gpg-key|codespace';
const READ = new RegExp(`^(api|browse|search|version|help|status)( |$)|^((${GROUPS}) (view|list|ls|status|checks|diff)|auth (status|token)|run watch|pr checkout|repo clone|)$`);
const DENY = 'gh-checked: not allowed in this checkout; the owner runs it with /opt/homebrew/bin/gh';

// gh api's long flags that take a value (gh 2.105 --help); its bools are in BOOL, any other --long is refused
const VALUE_LONG = new Set(['--cache', '--field', '--header', '--hostname', '--input', '--jq', '--method', '--preview', '--raw-field', '--template']);
// Every gh api call that sends fields or a method other than a standalone GET is a write; the one exception is
// api graphql (fields are its query and variables) with no mutation, @file or --input.
function apiWrite(cmd: string, args: string[]): boolean {
  const query = cmd === 'api graphql' && !args.some((a) => /mutation|=@|^--input\b/i.test(a));
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // a short cluster's first letter past -i decides; an X or f inside a value (-HX-GitHub-Api-Version: …, -FmaxX=1) is no flag
    const j = /^-[^-]/.test(a) ? lead(a, 'i') : 0;
    const eq = j ? a[j + 1] === '=' : a.includes('=');
    const flag = j ? `-${a[j] ?? ''}` : a.split('=')[0]!;
    const inline = a.slice(j ? j + (eq ? 2 : 1) : flag.length + 1);
    const value = inline || eq ? inline : args[i + 1] ?? '';
    if (/^(-X|--method)$/.test(flag) && !/^GET$/i.test(value)) return true;
    if (/^(-[fF]|--(raw-)?field|--input)$/.test(flag) && !query) return true;
    if (!eq && /^--./.test(flag) && !BOOL.has(flag) && !VALUE_LONG.has(flag)) throw new Error(`gh-checked: unknown flag ${flag} for gh api; write it as ${flag}=value or check gh-checked`);
    if (!inline && !eq && (/^-[HXqtpfF]$/.test(flag) || VALUE_LONG.has(flag))) i++;
  }
  return false;
}

export function refusal(args: string[]): string | null {
  const cmd = command(args);
  // help only as the last arg after plain words; elsewhere -h can be a value or another flag (repo create -h <homepage>)
  const help = /^(-h|--help)$/.test(args.at(-1) ?? '') && args.slice(0, -1).every((a) => !a.startsWith('-'));
  if (/^gist (create|edit)$/.test(cmd)) return 'personal-data check: gist create/edit is not allowed from a Hermes checkout (gist text is not checked)';
  if (/^(alias (set|import)|(extensions?|ext) install)$/.test(cmd)) return 'gh-checked: gh aliases and extensions run past the text check';
  if (/^api( |$)/.test(cmd) && apiWrite(cmd, args)) return 'gh-checked: gh api writes bypass the text check';
  if (/^release (create|edit)$/.test(cmd) && args.some((a) => a.startsWith('--verify-tag='))) return 'gh-checked: --verify-tag cannot be turned off';
  // after --, gh reads flags as positionals and a value flag before it can take -- as its value; neither is checked
  if (SPECS[cmd] && args.includes('--')) return 'gh-checked: -- is not allowed with checked text';
  if (cmd === 'pr merge' && hits(args).some((h) => h.flag === '--subject' || h.flag === '-t')) return 'gh-checked: merge with gh\'s default subject; deploy and tag find PRs by it';
  // an editor flag, alone or after the command's bool letters; text flag values are skipped
  const editor = cmd === 'pr review' ? /^-[acr]*e/ : /^(pr|issue) (create|edit|comment)$/.test(cmd) ? /^-[dfw]*e/ : null;
  const values = new Set(editor ? hits(args).map((h) => h.at) : []);
  if (editor && args.some((a, i) => !values.has(i) && (/^--(attach|recover|editor)(=|$)/.test(a) || editor.test(a)))) return DENY;
  if (cmd === 'release edit' && args.some((a) => /^--tag(=|$)/.test(a))) return DENY;
  if (cmd === 'release create' && positionals(args).length > 1) return DENY;
  if (!SPECS[cmd] && !READ.test(cmd) && !help) return DENY;
  return null;
}

// gh pr merge <number|url>: exactly one PR named, past flag values
export function mergePr(args: string[]): number | null {
  const pos = positionals(args);
  const m = pos.length === 1 ? pos[0]!.match(/^(\d+)$|^https:\/\/github\.com\/[^/]+\/hermes-finance\/pull\/(\d+)\/?$/i) : null;
  return m ? Number(m[1] ?? m[2]) : null;
}

type Hit = { kind: Kind; at: number; from: number; flag?: string };

// Each hit: the arg index holding the value and the value's offset in that arg ('-dtX', '--body-file=x').
function hits(args: string[]): Hit[] {
  const at = commandAt(args);
  const name = command(args);
  const flags = SPECS[name];
  if (!flags) return [];
  const out: Hit[] = [];
  // a label's name is positional: any non-flag arg past the command words that is not a value flag's value
  if (NAMED.has(name)) args.forEach((a, i) => { if (i > at[1]! && !a.startsWith('-') && !LABEL_VALUE.has(args[i - 1]!) && !takesNext(args[i - 1]!, name)) out.push({ kind: 'inline', at: i, from: 0 }); });
  // eq: a '=' value is the value even when empty ('--body=' does not take the next arg)
  const take = (kind: Kind, i: number, from: number, eq: boolean, flag: string) => {
    if (eq || from < args[i]!.length) out.push({ kind, at: i, from, flag });
    else if (i + 1 < args.length) {
      // gh would read a flag-like next arg as the value, and our parse would shift; '-' (stdin) is fine
      if (/^--?[A-Za-z][\w-]*(=.*)?$/.test(args[i + 1]!)) throw new Error(`gh-checked: write ${args[i]} as ${args[i]}=value when the value starts with -`);
      out.push({ kind, at: i + 1, from: 0, flag });
    }
  };
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    const before = out.length;
    const long = a.match(/^(--[^=]+)(=?)/);
    if (long) {
      const kind = flags.get(long[1]!);
      if (kind) take(kind, i, long[2] ? long[0].length : a.length, !!long[2], long[1]!);
    } else if (/^-[^-]/.test(a)) {
      const [bools, values] = SHORT[name]!.split(' ') as [string, string];
      const j = lead(a, values.includes('h') ? bools : `${bools}h`);
      if (a[j] === '=') continue;
      if (a[j] && !values.includes(a[j])) throw new Error(`gh-checked: unknown short flag -${a[j]} in ${a}; write flags separately`);
      const kind = flags.get(`-${a[j]}`);
      if (kind) take(kind, i, j + (a[j + 1] === '=' ? 2 : 1), a[j + 1] === '=', `-${a[j]}`);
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
    // outside a checkout the checker runs only when the args name Hermes, and then the same rules apply
    const no = refusal(args);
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
      // terms and emails only: docs/ and file-type rules are about commits, not gh text
      const findings = texts.flatMap((t) => findMessagePersonalData(t.content, terms, allow, t.path)).filter((f) => f.kind === 'term' || f.kind === 'email');
      for (const f of findings) console.error(formatFinding(f));
      if (findings.length) process.exit(1);
      files.forEach(({ x, content }, n) => {
        writeFileSync(`${target}.${n}`, content);
        args[x.at] = args[x.at]!.slice(0, x.from) + `${target}.${n}`;
      });
    }
    const help = /^(-h|--help)$/.test(args.at(-1) ?? '');
    if (command(args) === 'pr merge' && !help) {
      const pr = mergePr(args);
      if (pr === null) throw new Error('gh-checked: gh pr merge needs exactly one PR number or hermes-finance PR URL');
      let top = '';
      try { top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* outside a checkout: no ledgers, refused below */ }
      const ev = ghEvidence(sh(process.env['GH_CHECKED_REAL'] || '/opt/homebrew/bin/gh'));
      // the head is read before the gate and pinned on the merge, so a commit pushed in between is not merged
      const head = ev.prHead(pr);
      const given = args.flatMap((a, i) => (a === '--match-head-commit' ? [args[i + 1]] : a.startsWith('--match-head-commit=') ? [a.slice(20)] : []));
      if (given.some((g) => g !== head)) throw new Error('gh-checked: --match-head-commit differs from the PR head');
      const problems = runCli(['merge', String(pr)], { ev, dir: join(top || '/nonexistent', '.superpowers', 'pipeline') });
      if (problems.length) throw new Error(problems.join('\n'));
      args.push('--match-head-commit', head);
    }
    // gh release create makes a missing tag itself, past the pre-push check
    if (command(args) === 'release create') args.splice(commandAt(args)[1]! + 1, 0, '--verify-tag');
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  process.stdout.write(args.map((a) => `${a}\0`).join(''));
}

if (import.meta.main) main();
