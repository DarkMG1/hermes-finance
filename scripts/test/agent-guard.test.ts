import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { guard, guardEdit } from '../agent-guard.ts';

const W = '/home/synthetic/.local/bin/gh';
const g = (c: string, ghPath: string | null = W) => guard(c, () => ghPath, W);
const blocked = (c: string, ghPath?: string | null) => assert.match(g(c, ghPath) ?? 'allowed', /^agent-guard:/, c);
const allowed = (c: string) => assert.equal(g(c), null, c);

test('blocks --no-verify', () => { blocked('git commit --no-verify -m x'); blocked('git push --no-veri'); blocked('git commit --no-verif -m x'); });
test('flags inside quoted text do not block; real flags still do', () => {
  allowed('git commit -m "fix -n case"');
  allowed("git commit -m 'docs: --no-verify is blocked'");
  allowed('git commit -m "config hook docs"');
  blocked('git commit -n -m "x"');
  blocked('git commit -m "x" -n');
  blocked('git commit "--no-verify" -m x');
  blocked("git commit -'n' -m x");
});
test('blocks PATH overrides that run gh', () => {
  blocked('PATH=/opt/homebrew/bin:$PATH gh pr create');
  blocked('env PATH=/usr/bin gh pr list');
  blocked('export PATH=/x; gh pr view');
  allowed('PATH=/x:$PATH npm test');
});
test('blocks gh alias set and import', () => { blocked("gh alias set pc 'pr create'"); blocked('gh alias import a.yml'); allowed('gh alias list'); });
test('a path to a gh directory is not gh by path', () => {
  allowed('ls ~/.config/gh/');
  allowed('cat ~/.config/gh/hosts.yml | head -1');
  blocked('exec /opt/homebrew/bin/gh pr list');
  blocked('x && ./gh pr list');
  blocked('env FOO=1 /usr/local/bin/gh pr list');
});
test('blocks git commit -anm', () => { blocked('git commit -anm "x"'); blocked('cd a && git -C b commit -n -m x'); });
test('allows git log -n 5', () => { allowed('git log -n 5'); allowed('git commit --amend -m "x"'); allowed('git commit -am x'); });
test('blocks -c core.hooksPath=', () => { blocked('git -c core.hooksPath=/dev/null commit -m x'); blocked('git config hooks.x 1'); blocked('git config --unset core.HOOKSPATH'); });
test('blocks /opt/homebrew/bin/gh', () => { blocked('/opt/homebrew/bin/gh pr create --title x'); blocked('echo; ~/bin/gh pr list'); });
test('blocks gh when PATH gh is not the wrapper', () => {
  blocked('gh pr view 3', '/opt/homebrew/bin/gh');
  blocked('cd x && gh pr view 3', null);
  assert.equal(g('git status', null), null);
});
test('blocks owner-ok', () => {
  blocked('node scripts/owner-ok.ts .superpowers/pipeline/x.md review "ok"');
  blocked('./scripts/owner-ok.ts a b c');
  blocked("echo 'owner-ok review 2026 \"x\"' >> .superpowers/pipeline/x.md");
  allowed('grep -n "owner-ok" scripts/pipeline.ts');
});
test('blocks the list files and list overrides', () => {
  blocked('cat ~/.config/hermes/personal-denylist.txt');
  blocked('echo x >> ~/.config/hermes/personal-allowlist.txt');
  blocked('HERMES_DENYLIST=/tmp/empty git commit -m x');
  blocked('export HERMES_ALLOWLIST=/tmp/a');
  allowed('grep -rn personal-denylist scripts');
});
test('blocks gh api -X POST', () => {
  for (const c of ['gh api -X POST repos/o/r/issues', 'gh api --method=patch x', 'gh api -XPUT x', 'gh api x -f body=hi', 'gh api x -Fbody=@f', 'gh api x --raw-field a=b', 'gh api x --field a=b', 'gh api x --input f.json']) blocked(c);
  allowed('gh api repos/o/r/pulls/3');
  allowed('gh api x -X GET');
});
test('allows gh pr view', () => { allowed('gh pr view 3 --json title'); allowed('scripts/gh-checked.sh pr list'); });
test('allows plain git push', () => { allowed('git push'); allowed('git push -u origin feat/x'); });

test('guardEdit blocks owner stamps in pipeline ledgers and any edit of the list files', () => {
  const stamp = 'x\nowner-ok review 2026-12-12T00:00:00.000Z "ok"\n';
  assert.match(guardEdit('Write', { file_path: '/r/.superpowers/pipeline/a.md', content: stamp }) ?? '', /^agent-guard:/);
  assert.match(guardEdit('Edit', { file_path: '.superpowers/pipeline/a.md', new_string: stamp }) ?? '', /^agent-guard:/);
  assert.match(guardEdit('MultiEdit', { file_path: '.superpowers/./pipeline/a.md', edits: [{ new_string: 'a' }, { new_string: stamp }] }) ?? '', /^agent-guard:/);
  assert.match(guardEdit('Edit', { file_path: '/u/.config/hermes/personal-allowlist.txt', new_string: 'x' }) ?? '', /^agent-guard:/);
  assert.match(guardEdit('Write', { file_path: '/u/personal-denylist.txt', content: '' }) ?? '', /^agent-guard:/);
  assert.equal(guardEdit('Write', { file_path: '/r/.superpowers/pipeline/a.md', content: 'stage review done\nnot owner-ok here\n' }), null);
  assert.equal(guardEdit('Write', { file_path: '/r/docs/a.md', content: stamp }), null);
  assert.match(guardEdit('Edit', { file_path: '/r/.git/config', new_string: 'hooksPath = /dev/null' }) ?? '', /^agent-guard:/);
  assert.equal(guardEdit('Read', { file_path: '/r/.git/config' }), null);
});

test('guardEdit blocks Read, Grep and Glob of the list files', () => {
  for (const [tool, input] of [
    ['Read', { file_path: '/u/.config/hermes/personal-denylist.txt' }],
    ['Grep', { pattern: 'x', path: '/u/.config/hermes/personal-allowlist.txt' }],
    ['Grep', { pattern: 'x', glob: 'personal-denylist.txt' }],
    ['Grep', { pattern: 'x', path: '/u/.config/hermes' }],
    ['Glob', { pattern: '*', path: '/u/.config/hermes/' }],
    ['Glob', { pattern: '/u/.config/hermes/*' }],
    ['Read', { file_path: '/u/.config/hermes/personal-old.txt' }],
    ['Glob', { pattern: '**/personal-denylist.txt' }],
  ] as const) assert.match(guardEdit(tool, input) ?? '', /^agent-guard:/, tool);
  assert.equal(guardEdit('Read', { file_path: '/r/scripts/check-personal-data.ts' }), null);
  assert.equal(guardEdit('Grep', { pattern: 'personal-denylist', path: 'scripts' }), null);
  assert.equal(guardEdit('Grep', { pattern: 'personal-denylist.txt', path: 'scripts' }), null);
  assert.equal(guardEdit('Read', { file_path: '/u/.config/hermes/state-tax.json' }), null);
});

test('gh by absolute path in quotes, if/then and braces', () => {
  blocked('"/opt/homebrew/bin/gh" pr create --title x');
  blocked("'/opt/homebrew/bin/gh' pr list");
  blocked('if true; then /opt/homebrew/bin/gh pr list; fi');
  blocked('{ /opt/homebrew/bin/gh pr list; }');
  blocked('! /opt/homebrew/bin/gh pr list');
  blocked('for i in 1; do /opt/homebrew/bin/gh pr list; done');
  blocked('echo "$(/opt/homebrew/bin/gh pr list)"');
});
test('quoted text naming PATH= or gh is not a gh run', () => {
  allowed('git commit -m "Block PATH= overrides when gh runs"');
  assert.equal(g('git commit -m "fix the gh wrapper"', '/opt/homebrew/bin/gh'), null);
  blocked('echo "$(gh pr list)"', '/opt/homebrew/bin/gh');
  blocked('if true; then gh pr list; fi', null);
});
test('git config and hook must meet in one real git config or -c', () => {
  allowed('git config user.email && ls .githooks');
  allowed('git diff -- config/hooks.ts');
  allowed('git log --oneline -- scripts/hooks config');
  blocked('git config hook.pre-commit.command true');
  blocked('git -C x config --unset hooks.y');
  blocked('git -c hook.pre-commit.command=true commit -m x');
});
test('blocks gh extension install', () => { blocked('gh extension install o/gh-x'); blocked('gh ext install o/gh-x'); allowed('gh extension list'); });
test('blocks the ~/.config/hermes directory, globs there and personal-* files', () => {
  for (const c of ['ls ~/.config/hermes', 'ls ~/.config/hermes/', 'cat ~/.config/hermes/*', 'grep -r x $HOME/.config/hermes', 'cat ~/.config/hermes/personal-x.bak', 'head ~/.config/hermes/p?rsonal.txt']) blocked(c);
  allowed(`ssh synthetic-host "sudo -n -u hermes -H bash -c 'set -a; . ~/.config/hermes/hermes.env; echo ok'"`);
  allowed('cat ~/.config/hermes/state-tax.json');
});

test('quoted or relative mentions of the lists directory are not access', () => {
  allowed('git commit -m "Guard the ~/.config/hermes directory"');
  allowed("grep -rn '.config/hermes' scripts");
  blocked('ls ~/.config/hermes/.');
  blocked('ls ~/.config/./hermes');
  blocked('ls ~/.config/hermes/../hermes');
  blocked('cat ~/.config/hermes/{a,b}');
  blocked('cat "$HOME/.config/hermes/"*');
  allowed('ls ~/.config/hermes/..');
});
test('git -c counts only before the subcommand', () => {
  allowed('git log -c .githooks/pre-commit');
  allowed('git show -c HEAD -- .githooks/pre-push');
  blocked('git -C x -c hook.pre-commit.command=true commit -m x');
});
test('gh by path in quoted text is allowed; inside a command substitution it is not', () => {
  allowed('git commit -m "Block gh run by path (/opt/homebrew/bin/gh)"');
  blocked('echo "$(/opt/homebrew/bin/gh pr list)"');
  blocked('echo "`/opt/homebrew/bin/gh pr list`"');
});
test('Grep and Glob may not search from an ancestor of the lists directory', () => {
  const home = homedir();
  for (const path of ['~', '~/', '~/.config', '$HOME/.config', home, join(home, '.config'), `${home}/.config/`, '/'] ) {
    assert.match(guardEdit('Grep', { pattern: 'x', path }) ?? '', /^agent-guard:/, path);
    assert.match(guardEdit('Glob', { pattern: '*', path }) ?? '', /^agent-guard:/, path);
  }
  assert.match(guardEdit('Glob', { pattern: `${home}/**/*.txt` }) ?? '', /^agent-guard:/);
  assert.equal(guardEdit('Read', { file_path: join(home, '.config') }), null);
  assert.equal(guardEdit('Grep', { pattern: 'x', path: join(home, 'Projects', 'synthetic') }), null);
  assert.equal(guardEdit('Glob', { pattern: 'scripts/**/*.ts' }), null);
  assert.equal(guardEdit('Glob', { pattern: `${home}/Projects/synthetic/*.ts` }), null);
});

function hook(input: string) {
  return spawnSync(process.execPath, [join(import.meta.dirname, '..', 'agent-guard.ts')], { input, encoding: 'utf8' });
}

test('hook exits 2 with the reason on a block, 0 otherwise, and fails closed on bad input', () => {
  const b = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify' } }));
  assert.equal(b.status, 2);
  assert.match(b.stderr, /^agent-guard:/);
  assert.equal(hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } })).status, 0);
  assert.equal(hook(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'x/personal-denylist.txt', content: '' } })).status, 2);
  assert.equal(hook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x' } })).status, 0);
  assert.equal(hook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x/personal-denylist.txt' } })).status, 2);
  assert.equal(hook(JSON.stringify({ tool_name: 'TodoWrite', tool_input: {} })).status, 0);
  const bad = hook('not json');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /agent-guard: unreadable hook input/);
});

test('gh api: write clusters and DELETE are blocked; graphql queries are reads', () => {
  for (const c of ['gh api -iX POST repos/o/r/issues -if body=x', 'gh api -XDELETE repos/o/r/x', 'gh api x --method DELETE', 'gh api graphql -f query=\'mutation { x }\'', 'gh api graphql -F query=@q.graphql', 'gh api graphql --input q.json']) blocked(c);
  allowed('gh api graphql -f query=\'query { viewer { login } }\'');
  allowed('gh api -i repos/o/r/pulls');
});

test('recursive searches from ~, ~/.config or / are blocked', () => {
  for (const c of ['grep -rn token ~/.config', 'rg token ~', 'find / -name x', 'ls -laR ~', 'tree $HOME', 'cd x && fd y ~/']) blocked(c);
  allowed('grep -rn token scripts');
  allowed('rg token ~/Projects/synthetic');
  allowed('ls -la ~');
});

test('line continuations are joined before checking', () => {
  blocked('gh api repos/o/r/issues \\\n -f body=x');
  blocked('git commit \\\n -n -m x');
});

test('git commit -n is a cluster ending in n, not -m"x", -uno or other commands', () => {
  for (const c of ['git log --grep=commit -n 5', 'git commit -m"lint"', 'git commit -uno -m x', 'git add scripts/owner-ok.ts', 'git config --get core.hooksPath', 'git config get core.hooksPath', 'git config --list']) allowed(c);
  for (const c of ['git commit -an -m x', 'git config core.hooksPath /dev/null', "git -c 'core.hooksPath'=x commit -m y", 'node --no-warnings scripts/owner-ok.ts a b c']) blocked(c);
});

test('a heredoc body is checked on its own, and # comments are not quotes', () => {
  blocked("cat <<'EOF' > n.md\ndon't\nEOF\n# that's it\ngit commit --no-verify -m x");
  blocked('bash <<EOF\ngit commit --no-verify\nEOF');
  blocked("cat <<EOF\nx\n EOF\ndon't\nEOF\ngit commit --no-verify -m 'x'");
  blocked("cat <<\\EOF > a\ndon't\nEOF\ngit commit --no-verify -m 'x'");
  allowed('git commit -m "fix #12 and #13"');
  allowed('echo ok # git commit -n');
});

test('gh by path behind any prefix is blocked', () => {
  blocked('timeout 30 /opt/homebrew/bin/gh pr list');
  blocked('env -u X /opt/homebrew/bin/gh pr list');
  blocked('nice -n 5 /opt/homebrew/bin/gh pr list');
});


test('the hook fails closed (exit 2) when it crashes', () => {
  const r = hook('null');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^agent-guard: failed/);
});

test('regression R01: commit and PR heredocs that only mention guarded phrases pass; a ledger stamp or a gh run fed to a shell does not', () => {
  allowed(`git commit -m "$(cat <<'EOF'\nBlock git commit --no-verify and git commit -n in the guard\nEOF\n)"`);
  allowed("gh pr create --title x -F - <<'EOF'\nThe guard blocks git commit -n and owner-ok stamps; it's a slip guard.\nEOF");
  blocked('cat >> .superpowers/pipeline/x.md <<EOF\nowner-ok design 2026-12-12T00:00:00.000Z x.md "ok"\nEOF');
  blocked('PATH=/opt/homebrew/bin:$PATH bash <<EOF\ngh pr create --title x\nEOF');
  blocked('cat <<-EOF > a\n\tdon\'t\n\tEOF\ngit commit --no-verify -m x');
});

test('regression R02: owner-ok.ts through any runtime or prefix is blocked', () => {
  for (const c of ['timeout 30 node scripts/owner-ok.ts l.md merge "x"', 'env -u X node scripts/owner-ok.ts a b c', 'node --env-file .env scripts/owner-ok.ts a b c',
    'node --import ./x.mjs scripts/owner-ok.ts a b c', 'npx tsx scripts/owner-ok.ts a b c', '/usr/local/bin/node scripts/owner-ok.ts a b c', 'bash -c "node scripts/owner-ok.ts a b c"']) blocked(c);
  allowed('git add scripts/owner-ok.ts');
  allowed('node --test scripts/test/owner-ok.test.ts');
});

test('regression R20: GIT_CONFIG_* overrides are blocked; reading hook settings is not', () => {
  blocked('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x');
  allowed('git config --global --get core.hooksPath');
  allowed('git config --show-origin --get core.hooksPath');
  blocked('git config --global core.hooksPath /dev/null');
});

test('gh api: -X=PUT is a write; an explicit GET with fields is a read; graphql must be the endpoint', () => {
  blocked('gh api -X=PUT repos/o/r/pulls/1/merge');
  blocked('gh api -X=DELETE repos/o/r/git/refs/tags/v1');
  blocked('gh api repos/o/r/issues -f body=x graphql');
  allowed("echo mutation && gh api graphql -f query='query{ a }'");
  allowed('gh api -X GET search/issues -f q=x');
  allowed('gh api --paginate graphql -f query={a}');
});

test('looking at gh by path, and searches for a / pattern, are not runs or list reads', () => {
  for (const c of ['ls -l ~/.local/bin/gh', 'ls ~/.config/gh', 'readlink ~/.local/bin/gh', 'rg /Users/synthetic docs', 'grep -rn "/" server', "git grep '/'", 'grep -rn "GH_CHECKED_REAL=" scripts', 'grep -rn -e x ~/Projects/synthetic']) allowed(c);
  blocked('grep -rn -e x ~/.config');
});

test('searches by absolute tool path and globs that reach the lists are blocked', () => {
  for (const c of ['/usr/bin/grep -rn token ~/.config', 'grep -rn token ~/.conf*', 'cat ~/.config/h*/p*list.txt', 'rg x $HOME/.c*']) blocked(c);
  allowed('cat ~/Projects/*.md');
});

test('gh is resolved only when the command runs gh', () => {
  assert.equal(guard('git status', () => { throw new Error('resolved'); }, W), null);
});

test('everyday commands stay allowed', () => {
  for (const c of [
    'git status', 'git diff --stat', 'git log --oneline -5', 'git add -A', 'git commit -m "Fix a thing"', 'git push -u origin feat/x', 'git fetch --prune',
    'git worktree list', 'git config --get user.name', 'npm run check', 'source ~/.nvm/nvm.sh && nvm use default && npm run check', 'npm run fixtures',
    'node --test scripts/test/pipeline.test.ts', 'node scripts/pipeline-check.ts ledger .superpowers/pipeline/x.md', 'node scripts/review-tokens.ts .superpowers/pipeline/x',
    'shellcheck .githooks/* scripts/*.sh', 'cd app-ios && xcodegen generate', 'cd app-ios/HermesKit && swift test', 'bash scripts/check-ios.sh',
    'ls -la', 'cat package.json', 'grep -rn foo scripts', 'rg foo server', 'find scripts -name "*.ts"', 'ls -l ~/.local/bin/gh', 'command -v gh',
    'gh pr view 3', 'gh pr checks 3 --watch', 'gh pr create --title x --body-file /tmp/b.md', 'gh api repos/o/r/pulls/3', 'gh run list',
    `git commit -m "$(cat <<'EOF'\nSynthetic subject\nEOF\n)"`, 'HERMES_DEPLOY_HOST=synthetic-host scripts/deploy.sh',
  ]) allowed(c);
});
