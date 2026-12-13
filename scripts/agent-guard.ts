import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, normalize } from 'node:path';

// shortcut: exact-token rules that catch common slips, not deliberate evasion; the pre-push scan, gh wrapper, merge gate and CI enforce.
const LISTS = /personal-(deny|allow)list\.txt|HERMES_(DENY|ALLOW)LIST=|\.config\/+hermes(?:\/*(?=$|[\s'";&|)`])|\/+personal-|\/[^\s'";&|)`]*[*?[{])/i;
// a command word: line start or after ; & | (, past shell keywords, env-style prefixes and VAR=value assignments
const CMD = String.raw`(?:^|[;&|(])\s*(?:(?:if|then|do|else|elif|while|until|\{|!)\s+|(?:env|exec|command|nohup|time|sudo|xargs|timeout|nice)\s+(?:-\S+\s+)*(?:\d+\s+)?|\w+=\S*\s+)*`;
const GIT = String.raw`(?:\S*\/)?git\b[^;&|\n]*`;
// owner-ok.ts run directly, or as the script of a runtime, also inside bash -c "…"
const OWNER_OK = new RegExp(String.raw`(?:^|[;&|('"])\s*(?:\w+=\S*\s+)*(?:(?:\S*\/)?(?:env|exec|nohup|sudo|timeout|xargs|node|tsx|bun|deno|npx\s+tsx)\b[^;&|\n'"]*?\s)?\S*owner-ok\.ts\b`, 'm');

export function guard(raw: string, ghPath: () => string | null, wrapper: string): string | null {
  const text = raw.replace(/\\\r?\n/g, ' ');
  // quoted text with spaces ('fix -n case') and # comments are not flags; a quoted word is unwrapped, as the shell does ("--no-verify")
  const bare = text.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|(^|\s)#[^\n]*/g, (_, a, b, c) => (c !== undefined ? c : /\s/.test(a ?? b) ? "''" : (a ?? b)));
  const run = (re: string, flags = 'm') => new RegExp(CMD + re, flags).test(bare);
  // (1) --no-verify (any abbreviation) or a commit -n cluster (-m"x", -uno, -Fn are not -n), on a git command
  if (run(`${GIT}\\s--no-veri`) || run(String.raw`(?:\S*\/)?git\b(?:\s+(?:-C\s+\S+|-c\s*\S+|--?\w[\w-]*(?:=\S*)?))*\s+commit\b[^;&|\n]*\s-[^\s=FCSmctu-]*n`)) return 'agent-guard: --no-verify and git commit -n skip the personal-data hooks';
  // (2) hooksPath anywhere on a git command, unless it is a plain read; any GIT_CONFIG_* assignment
  const hooks = (s: string) => /core\.hookspath/i.test(s) && !/\bconfig(?:\s+--?[\w-]+)*\s+(?:--get(?:-all|-regexp)?|get)(?:\s+--?[\w-]+)*\s+core\.hookspath\s*$/i.test(s);
  if (bare.split(/[;&|\n]+/).some((s) => new RegExp(CMD + GIT, 'i').test(s) && hooks(s)) || run(String.raw`(?:export\s+)?GIT_CONFIG_\w*=`)) return 'agent-guard: changing git hook settings is not allowed';
  // (3)
  if (OWNER_OK.test(text)) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  // (4)
  if (LISTS.test(text)) return 'agent-guard: the personal-data lists are the owner\'s alone';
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
  if ([i.file_path, i.path, i.glob, toolName === 'Grep' ? '' : i.pattern].some((v) => LISTS.test(String(v ?? '')))) return 'agent-guard: the personal-data lists are the owner\'s alone';
  if (!['Edit', 'Write', 'MultiEdit'].includes(toolName)) return null;
  const path = normalize(String(i.file_path ?? ''));
  if (/(^|\/)\.git\/config$/i.test(path)) return 'agent-guard: editing .git/config can turn off the hooks';
  const texts = toolName === 'MultiEdit' ? (i.edits ?? []).map((e) => e?.new_string) : [toolName === 'Write' ? i.content : i.new_string];
  if (/(^|\/)\.superpowers\/pipeline\//i.test(path) && texts.some((t) => /^\s*owner-ok\s/m.test(String(t ?? '')))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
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
