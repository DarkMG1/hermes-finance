import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize, resolve } from 'node:path';

const LIST_FILE = /personal-(deny|allow)list\.txt/i;
const PIPELINE = /(^|\/)\.superpowers\/pipeline\//i;
const STAMP = /^\s*owner-ok\s/m;
// the lists' directory itself, a glob there, or any personal-* file in it; another named file (hermes.env) is fine
const DIR = String.raw`\.config\/+hermes(?:\/*(?=$|[\s'";&|)\x60])|\/[^\s'";&|)\x60]*[*?[{]|\/+personal-)`;
const HERMES_DIR = new RegExp(DIR, 'i');
// in a command only a home-anchored or absolute path counts, so a grep pattern '.config/hermes' does not
const HERMES_DIR_CMD = new RegExp(String.raw`(?:~|\$\{?HOME\}?|/[^\s'";&|)\x60]*)/` + DIR, 'i');
// drop /./ and /x/../ so ~/.config/hermes/. and ~/.config/x/../hermes read as the directory
const dots = (s: string) => {
  for (let prev = ''; prev !== s;) { prev = s; s = s.replace(/\/\.(?=\/|$|[\s'";&|)\x60])/g, '').replace(/\/(?!\.\.(?:\/|$))[^/\s'";&|)\x60]+\/\.\.(?=\/|$|[\s'";&|)\x60])/g, ''); }
  return s;
};
const home = () => homedir().toLowerCase();
const expand = (p: string) => p.replace(/^(~|\$\{?HOME\}?)(?=\/|$)/, homedir());
// Grep/Glob from ~, ~/.config, / ... would search into the lists' directory
const aboveLists = (p: string) => {
  const r = resolve(expand(p)).toLowerCase();
  const lists = join(home(), '.config', 'hermes');
  return lists === r || lists.startsWith(r.endsWith('/') ? r : `${r}/`);
};

// A command word: line start or after ; & | ( ` , past shell keywords, env/exec-style prefixes and VAR=value assignments.
const CMD = String.raw`(?:^|[;&|(\x60])\s*(?:(?:if|then|do|else|elif|while|until|\{|!)\s+|(?:env|exec|command|builtin|nohup|time|sudo|xargs)\s+(?:-\S+\s+)*|\w+=\S*\s+)*`;
// any word ending in /gh, wherever it stands (timeout 30 /x/gh, env -u X /x/gh); a gh directory ends in /gh/ or goes on
const GH_BY_PATH = /(?:^|[\s;&|(\x60])\S*\/gh(?=$|[\s;&|)\x60])/m;
const OWNER_OK_RUN = new RegExp(`${CMD}(?:node\\s+(?:-\\S+\\s+)*)?\\S*owner-ok\\.ts`, 'm');
const GH = new RegExp(`${CMD}gh(?=$|[\\s;&|)])`, 'm');

const API_WRITE = /\bgh\s+api\b.*(\s-[A-Za-z]*X\s*(POST|PATCH|PUT|DELETE)\b|\s--method[=\s]+(POST|PATCH|PUT|DELETE)\b|\s-[A-Za-z]*[fF]|\s--(raw-)?field\b|\s--input\b)/i;

// shortcut: regexes over the raw command, so quoting or variable tricks can slip past; the git hooks remain the real gate.
export function guard(raw: string, ghPath: string | null, wrapperPath: string): string | null {
  // a heredoc body is checked as its own command, so its quotes and # cannot pair with the command's
  const bodies: string[] = [];
  const command = raw.replace(/\\\r?\n/g, ' ').replace(/<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g, (_, _q, _t, rest: string, body: string) => {
    bodies.push(body);
    return rest;
  });
  for (const b of bodies) {
    const r = guard(b, ghPath, wrapperPath);
    if (r) return r;
  }
  // flag patterns ignore quoted text with spaces ('fix -n case') and # comments; a quoted word is unwrapped, as the shell does ("--no-verify", -'n')
  const bare = command.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|(^|\s)#[^\n]*/g, (_, a, b, c) => (c !== undefined ? c : /\s/.test(a ?? b) ? "''" : (a ?? b)));
  const segs = bare.split(/[;&|\n]+/);
  const any = (re: RegExp) => segs.some((s) => re.test(s));
  // git's own options before the subcommand: -C dir, -c name=value, --flag[=v]
  const pre = String.raw`\bgit(?:\s+(?:-C\s+\S+|-c\s*\S+|--?\w[\w-]*(?:=\S*)?))*?`;
  if (/--no-veri/.test(bare)) return 'agent-guard: --no-verify skips the personal-data hooks';
  // a cluster ending in n, past letters that take a value (-m"x", -uno, -Fn are not -n)
  if (any(new RegExp(`${pre}\\s+commit\\b.*\\s-[^\\s=FCSmctu-]*n`))) return 'agent-guard: git commit -n skips the personal-data hooks';
  if (/core\.hookspath['"]?\s*=/i.test(command) || any(new RegExp(`${pre}\\s+(config(?!\\s+(?:--get\\S*|--list|-l|get|list)(?=\\s|$))(?=\\s|$).*hook|(-c\\s*|--config-env[=\\s]+)\\S*hook)`, 'i'))) return 'agent-guard: changing git hook settings is not allowed';
  if (OWNER_OK_RUN.test(bare) || (/\.superpowers\/+pipeline/i.test(command) && /owner-ok\s/.test(command))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  if (LIST_FILE.test(command) || HERMES_DIR_CMD.test(dots(bare))) return 'agent-guard: the personal-data lists are the owner\'s alone';
  // a recursive search from ~, ~/.config or / reads the lists
  if (segs.some((s) => /(^|[\s(\x60])(e?grep|rg|find|fd|ag|tree|ls\s.*-\w*R)(\s|$)/.test(s) && s.split(/\s+/).some((t) => /^(~|\$\{?HOME\}?|\/)/.test(t) && aboveLists(dots(t))))) return 'agent-guard: searching from here reaches the personal-data lists';
  if (/\b(HERMES_(DENY|ALLOW)LIST|GH_CHECKED_\w+)=/.test(command)) return 'agent-guard: overriding the personal-data lists or the gh wrapper is not allowed';
  // bare catches quoted paths ("/x/gh"); the full text only for a command substitution inside quotes ("$(/x/gh ...)")
  if (GH_BY_PATH.test(bare) || /(\$\(|`)\s*[^\s;&|)`]*\/gh(?=$|[\s;&|)`])/.test(command)) return 'agent-guard: run gh by name, not by path, so the checked wrapper runs';
  if (!GH.test(bare) && !/(\$\(|`)\s*gh(?=$|[\s;&|)])/.test(command)) return null;
  if (ghPath !== wrapperPath) return `agent-guard: gh resolves to ${ghPath ?? 'nothing'}, not the checked wrapper ${wrapperPath}`;
  if (/\bPATH=/.test(bare)) return 'agent-guard: changing PATH while running gh can skip the checked wrapper';
  if (any(/(^|[\s(`$])gh\s+alias\s+(set|import)\b/)) return 'agent-guard: gh aliases can run commands past the text check';
  if (any(/(^|[\s(`$])gh\s+(extensions?|ext)\s+install\b/)) return 'agent-guard: gh extensions run past the text check';
  // a graphql query (no mutation, no @file or --input that could hold one) only reads
  const query = (s: string) => /\sgraphql(\s|$)/.test(s) && !/mutation|=@|--input/i.test(command);
  if (segs.some((s) => API_WRITE.test(s) && !query(s))) return 'agent-guard: gh api writes bypass the text check';
  return null;
}

// Edit/Write/MultiEdit: no owner stamps in pipeline ledgers. All file tools: never touch the personal-data lists.
export function guardEdit(toolName: string, input: unknown): string | null {
  const i = (input ?? {}) as { file_path?: unknown; path?: unknown; pattern?: unknown; glob?: unknown; new_string?: unknown; content?: unknown; edits?: { new_string?: unknown }[] };
  // Grep's pattern is content, not a path
  const paths = [i.file_path, i.path, i.glob, toolName === 'Grep' ? '' : i.pattern].map((v) => String(v ?? ''));
  if (paths.some((v) => LIST_FILE.test(v) || HERMES_DIR.test(dots(v)))) return 'agent-guard: the personal-data lists are the owner\'s alone';
  if (toolName === 'Grep' || toolName === 'Glob') {
    // a Glob pattern's fixed part before the first wildcard is where it starts searching
    const glob = toolName === 'Glob' && /[*?[{]/.test(String(i.pattern ?? '')) ? String(i.pattern).split(/[*?[{]/)[0]! : '';
    if ([String(i.path ?? ''), /^[~/$]/.test(glob) ? glob : ''].some((p) => p && aboveLists(p))) return 'agent-guard: searching from here reaches the personal-data lists';
  }
  const path = normalize(String(i.file_path ?? ''));
  const texts = toolName === 'MultiEdit' ? (i.edits ?? []).map((e) => e?.new_string) : [toolName === 'Write' ? i.content : i.new_string];
  if (['Edit', 'Write', 'MultiEdit'].includes(toolName) && PIPELINE.test(path) && texts.some((t) => STAMP.test(String(t ?? '')))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  return null;
}

// gh as the Bash tool's shell and as /bin/sh find it; both must be the wrapper
function ghPaths(): string | null {
  const which = (sh: string) => { try { return execFileSync(sh, ['-c', 'command -v gh'], { encoding: 'utf8' }).trim() || null; } catch { return null; } };
  const found = [...new Set(['/bin/sh', process.env['SHELL'] || '/bin/sh'].map(which))];
  return found.length === 1 ? found[0]! : found.map((p) => p ?? 'nothing').join(' and ');
}

// Any crash exits 2 (block): a guard that fails must not let the tool call through.
function main(): void {
  try {
    const hook = JSON.parse(readFileSync(0, 'utf8')) as { tool_name?: unknown; tool_input?: { command?: unknown } };
    let reason: string | null = null;
    if (hook.tool_name === 'Bash') reason = guard(String(hook.tool_input?.command ?? ''), ghPaths(), join(homedir(), '.local', 'bin', 'gh'));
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
