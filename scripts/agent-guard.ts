import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, matchesGlob, normalize, resolve } from 'node:path';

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
// a ~, $HOME or absolute glob that matches a list file or their folder; for a recursive search, any folder above them too
const globHits = (t: string, recursive: boolean) => {
  if (!/^(~|\$\{?HOME\}?|\/)/.test(t) || !/[*?[{]/.test(t)) return false;
  const d = join(homedir(), '.config', 'hermes');
  const targets = [d, join(d, 'personal-denylist.txt'), join(d, 'personal-allowlist.txt')];
  if (recursive) for (let p = dirname(d); p !== dirname(p); p = dirname(p)) targets.push(p);
  return targets.some((p) => matchesGlob(p, expand(t)));
};
// The paths a recursive search reads: past the search tool (by base name; git grep is exempt), without grep's pattern.
function searchPaths(seg: string): string[] {
  const t = seg.trim().split(/\s+/);
  const i = t.findIndex((x) => /^(?:\S*\/)?(e?grep|rg|find|fd|ag|tree|ls)$/.test(x));
  if (i < 0 || t[i - 1] === 'git') return [];
  const tool = t[i]!.replace(/^.*\//, '');
  const args = t.slice(i + 1);
  if (tool === 'ls' && !args.some((a) => /^-\w*R/.test(a))) return [];
  if (!/grep|rg|ag/.test(tool)) return args;
  const out: string[] = [];
  let pattern = !args.some((a) => /^(-[ef]|--regexp|--file)(=|$)/.test(a));
  for (let k = 0; k < args.length; k++) {
    if (/^(-[ef]|--regexp|--file)$/.test(args[k]!)) k++;
    else if (pattern && !args[k]!.startsWith('-')) pattern = false;
    else out.push(args[k]!);
  }
  return out;
}

// A command word: line start or after ; & | ( ` , past shell keywords, env/exec-style prefixes and VAR=value assignments.
const CMD = String.raw`(?:^|[;&|(\x60])\s*(?:(?:if|then|do|else|elif|while|until|\{|!)\s+|(?:env|exec|command|builtin|nohup|time|sudo|xargs)\s+(?:-\S+\s+)*|\w+=\S*\s+)*`;
// any word ending in /gh, wherever it stands (timeout 30 /x/gh, env -u X /x/gh); a gh directory ends in /gh/ or goes on
const GH_BY_PATH = /(?:^|[\s;&|(\x60])\S*\/gh(?=$|[\s;&|)\x60])/m;
// commands that only look at a path (ls -l ~/.local/bin/gh) do not run it
const LOOK = /^\s*(?:\S*\/)?(ls|readlink|realpath|stat|file|ln|test)\s/;
const OWNER_OK_RUN = new RegExp(`${CMD}\\S*owner-ok\\.ts`, 'm');
// owner-ok.ts run through a runtime or shell, behind any prefix (timeout, env -u, /usr/local/bin/node, npx tsx, bash -c "...")
const OWNER_OK_VIA = /(?:^|[\s;&|(\x60'"\/])(?:node|npx|tsx|bun|deno|bash|sh|zsh)\b[^;&|\n]*owner-ok\.ts\b/;
const GH = new RegExp(`${CMD}gh(?=$|[\\s;&|)])`, 'm');

const METHOD = String.raw`\s(?:-[A-Za-z]*X[=\s]*|--method[=\s]+)`;
// a gh api write: a write method, --input, or fields without an explicit GET; a graphql query without mutation, @file or --input reads
function apiWrite(rawSeg: string, s: string): boolean {
  if (!/\bgh\s+api\b/.test(s)) return false;
  const write = new RegExp(`${METHOD}(POST|PATCH|PUT|DELETE)\\b`, 'i').test(s) || /\s--input\b/.test(s) ||
    (/\s-[A-Za-z]*[fF]|\s--(raw-)?field\b/.test(s) && !new RegExp(`${METHOD}GET\\b`, 'i').test(s));
  return write && !(/\bgh\s+api\s+(?:--?[\w-]+\s+)*graphql(\s|$)/.test(s) && !/mutation|=@|--input/i.test(rawSeg));
}
const SHELL_BEFORE = /(^|[\s;&|(])((ba|z|da|k)?sh|eval|source|\.)(?=\s|$)/;
// A heredoc body is data (a commit message, a PR body), dropped before the checks, unless the line feeds it to a shell.
function stripHeredocs(text: string): string {
  let out = '';
  for (let m; (m = text.match(/<<(-?)[ \t]*\\?(['"]?)([^\s'"<>;&|()]+)\2[^\n]*\n/));) {
    const start = m.index! + m[0].length;
    const delim = m[3]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const end = new RegExp(`(^|\\n)${m[1] ? '\\t*' : ''}${delim}(?=\\n|$)`).exec(text.slice(start));
    if (!end) break;
    const line = text.slice(text.lastIndexOf('\n', m.index! - 1) + 1, m.index);
    out += text.slice(0, start) + (SHELL_BEFORE.test(line) ? text.slice(start, start + end.index) : '');
    text = text.slice(start + end.index + end[0].length);
  }
  return out + text;
}
const unquote = (s: string) => s.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|(^|\s)#[^\n]*/g, (_, a, b, c) => (c !== undefined ? c : /\s/.test(a ?? b) ? "''" : (a ?? b)));

// shortcut: regexes over the raw command, so quoting or variable tricks can slip past; the git hooks remain the real gate.
export function guard(raw: string, ghPath: () => string | null, wrapperPath: string): string | null {
  const command = stripHeredocs(raw.replace(/\\\r?\n/g, ' '));
  // flag patterns ignore quoted text with spaces ('fix -n case') and # comments; a quoted word is unwrapped, as the shell does ("--no-verify", -'n')
  const bare = unquote(command);
  const segs = bare.split(/[;&|\n]+/);
  const any = (re: RegExp) => segs.some((s) => re.test(s));
  // git's own options before the subcommand: -C dir, -c name=value, --flag[=v]
  const pre = String.raw`\bgit(?:\s+(?:-C\s+\S+|-c\s*\S+|--?\w[\w-]*(?:=\S*)?))*?`;
  if (/--no-veri/.test(bare)) return 'agent-guard: --no-verify skips the personal-data hooks';
  // a cluster ending in n, past letters that take a value (-m"x", -uno, -Fn are not -n)
  if (any(new RegExp(`${pre}\\s+commit\\b.*\\s-[^\\s=FCSmctu-]*n`))) return 'agent-guard: git commit -n skips the personal-data hooks';
  if (/core\.hookspath['"]?\s*=/i.test(command) || /\bGIT_CONFIG_\w*=/.test(command) || any(new RegExp(`${pre}\\s+(config(?!(?:\\s+\\S+)*?\\s+(?:--get\\S*|--list|-l|get|list)(?=\\s|$))(?=\\s|$).*hook|(-c\\s*|--config-env[=\\s]+)\\S*hook)`, 'i'))) return 'agent-guard: changing git hook settings is not allowed';
  if (OWNER_OK_RUN.test(bare) || OWNER_OK_VIA.test(command) || (/\.superpowers\/+pipeline/i.test(raw) && /owner-ok\s/.test(raw))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  if (LIST_FILE.test(command) || HERMES_DIR_CMD.test(dots(bare))) return 'agent-guard: the personal-data lists are the owner\'s alone';
  // a recursive search from ~, ~/.config or / reads the lists
  if (segs.some((s) => s.split(/\s+/).some((t) => globHits(t, false)))) return 'agent-guard: the personal-data lists are the owner\'s alone';
  if (segs.some((s) => searchPaths(s).some((t) => (/^(~|\$\{?HOME\}?|\/)/.test(t) && aboveLists(dots(t))) || globHits(t, true)))) return 'agent-guard: searching from here reaches the personal-data lists';
  if (/\bHERMES_(DENY|ALLOW)LIST=/.test(command)) return 'agent-guard: overriding the personal-data lists is not allowed';
  // bare catches quoted paths ("/x/gh"); the full text only for a command substitution inside quotes ("$(/x/gh ...)")
  if (segs.some((s) => !LOOK.test(s) && GH_BY_PATH.test(s)) || /(\$\(|`)\s*[^\s;&|)`]*\/gh(?=$|[\s;&|)`])/.test(command)) return 'agent-guard: run gh by name, not by path, so the checked wrapper runs';
  if (!GH.test(bare) && !/(\$\(|`)\s*gh(?=$|[\s;&|)])/.test(command)) return null;
  const gh = ghPath();
  if (gh !== wrapperPath) return `agent-guard: gh resolves to ${gh ?? 'nothing'}, not the checked wrapper ${wrapperPath}`;
  if (/\bPATH=/.test(bare)) return 'agent-guard: changing PATH while running gh can skip the checked wrapper';
  if (any(/(^|[\s(`$])gh\s+alias\s+(set|import)\b/)) return 'agent-guard: gh aliases can run commands past the text check';
  if (any(/(^|[\s(`$])gh\s+(extensions?|ext)\s+install\b/)) return 'agent-guard: gh extensions run past the text check';
  if (command.split(/[;&|\n]+/).some((r) => apiWrite(r, unquote(r)))) return 'agent-guard: gh api writes bypass the text check';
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
  if (['Edit', 'Write', 'MultiEdit'].includes(toolName) && /(^|\/)\.git\/config$/.test(path)) return 'agent-guard: editing .git/config can turn off the hooks';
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
    if (hook.tool_name === 'Bash') reason = guard(String(hook.tool_input?.command ?? ''), ghPaths, join(homedir(), '.local', 'bin', 'gh'));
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
