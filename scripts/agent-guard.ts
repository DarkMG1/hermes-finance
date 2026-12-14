import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, normalize } from 'node:path';

// shortcut: exact-token rules that catch common slips, not deliberate evasion; the pre-push scan, gh wrapper, merge gate and CI enforce.
const NAMES = /personal-(deny|allow)list\.txt/i;
// the lists' folder by a home-anchored or absolute path: itself, a glob there or a personal-* file in it (hermes.env is fine)
const FOLDER = /(?:~|\$\{?HOME\}?|(?:^|[\s=:(])\/[^\s'";&|)]*?)\/\.config\/+hermes(?:\/*(?=$|[\s'";&|)`])|\/+personal-|\/[^\s'";&|)`]*[*?[{])/im;
// a command word: line start or after ; & | (, past shell keywords, env-style prefixes and VAR=value assignments
const CMD = String.raw`(?:^|[;&|(])\s*(?:(?:if|then|do|else|elif|while|until|\{|!)\s+|(?:env|exec|command|nohup|time|sudo|xargs|timeout|nice)\s+(?:-u\s+\S+\s+|-\S+\s+)*(?:\d+\s+)?|\w+=\S*\s+)*`;
// git and its own options before the subcommand
const GIT = String.raw`(?:\S*\/)?git(?:\s+(?:-C\s+\S+|-c\s*\S+|--config-env[=\s]+\S+|--[\w-]+(?:=\S*)?))*?`;
// git config [scope/display/file flags] [--get|get] core.hooksPath (or a --get-regexp pattern for it), with nothing after but a redirect or the end of a $(…)
const OPT = String.raw`(?:(?:-f|--file|--blob|--type|--default|--url|--value)\s+\S+|--?[\w-]+(?:=\S+)?)`;
const HOOKS_READ = new RegExp(String.raw`^(?:\s+(?!--(?:unset|replace|add|remove|rename|edit))${OPT})*\s+(?:--get-regexp(?:\s+${OPT})*\s+\S*core\.?hookspath\S*|(?:(?:--get(?:-all|-regexp)?|get)(?:\s+${OPT})*\s+)?core\.hookspath)(?=\s*(?:$|\)|\d?>))`, 'i');

export function guard(raw: string, ghPath: () => string | null, wrapper: string): string | null {
  const text = raw.replace(/\\\r?\n/g, ' ');
  // quoted text with spaces ('fix -n case') and # comments are not flags; a quoted word is unwrapped, as the shell does ("--no-verify")
  const bare = text.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|(^|\s)#[^\n]*/g, (_, a, b, c) => (c !== undefined ? c : /\s/.test(a ?? b) ? "''" : (a ?? b)));
  const run = (re: string, flags = 'm') => new RegExp(CMD + re, flags).test(bare);
  // (1) --no-verify (any abbreviation) on a git command other than grep/log, or a commit -n cluster (-m"x", -uno, -Fn are not -n)
  if (run(String.raw`${GIT}\s+(?!grep\b|log\b)\w[\w-]*[^;&|\n]*\s--no-veri`) || run(String.raw`${GIT}\s+commit\b[^;&|\n]*\s-[^\s=FCSmctu-]*n`)) return 'agent-guard: --no-verify and git commit -n skip the personal-data hooks';
  // (2) hooksPath set through git -c or git config (a plain read is fine); any GIT_CONFIG_* assignment
  const hooks = bare.split(/[;&|\n]+/).some((s) => {
    if (new RegExp(String.raw`${CMD}${GIT}\s+(?:-c\s*|--config-env[=\s]+)core\.hookspath`, 'i').test(s)) return true;
    const c = new RegExp(String.raw`${CMD}${GIT}\s+config\b(.*)`, 'i').exec(s);
    return !!c && /core\.hookspath/i.test(c[1]!) && !HOOKS_READ.test(c[1]!);
  });
  if (hooks || run(String.raw`(?:export\s+)?GIT_CONFIG_\w*=`)) return 'agent-guard: changing git hook settings is not allowed';
  // (3) owner-ok.ts as a command word or a runtime's script; at the start of sh -c '…' or after ; & | in it too (a quoted -m/--message without $ or ` is blanked first)
  if (run(String.raw`(?:(?:\S*\/)?(?:node|tsx|bun|deno|npx\s+tsx)\b[^;&|\n]*?\s)?\S*owner-ok\.ts\b`) || /\b(?:ba|z|da)?sh\s+-c\s+['"]\s*(?:[^'"]*?[;&|]\s*)?(?:(?:\S*\/)?(?:node|tsx|bun|deno|npx\s+tsx)\s+(?:[^'";&|]|[<>]&)*?)?\S*owner-ok\.ts/.test(text.replace(/(\s-[A-Za-z]*m\s*|--message[=\s]+)('[^']*'|"(?:[^"\\$`]|\\.)*")/g, "$1''"))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  // (4) the list names anywhere; their folder by path; a list override at a command word
  if (NAMES.test(text) || FOLDER.test(bare) || run(String.raw`(?:export\s+)?HERMES_(?:DENY|ALLOW)LIST=`)) return 'agent-guard: the personal-data lists are the owner\'s alone';
  // (5) gh by path, or a gh run that does not resolve to the wrapper, or with PATH changed
  if (run(String.raw`\S*\/gh(?=$|[\s;&|)])`)) return 'agent-guard: run gh by name, not by path, so the checked wrapper runs';
  if (!run('gh(?=$|[\\s;&|)])')) return null;
  const gh = ghPath();
  if (gh !== wrapper) return `agent-guard: gh resolves to ${gh ?? 'nothing'}, not the checked wrapper ${wrapper}`;
  if (run(String.raw`(?:export\s+)?PATH=`)) return 'agent-guard: changing PATH while running gh can skip the checked wrapper';
  return null;
}

// File tools: never touch the lists; Edit/Write/MultiEdit: no .git/config, no owner stamps in pipeline ledgers.
export function guardEdit(toolName: string, input: unknown): string | null {
  const i = (input ?? {}) as { file_path?: unknown; path?: unknown; pattern?: unknown; glob?: unknown; new_string?: unknown; content?: unknown; edits?: { new_string?: unknown }[] };
  // Grep's pattern is content, not a path
  if ([i.file_path, i.path, i.glob, toolName === 'Grep' ? '' : i.pattern].some((v) => NAMES.test(String(v ?? '')) || FOLDER.test(String(v ?? '')))) return 'agent-guard: the personal-data lists are the owner\'s alone';
  if (!['Edit', 'Write', 'MultiEdit'].includes(toolName)) return null;
  const path = normalize(String(i.file_path ?? ''));
  if (/(^|\/)\.git\/config$/i.test(path)) return 'agent-guard: editing .git/config can turn off the hooks';
  const texts = toolName === 'MultiEdit' ? (i.edits ?? []).map((e) => e?.new_string) : [toolName === 'Write' ? i.content : i.new_string];
  // ledgers are the top-level .md files there (loadLedgers); a seat's report may quote a stamp
  if (/(^|\/)\.superpowers\/pipeline\/[^/]+\.md$/i.test(path) && texts.some((t) => /^\s*owner-ok\s/m.test(String(t ?? '')))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  return null;
}

// gh's real path as the Bash tool's shell and as /bin/sh find it; both must be the wrapper (a swapped symlink resolves elsewhere)
function ghPaths(): string | null {
  const which = (sh: string) => { try { return realpathSync(execFileSync(sh, ['-c', 'command -v gh'], { encoding: 'utf8' }).trim()); } catch { return null; } };
  const found = [...new Set(['/bin/sh', process.env['SHELL'] || '/bin/sh'].map(which))];
  return found.length === 1 ? found[0]! : found.map((p) => p ?? 'nothing').join(' and ');
}

// Any crash exits 2 (block): a guard that fails must not let the tool call through.
function main(): void {
  try {
    const hook = JSON.parse(readFileSync(0, 'utf8')) as { tool_name?: unknown; tool_input?: { command?: unknown } };
    let reason: string | null = null;
    if (hook.tool_name === 'Bash') reason = guard(String(hook.tool_input?.command ?? ''), ghPaths, realpathSync(join(import.meta.dirname, 'gh-checked.sh')));
    else if (['Edit', 'Write', 'MultiEdit', 'Read', 'Grep', 'Glob'].includes(String(hook.tool_name))) reason = guardEdit(String(hook.tool_name), hook.tool_input);
    if (reason) {
      console.error(reason);
      process.exit(2);
    }
  } catch (e) {
    console.error(e instanceof SyntaxError ? 'agent-guard: unreadable hook input' : `agent-guard: failed: ${(e as Error).message}`);
    process.exit(2);
  }
}

if (import.meta.main) main();
