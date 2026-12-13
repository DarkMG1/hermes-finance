import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize } from 'node:path';

const LIST_FILE = /personal-(deny|allow)list\.txt/i;
const PIPELINE = /(^|\/)\.superpowers\/pipeline\//i;
const STAMP = /^\s*owner-ok\s/m;
// the lists' directory itself, a glob there, or any personal-* file in it; another named file (hermes.env) is fine
const HERMES_DIR = /\.config\/+hermes(\/*(?=$|[\s'";&|)`])|\/[^\s'";&|)`]*[*?[]|\/+personal-)/i;

// A command word: line start or after ; & | ( ` , past shell keywords, env/exec-style prefixes and VAR=value assignments.
const CMD = String.raw`(?:^|[;&|(\x60])\s*(?:(?:if|then|do|else|elif|while|until|\{|!)\s+|(?:env|exec|command|builtin|nohup|time|sudo|xargs)\s+(?:-\S+\s+)*|\w+=\S*\s+)*`;
const GH_BY_PATH = new RegExp(`${CMD}\\S*/gh(?=$|[\\s;&|)])`, 'm');
const GH = new RegExp(`${CMD}gh(?=$|[\\s;&|)])`, 'm');

// shortcut: regexes over the raw command, so quoting or variable tricks can slip past; the git hooks remain the real gate.
export function guard(command: string, ghPath: string | null, wrapperPath: string): string | null {
  // flag patterns ignore quoted text with spaces ('fix -n case'); a quoted word is unwrapped, as the shell does ("--no-verify", -'n')
  const bare = command.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_, a, b) => (/\s/.test(a ?? b) ? "''" : (a ?? b)));
  const segs = bare.split(/[;&|\n]+/);
  const any = (re: RegExp) => segs.some((s) => re.test(s));
  if (/--no-veri/.test(bare)) return 'agent-guard: --no-verify skips the personal-data hooks';
  if (any(/\bgit\b.*\bcommit\b.*\s-[A-Za-z]*n/)) return 'agent-guard: git commit -n skips the personal-data hooks';
  if (/core\.hookspath/i.test(command) || any(/\bgit(\s+(-C\s+\S+|--?\w[\w-]*(=\S*)?))*\s+config(?=\s|$).*hook|\bgit\b.*\s-c\s*\S*hook/i)) return 'agent-guard: changing git hook settings is not allowed';
  if (/owner-ok\.ts\b/.test(command) || (/\.superpowers\/+pipeline/i.test(command) && /owner-ok\s/.test(command))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  if (LIST_FILE.test(command) || HERMES_DIR.test(command)) return 'agent-guard: the personal-data lists are the owner\'s alone';
  if (/\bHERMES_(DENY|ALLOW)LIST=/.test(command)) return 'agent-guard: overriding the personal-data lists is not allowed';
  // bare catches quoted paths ("/x/gh"); the full text catches gh inside a quoted "$(...)"
  if (GH_BY_PATH.test(bare) || GH_BY_PATH.test(command)) return 'agent-guard: run gh by name, not by path, so the checked wrapper runs';
  if (!GH.test(bare) && !/(\$\(|`)\s*gh(?=$|[\s;&|)])/.test(command)) return null;
  if (ghPath !== wrapperPath) return `agent-guard: gh resolves to ${ghPath ?? 'nothing'}, not the checked wrapper ${wrapperPath}`;
  if (/\bPATH=/.test(bare)) return 'agent-guard: changing PATH while running gh can skip the checked wrapper';
  if (any(/(^|[\s(`$])gh\s+alias\s+(set|import)\b/)) return 'agent-guard: gh aliases can run commands past the text check';
  if (any(/(^|[\s(`$])gh\s+(extensions?|ext)\s+install\b/)) return 'agent-guard: gh extensions run past the text check';
  if (any(/\bgh\s+api\b.*(\s(-X\s*|--method[=\s]+)(POST|PATCH|PUT)\b|\s-[fF]|\s--(raw-)?field\b|\s--input\b)/i)) return 'agent-guard: gh api writes bypass the text check';
  return null;
}

// Edit/Write/MultiEdit: no owner stamps in pipeline ledgers. All file tools: never touch the personal-data lists.
export function guardEdit(toolName: string, input: unknown): string | null {
  const i = (input ?? {}) as { file_path?: unknown; path?: unknown; pattern?: unknown; glob?: unknown; new_string?: unknown; content?: unknown; edits?: { new_string?: unknown }[] };
  // Grep's pattern is content, not a path
  const paths = [i.file_path, i.path, i.glob, toolName === 'Grep' ? '' : i.pattern].map((v) => String(v ?? ''));
  if (paths.some((v) => LIST_FILE.test(v) || HERMES_DIR.test(v))) return 'agent-guard: the personal-data lists are the owner\'s alone';
  const path = normalize(String(i.file_path ?? ''));
  const texts = toolName === 'MultiEdit' ? (i.edits ?? []).map((e) => e?.new_string) : [toolName === 'Write' ? i.content : i.new_string];
  if (['Edit', 'Write', 'MultiEdit'].includes(toolName) && PIPELINE.test(path) && texts.some((t) => STAMP.test(String(t ?? '')))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  return null;
}

function main(): void {
  let hook: { tool_name?: unknown; tool_input?: { command?: unknown } };
  try {
    hook = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    console.error('agent-guard: unreadable hook input');
    process.exit(2);
  }
  let reason: string | null = null;
  if (hook.tool_name === 'Bash') {
    let ghPath: string | null = null;
    try { ghPath = execFileSync('/bin/sh', ['-c', 'command -v gh'], { encoding: 'utf8' }).trim() || null; } catch { /* no gh on PATH */ }
    reason = guard(String(hook.tool_input?.command ?? ''), ghPath, join(homedir(), '.local', 'bin', 'gh'));
  } else if (['Edit', 'Write', 'MultiEdit', 'Read', 'Grep', 'Glob'].includes(String(hook.tool_name))) {
    reason = guardEdit(String(hook.tool_name), hook.tool_input);
  }
  if (reason) {
    console.error(reason);
    process.exit(2);
  }
}

if (import.meta.main) main();
