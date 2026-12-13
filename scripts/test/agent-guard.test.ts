import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { guard, guardEdit } from '../agent-guard.ts';

const W = '/home/synthetic/.local/bin/gh';
const g = (c: string, ghPath: string | null = W) => guard(c, ghPath, W);
const blocked = (c: string, ghPath?: string | null) => assert.match(g(c, ghPath) ?? 'allowed', /^agent-guard:/, c);
const allowed = (c: string) => assert.equal(g(c), null, c);

test('blocks --no-verify', () => blocked('git commit --no-verify -m x'));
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
  const bad = hook('not json');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /agent-guard: unreadable hook input/);
});
