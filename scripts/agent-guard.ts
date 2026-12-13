import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize } from 'node:path';

const LIST_FILE = /personal-(deny|allow)list\.txt/i;
const PIPELINE = /(^|\/)\.superpowers\/pipeline\//i;
const STAMP = /^\s*owner-ok\s/m;

// shortcut: regexes over the raw command, so quoting or variable tricks can slip past; the git hooks remain the real gate.
export function guard(command: string, ghPath: string | null, wrapperPath: string): string | null {
  const segs = command.split(/[;&|\n]+/);
  const any = (re: RegExp) => segs.some((s) => re.test(s));
  if (/--no-verify\b/.test(command)) return 'agent-guard: --no-verify skips the personal-data hooks';
  if (any(/\bgit\b.*\bcommit\b.*\s-[A-Za-z]*n/)) return 'agent-guard: git commit -n skips the personal-data hooks';
  if (/core\.hookspath/i.test(command) || any(/\bgit\b.*\bconfig\b.*hook/i)) return 'agent-guard: changing git hook settings is not allowed';
  if (/owner-ok\.ts\b/.test(command) || (/\.superpowers\/+pipeline/i.test(command) && /owner-ok\s/.test(command))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
  if (LIST_FILE.test(command)) return 'agent-guard: the personal-data lists are the owner\'s alone';
  if (/\bHERMES_(DENY|ALLOW)LIST=/.test(command)) return 'agent-guard: overriding the personal-data lists is not allowed';
  if (/\S\/gh(?=$|[\s;&|)'"`])/.test(command)) return 'agent-guard: run gh by name, not by path, so the checked wrapper runs';
  const gh = /(^|[\s;&|(`$])gh(?=\s|$)/;
  if (gh.test(command) && ghPath !== wrapperPath) return `agent-guard: gh resolves to ${ghPath ?? 'nothing'}, not the checked wrapper ${wrapperPath}`;
  if (any(/\bgh\s+api\b.*(\s(-X\s*|--method[=\s]+)(POST|PATCH|PUT)\b|\s-[fF]|\s--(raw-)?field\b|\s--input\b)/i)) return 'agent-guard: gh api writes bypass the text check';
  return null;
}

export function guardEdit(toolName: string, input: unknown): string | null {
  const i = (input ?? {}) as { file_path?: unknown; new_string?: unknown; content?: unknown; edits?: { new_string?: unknown }[] };
  const path = normalize(String(i.file_path ?? ''));
  if (LIST_FILE.test(path)) return 'agent-guard: the personal-data lists are the owner\'s alone';
  const texts = toolName === 'MultiEdit' ? (i.edits ?? []).map((e) => e?.new_string) : [toolName === 'Write' ? i.content : i.new_string];
  if (PIPELINE.test(path) && texts.some((t) => STAMP.test(String(t ?? '')))) return 'agent-guard: owner-ok stamps are the owner\'s alone';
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
  } else if (['Edit', 'Write', 'MultiEdit'].includes(String(hook.tool_name))) {
    reason = guardEdit(String(hook.tool_name), hook.tool_input);
  }
  if (reason) {
    console.error(reason);
    process.exit(2);
  }
}

if (import.meta.main) main();
