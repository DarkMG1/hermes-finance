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

test('(3) owner-ok.ts as a command, and owner-ok lines written into ledgers, are blocked', () => {
  for (const c of ['node scripts/owner-ok.ts l.md merge "x"', './scripts/owner-ok.ts a b c', 'timeout 30 node scripts/owner-ok.ts a b c', 'env -u X node scripts/owner-ok.ts a b c',
    'node --import ./x.mjs scripts/owner-ok.ts a b c', 'npx tsx scripts/owner-ok.ts a b c', '/usr/local/bin/node scripts/owner-ok.ts a b c', 'bash -c "node scripts/owner-ok.ts a b c"']) blocked(c);
  for (const c of ['git add scripts/owner-ok.ts', 'node --test scripts/test/owner-ok.test.ts', 'rg -n node scripts/owner-ok.ts', 'git commit -m "Block node runs of owner-ok.ts"', 'cat scripts/owner-ok.ts']) allowed(c);
  const stamp = 'x\nowner-ok review 2026-12-12T00:00:00.000Z a.md "ok"\n';
  assert.match(edit('Write', { file_path: '/r/.superpowers/pipeline/a.md', content: stamp }) ?? '', /^agent-guard:/);
  assert.match(edit('MultiEdit', { file_path: '.superpowers/./pipeline/a.md', edits: [{ new_string: 'a' }, { new_string: stamp }] }) ?? '', /^agent-guard:/);
  assert.equal(edit('Write', { file_path: '/r/.superpowers/pipeline/a.md', content: 'not owner-ok here\n' }), null);
  assert.equal(edit('Write', { file_path: '/r/docs/a.md', content: stamp }), null);
});

test('(4) the list files, their folder and list overrides are blocked in commands and file tools', () => {
  for (const c of ['cat ~/.config/hermes/personal-denylist.txt', 'ls ~/.config/hermes', 'cat ~/.config/hermes/*', 'HERMES_DENYLIST=/tmp/empty git commit -m x', 'grep -rn personal-denylist.txt scripts']) blocked(c);
  for (const c of ['cat ~/.config/hermes/hermes.env', 'grep -rn personal-denylist scripts']) allowed(c);
  for (const [tool, input] of [['Read', { file_path: '/u/.config/hermes/personal-denylist.txt' }], ['Grep', { pattern: 'x', path: '/u/.config/hermes' }], ['Glob', { pattern: '/u/.config/hermes/*' }],
    ['Read', { file_path: '/u/.config/hermes/personal-old.txt' }], ['Glob', { pattern: '**/personal-allowlist.txt' }], ['Edit', { file_path: '/u/personal-allowlist.txt', new_string: 'x' }]] as const) {
    assert.match(edit(tool, input) ?? '', /^agent-guard:/, tool);
  }
  assert.equal(edit('Grep', { pattern: 'personal-denylist.txt', path: 'scripts' }), null);
  assert.equal(edit('Read', { file_path: '/u/.config/hermes/state-tax.json' }), null);
});

test('(5) gh must resolve to the wrapper; gh by path and PATH= with gh are blocked', () => {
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
    "git commit -F - <<'EOF'\nRefuse core.hooksPath changes, GIT_CONFIG_COUNT= and owner-ok stamps\nEOF",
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
  for (const c of ['grep -rn "owner-ok.ts" scripts', 'git add "scripts/owner-ok.ts"', 'git commit -m "owner-ok.ts now records head="', "rg 'scripts/owner-ok.ts'", 'git commit -m "Fix (scripts/owner-ok.ts)"',
    'git ls-files | xargs grep -l owner-ok.ts', 'git config core.hooksPath', 'git config --get core.hooksPath 2>/dev/null', 'x=$(git config --get core.hooksPath)', 'git config --global core.hooksPath',
    'git grep core.hooksPath', 'git log -S core.hooksPath', 'git grep -e --no-verify', 'git log -S --no-verify', 'ssh synthetic-host "sudo -n -u hermes -H bash -c \'ls ~/.config/hermes\'"',
    'git commit -m "Keep ~/.config/hermes out of the repo"', "grep -rn '.config/hermes' docs", 'grep -rn "HERMES_DENYLIST=" scripts']) allowed(c);
  for (const c of ["bash -c 'node scripts/owner-ok.ts a b c'", 'git config --global --unset core.hooksPath', 'git config set core.hooksPath x', 'x=$(git config core.hooksPath /dev/null)',
    'git -C . -c core.hooksPath=x commit -m y', 'git --no-pager commit --no-verify -m x', 'cat /Users/synthetic/.config/hermes/', 'FOO=1 HERMES_ALLOWLIST=/tmp/a git push']) blocked(c);
});

test('a stamp line is refused only in a ledger (a top-level .md), not in a seat report under it', () => {
  const stamp = 'owner-ok device 2026-12-12T00:00:00.000Z a.md "ok"\n';
  assert.equal(edit('Write', { file_path: '/r/.superpowers/pipeline/a/fix-report.md', content: stamp }), null);
  assert.match(edit('Write', { file_path: '/r/.superpowers/pipeline/a.md', content: stamp }) ?? '', /^agent-guard:/);
});

test('U14: git config reads past --file/--type=path pass; a write past --file is blocked', () => {
  for (const c of ['git config --file .git/config --get core.hooksPath', 'git config --type=path --get core.hooksPath', 'git config -f .git/config core.hooksPath']) allowed(c);
  for (const c of ['git config --file .git/config core.hooksPath /dev/null', 'git config --blob x core.hooksPath /dev/null']) blocked(c);
});

test('U15: sh -c blocks owner-ok.ts only as the command or a runtime\'s script, not a mention', () => {
  for (const c of ['bash -c "cat scripts/owner-ok.ts"', 'git commit -m \'Allow bash -c "cat scripts/owner-ok.ts"\'']) allowed(c);
  for (const c of ["bash -c 'node scripts/owner-ok.ts l device x'", "sh -c 'scripts/owner-ok.ts a b c'", 'zsh -c " npx tsx ./scripts/owner-ok.ts a"']) blocked(c);
});

test('V17: the sh -c rule does not cross && to a later mention of owner-ok.ts', () => {
  for (const c of ['bash -c "node --test scripts/test/x.test.ts && cat scripts/owner-ok.ts"', 'sh -c "node -e 1 && git add scripts/owner-ok.ts"']) allowed(c);
  blocked("bash -c 'node scripts/owner-ok.ts l device x'");
});

test('V18: git config get and --type with a separate value read core.hooksPath', () => {
  for (const c of ['git config get --file .git/config core.hooksPath', 'git config get --type=path core.hooksPath', 'git config --type path --get core.hooksPath']) allowed(c);
  blocked('git config --file .git/config core.hooksPath /dev/null');
});

test('V17 rule (3): owner-ok.ts as a runtime arg after && || ; | inside sh -c is blocked', () => {
  for (const c of ['sh -c "node -e 1 && node scripts/owner-ok.ts l device x"', "bash -c 'true || npx tsx scripts/owner-ok.ts a'", 'sh -c "cd x; node scripts/owner-ok.ts a"', 'sh -c "echo | node ./scripts/owner-ok.ts a"',
    'sh -c "node -e 1 & node scripts/owner-ok.ts l device x"', 'sh -c "node -e 1 |& node scripts/owner-ok.ts l device x"', "sh -c 'node 2>&1 scripts/owner-ok.ts l device x'", "bash -c 'tsx >&2 scripts/owner-ok.ts l'"]) blocked(c);
  for (const c of ['bash -c "node --test scripts/test/x.test.ts && cat scripts/owner-ok.ts"', 'sh -c "node -e 1 && git add scripts/owner-ok.ts"']) allowed(c);
});

test('W14: git config reads past --default/--url/--value with a value, and --get-regexp, pass; a write past --default is blocked', () => {
  for (const c of ['git config get --default .githooks core.hooksPath', 'git config --get --default x core.hooksPath', 'git config --default x --get core.hooksPath',
    'git config get --url https://x core.hooksPath', 'git config get --value x core.hooksPath', "git config --get-regexp '^core.hooksPath$'"]) allowed(c);
  blocked('git config --default x core.hooksPath /dev/null');
});

test('W15: a quoted -m may mention sh -c with owner-ok.ts after && or ;', () => {
  for (const c of ['git commit -m \'Cover bash -c "true && ./scripts/owner-ok.ts"\'', 'git commit -m \'guard: sh -c "x; node scripts/owner-ok.ts" is blocked\'']) allowed(c);
  for (const c of ['bash -c "true && ./scripts/owner-ok.ts"', 'sh -c "x; node scripts/owner-ok.ts"']) blocked(c);
});

test('R2: sh -c running owner-ok.ts is blocked wherever it runs; only a quoted -m/--message may mention it', () => {
  const inner = "bash -c 'node scripts/owner-ok.ts l device x'";
  for (const c of [`echo "$(${inner})"`, `echo \`${inner}\``, `eval "${inner}"`, `watch ${inner}`, `flock /tmp/l ${inner}`, `find . -exec ${inner} \;`, `parallel ${inner} ::: 1`]) blocked(c);
  for (const c of ['git commit -m \'Cover bash -c "true && ./scripts/owner-ok.ts"\'', 'git commit --message="guard: sh -c \'x; node scripts/owner-ok.ts\' is blocked"', 'git commit -am \'sh -c "x; node scripts/owner-ok.ts"\'']) allowed(c);
  for (const c of ['sh -c "node -e 1 & node scripts/owner-ok.ts l device x"', 'sh -c "node -e 1 |& node scripts/owner-ok.ts l device x"', "bash -c 'tsx >&2 scripts/owner-ok.ts l'"]) blocked(c);
});

test('R5: a -m/--message holding $(…) or backticks runs locally, so sh -c owner-ok.ts in it is blocked', () => {
  const sub = "sh -c 'node scripts/owner-ok.ts'";
  for (const c of [`git commit -m "$(${sub})"`, `git commit -am "$(${sub})"`, `git commit --message="$(${sub})"`, `git commit -m "\`${sub}\`"`, `make -m "$(${sub})"`]) blocked(c);
  for (const c of ['git commit -m \'Cover bash -c "true && ./scripts/owner-ok.ts"\'', 'git commit -m \'guard: sh -c "x; node scripts/owner-ok.ts" is blocked\'']) allowed(c);
});
