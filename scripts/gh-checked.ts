import { readFileSync, writeFileSync } from 'node:fs';
import { findPersonalData, formatFinding, loadLists } from './check-personal-data.ts';

const TEXT_COMMANDS = new Set(['pr create', 'pr edit', 'pr comment', 'pr review', 'issue create', 'issue edit', 'issue comment', 'release create', 'release edit']);
const INLINE = new Set(['--title', '-t', '--body', '-b', '--notes', '-n']);
const FILE = new Set(['--body-file', '--notes-file', '-F']);

// Each hit: the arg index holding the value and the value's offset in that arg ('-Fx', '--body-file=x').
function hits(args: string[]): { flag: string; at: number; from: number }[] {
  if (!TEXT_COMMANDS.has(`${args[0]} ${args[1]}`)) return [];
  const out: { flag: string; at: number; from: number }[] = [];
  for (let i = 2; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    const long = a.match(/^(--[a-z-]+)=/);
    const flag = long ? long[1]! : a.startsWith('--') ? a : a.slice(0, 2);
    if (!INLINE.has(flag) && !FILE.has(flag)) continue;
    if (long) out.push({ flag, at: i, from: flag.length + 1 });
    else if (a === flag) { if (i + 1 < args.length) out.push({ flag, at: ++i, from: 0 }); }
    else if (!a.startsWith('--')) out.push({ flag, at: i, from: a[2] === '=' ? 3 : 2 });
  }
  return out;
}

export function messageArgs(args: string[]): { inline: string[]; files: string[]; stdin: boolean } {
  const r = { inline: [] as string[], files: [] as string[], stdin: false };
  for (const { flag, at, from } of hits(args)) {
    const v = args[at]!.slice(from);
    if (INLINE.has(flag)) r.inline.push(v);
    else if (v === '-') r.stdin = true;
    else r.files.push(v);
  }
  return r;
}

function main(): void {
  const args = process.argv.slice(2);
  const { inline, files, stdin } = messageArgs(args);
  if (inline.length || files.length || stdin) {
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
        for (const { flag, at, from } of hits(args)) if (FILE.has(flag) && args[at]!.slice(from) === '-') args[at] = args[at]!.slice(0, from) + target;
      }
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  }
  process.stdout.write(args.map((a) => `${a}\0`).join(''));
}

if (import.meta.main) main();
