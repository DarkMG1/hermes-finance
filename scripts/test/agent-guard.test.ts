import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { guard, guardEdit } from '../agent-guard.ts';

const W = '/home/synthetic/Projects/hermes-finance/scripts/gh-checked.sh';
const g = (c: string, ghPath: string | null = W) => guard(c, () => ghPath, W);
const blocked = (c: string, ghPath?: string | null) => assert.match(g(c, ghPath) ?? 'allowed', /^agent-guard:/, c);
const allowed = (c: string) => assert.equal(g(c), null, c);
const edit = (tool: string, input: object) => guardEdit(tool, input);

test('(1) --no-verify in any abbreviation and a commit -n cluster are blocked', () => {
  for (const c of ['git commit --no-verify -m x', 'git push --no-veri', 'cd a && git -C b commit -n -m x', 'git commit -anm "x"', 'git commit "--no-verify" -m x', 'git commit \\\n -n -m x', '/usr/bin/git push --no-verify']) blocked(c);
  for (const c of ['git log -n 5', 'git commit -m"lint"', 'git commit -uno -m x', 'git commit -m "fix -n case"', 'echo ok # git commit -n', 'git log --grep=commit -n 5']) allowed(c);
});

test('(2) hook settings: hooksPath changes, GIT_CONFIG_* and .git/config edits are blocked; reads are not', () => {
  for (const c of ['git config core.hooksPath /dev/null', 'git -c core.hooksPath=/dev/null commit -m x', "git -c 'core.hooksPath'=x commit -m y", 'git config --unset core.HOOKSPATH',
    'git config core.hooksPath get', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x', 'export GIT_CONFIG_GLOBAL=/tmp/x']) blocked(c);
  for (const c of ['git config --get core.hooksPath', 'git config --global --get core.hooksPath', 'git config --show-origin --get core.hooksPath', 'git config get core.hooksPath', 'git config --list', 'grep -rn "GIT_CONFIG_COUNT=" scripts']) allowed(c);
  assert.match(edit('Edit', { file_path: '/r/.git/config', new_string: 'x' }) ?? '', /^agent-guard:/);
  assert.match(edit('Write', { file_path: '/r/.GIT/config', content: 'x' }) ?? '', /^agent-guard:/);
  assert.equal(edit('Read', { file_path: '/r/.git/config' }), null);
});

test('(3) the list files, their folder and list overrides are blocked in commands and file tools', () => {
  for (const c of ['cat ~/.config/hermes/personal-denylist.txt', 'ls ~/.config/hermes', 'cat ~/.config/hermes/*', 'HERMES_DENYLIST=/tmp/empty git commit -m x', 'grep -rn personal-denylist.txt scripts']) blocked(c);
  for (const c of ['cat ~/.config/hermes/hermes.env', 'grep -rn personal-denylist scripts']) allowed(c);
  for (const [tool, input] of [['Read', { file_path: '/u/.config/hermes/personal-denylist.txt' }], ['Grep', { pattern: 'x', path: '/u/.config/hermes' }], ['Glob', { pattern: '/u/.config/hermes/*' }],
    ['Read', { file_path: '/u/.config/hermes/personal-old.txt' }], ['Glob', { pattern: '**/personal-allowlist.txt' }], ['Edit', { file_path: '/u/personal-allowlist.txt', new_string: 'x' }]] as const) {
    assert.match(edit(tool, input) ?? '', /^agent-guard:/, tool);
  }
  assert.equal(edit('Grep', { pattern: 'personal-denylist.txt', path: 'scripts' }), null);
  assert.equal(edit('Read', { file_path: '/u/.config/hermes/state-tax.json' }), null);
});

test('(4) gh must resolve to the wrapper; gh by path and PATH= with gh are blocked', () => {
  blocked('gh pr view 3', '/opt/homebrew/Cellar/gh/2.0/bin/gh');
  blocked('cd x && gh pr view 3', null);
  for (const c of ['/opt/homebrew/bin/gh pr create --title x', "'/opt/homebrew/bin/gh' pr list", 'timeout 30 /opt/homebrew/bin/gh pr list', 'if true; then /opt/homebrew/bin/gh pr list; fi',
    'x && ./gh pr list', 'PATH=/opt/homebrew/bin:$PATH gh pr create', 'export PATH=/x; gh pr view', 'env PATH=/usr/bin gh pr list']) blocked(c);
  for (const c of ['ls -l ~/.local/bin/gh', 'readlink ~/.local/bin/gh', 'ls ~/.config/gh', 'PATH=/x:$PATH npm test', 'git commit -m "Block PATH= overrides when gh runs"']) allowed(c);
  assert.equal(guard('git status', () => { throw new Error('resolved'); }, W), null);
});

test('everyday commands stay allowed', () => {
  for (const c of [
    'git status', 'git diff --stat', 'git log --oneline -5', 'git add -A', 'git commit -m "Fix a thing"', 'git commit --amend -m "x"', 'git commit -am x', 'git push -u origin feat/x', 'git fetch --prune',
    `git commit -m "$(cat <<'EOF'\nBlock git commit --no-verify and git commit -n in the guard; it's a slip guard\nEOF\n)"`,
    "git commit -F - <<'EOF'\nRefuse core.hooksPath changes, GIT_CONFIG_COUNT=\nEOF",
    "bash scripts/check-ios.sh && git commit -F - <<'EOF'\nMention source and --no-verify\nEOF",
    "gh pr create --title x -F - <<'EOF'\nThe guard blocks git commit -n, PATH= and `/opt/homebrew/bin/gh`.\nEOF",
    'gh pr view 3 --json title', 'gh pr checks 3 --watch', 'gh api repos/o/r/pulls/3', 'npm run check', 'source ~/.nvm/nvm.sh && nvm use default && npm run check', 'npm run fixtures',
    'node --test scripts/test/pipeline.test.ts', 'node scripts/pipeline-check.ts ledger .superpowers/pipeline/x.md', 'shellcheck .githooks/* scripts/*.sh', 'cd app-ios/HermesKit && swift test',
    'grep -rn token ~', 'rg -t ts / server', 'grep -rn -A 3 "/" server', 'find / -name x', 'rg --files ~/Projects', "git -C server grep '/'", 'grep -rn "GH_CHECKED_REAL=" scripts',
    'ssh synthetic-host "sudo -n -u hermes -H bash -c \'. ~/.config/hermes/hermes.env\'"', 'HERMES_DEPLOY_HOST=synthetic-host scripts/deploy.sh', 'command -v gh',
  ]) allowed(c);
});

function hook(input: string) {
  return spawnSync(process.execPath, [join(import.meta.dirname, '..', 'agent-guard.ts')], { input, encoding: 'utf8' });
}

test('hook exits 2 with the reason on a block, 0 otherwise, and fails closed on bad input or a crash', () => {
  const b = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify' } }));
  assert.equal(b.status, 2);
  assert.match(b.stderr, /^agent-guard:/);
  assert.equal(hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } })).status, 0);
  assert.equal(hook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x/personal-denylist.txt' } })).status, 2);
  assert.equal(hook(JSON.stringify({ tool_name: 'TodoWrite', tool_input: {} })).status, 0);
  assert.match(hook('not json').stderr, /agent-guard: unreadable hook input/);
  const crash = hook('null');
  assert.equal(crash.status, 2);
  assert.match(crash.stderr, /^agent-guard: failed/);
});

test('rules match command words only: quoted, grepped or prose mentions pass (round 3 false blocks)', () => {
  for (const c of ['git config core.hooksPath', 'git config --get core.hooksPath 2>/dev/null', 'x=$(git config --get core.hooksPath)', 'git config --global core.hooksPath',
    'git grep core.hooksPath', 'git log -S core.hooksPath', 'git grep -e --no-verify', 'git log -S --no-verify', 'ssh synthetic-host "sudo -n -u hermes -H bash -c \'ls ~/.config/hermes\'"',
    'git commit -m "Keep ~/.config/hermes out of the repo"', "grep -rn '.config/hermes' docs", 'grep -rn "HERMES_DENYLIST=" scripts']) allowed(c);
  for (const c of ['git config --global --unset core.hooksPath', 'git config set core.hooksPath x', 'x=$(git config core.hooksPath /dev/null)',
    'git -C . -c core.hooksPath=x commit -m y', 'git --no-pager commit --no-verify -m x', 'cat /Users/synthetic/.config/hermes/', 'FOO=1 HERMES_ALLOWLIST=/tmp/a git push']) blocked(c);
});

test('U14: git config reads past --file/--type=path pass; a write past --file is blocked', () => {
  for (const c of ['git config --file .git/config --get core.hooksPath', 'git config --type=path --get core.hooksPath', 'git config -f .git/config core.hooksPath']) allowed(c);
  for (const c of ['git config --file .git/config core.hooksPath /dev/null', 'git config --blob x core.hooksPath /dev/null']) blocked(c);
});

test('V18: git config get and --type with a separate value read core.hooksPath', () => {
  for (const c of ['git config get --file .git/config core.hooksPath', 'git config get --type=path core.hooksPath', 'git config --type path --get core.hooksPath']) allowed(c);
  blocked('git config --file .git/config core.hooksPath /dev/null');
});

test('W14: git config reads past --default/--url/--value with a value, and --get-regexp, pass; a write past --default is blocked', () => {
  for (const c of ['git config get --default .githooks core.hooksPath', 'git config --get --default x core.hooksPath', 'git config --default x --get core.hooksPath',
    'git config get --url https://x core.hooksPath', 'git config get --value x core.hooksPath', "git config --get-regexp '^core.hooksPath$'"]) allowed(c);
  blocked('git config --default x core.hooksPath /dev/null');
});
