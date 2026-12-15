import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command, mergePr, messageArgs, namesHermes, refusal } from '../gh-checked.ts';

test('messageArgs finds title/body/notes in long, short and = forms', () => {
  assert.deepEqual(messageArgs(['pr', 'create', '--title', 'a', '-b', 'b', '--body-file=f1', '-Ff2', '--base', 'main']), {
    inline: ['a', 'b'], files: ['f1', 'f2'], stdin: false,
  });
  assert.deepEqual(messageArgs(['release', 'create', 'v1', '-t=a', '--notes=n', '-nm', '--notes-file', 'f']), {
    inline: ['a', 'n', 'm'], files: ['f'], stdin: false,
  });
  assert.deepEqual(messageArgs(['issue', 'comment', '3', '-b', 'x', '--', '--title', 'y']), { inline: ['x'], files: [], stdin: false });
});

test('--body-file - marks stdin', () => {
  assert.deepEqual(messageArgs(['pr', 'comment', '1', '--body-file', '-']), { inline: [], files: [], stdin: true });
  assert.deepEqual(messageArgs(['release', 'edit', 'v1', '-F=-']), { inline: [], files: [], stdin: true });
});

test('non-text subcommands return nothing', () => {
  for (const a of [['pr', 'view', '--title', 'x'], ['api', 'repos', '-f', 'body=x'], ['issue', 'list', '-b', 'x'], []]) {
    assert.deepEqual(messageArgs(a), { inline: [], files: [], stdin: false });
  }
});

const none = { inline: [], files: [], stdin: false };
// refused by a message or a throw (an unknown short flag); main reports both and exits 1
const refused = (a: string[]) => { try { return refusal(a); } catch (e) { return (e as Error).message; } };

test('subcommand is found past -R/--repo and other leading flags', () => {
  assert.deepEqual(messageArgs(['pr', '-R', 'o/r', 'create', '--title', 'T']), { ...none, inline: ['T'] });
  assert.deepEqual(messageArgs(['pr', '--repo=o/r', 'create', '-b', 'B']), { ...none, inline: ['B'] });
  assert.deepEqual(messageArgs(['issue', '-Ro/r', 'comment', '1', '-b', 'B']), { ...none, inline: ['B'] });
  assert.deepEqual(messageArgs(['release', '--repo', 'o/r', 'create', 'v1', '-n', 'N']), { ...none, inline: ['N'] });
});

test('short-flag clusters are walked letter by letter: bools are skipped, a text letter is scanned, any other letter takes the rest (A4-17)', () => {
  assert.deepEqual(messageArgs(['pr', 'create', '-tT2', '-F=-']), { ...none, inline: ['T2'], stdin: true });
  for (const [a, v] of [[['pr', 'create', '-dt', 'T'], 'T'], [['pr', 'create', '-dwtT'], 'T'], [['pr', 'review', '3', '-cb', 'B'], 'B'], [['pr', 'merge', '3', '-dst=S'], 'S'],
    [['pr', 'create', '-Bweb', '--body', 'X'], 'X'], [['pr', 'create', '-Hfix/cost', '-t', 'X'], 'X'], [['pr', 'create', '-Rsynthetic/Hermes-Finance', '-t', 'X'], 'X'], [['pr', 'create', '-rfrontend', '-tX'], 'X']] as const) {
    assert.deepEqual(messageArgs([...a]), { ...none, inline: [v] }, a.join(' '));
  }
  assert.equal(refusal(['pr', 'create', '-rfrontend']), null);
});

test('an empty = value is the value; it does not take the next arg', () => {
  assert.deepEqual(messageArgs(['pr', 'create', '--body=', '--title', 'X']), { ...none, inline: ['', 'X'] });
  assert.deepEqual(messageArgs(['pr', 'create', '-b=', '-t', 'X']), { ...none, inline: ['', 'X'] });
});

test('gh\'s built-in new aliases are read as create', () => {
  assert.equal(command(['pr', 'new']), 'pr create');
  assert.deepEqual(messageArgs(['issue', 'new', '-t', 'X']), { ...none, inline: ['X'] });
  assert.match(refusal(['gist', 'new', 'f']) ?? '', /gist create\/edit is not allowed/);
});

test('refusal: api writes (graphql queries pass), aliases, extensions', () => {
  for (const a of [['api', '-iX', 'POST', 'repos/o/r/issues'], ['api', 'x', '-if', 'body=x'], ['api', 'x', '--method=DELETE'], ['api', 'x', '-XPUT'], ['api', 'graphql', '-f', 'query=mutation{x}'], ['api', 'graphql', '-F', 'query=@q'], ['alias', 'set', 'x', 'y'], ['ext', 'install', 'o/r']]) {
    assert.ok(refusal(a), a.join(' '));
  }
  assert.equal(refusal(['api', 'graphql', '-f', 'query=query{viewer{login}}']), null);
  assert.equal(refusal(['api', 'repos/o/r/pulls', '-X', 'GET']), null);
});

test('default-deny in a checkout: scanned and read-only commands run, other writes are refused', () => {
  for (const a of [['pr', 'view', '3'], ['issue', 'list'], ['pr', 'checks', '3'], ['run', 'watch', '9'], ['auth', 'status'], ['pr', 'checkout', '3'], ['repo', 'clone', 'o/r'], ['search', 'prs', 'x'], ['browse'], ['pr', 'create', '-t', 'x'], ['release', 'delete', '--help'], []]) {
    assert.equal(refusal(a), null, a.join(' '));
  }
  for (const a of [['release', 'delete', 'v1'], ['repo', 'delete', 'o/r'], ['issue', 'develop', '3', '--name', 'x'], ['release', 'upload', 'v1', 'f'], ['workflow', 'run', 'x']]) {
    assert.equal(refusal(a), 'gh-checked: not allowed in this checkout; the owner runs it with /opt/homebrew/bin/gh', a.join(' '));
  }
  // outside a checkout the checker runs only for Hermes-naming args, under the same rules
  assert.equal(refusal(['issue', 'develop', '1', '-R', 'synthetic/hermes-finance', '--name', 'x']), 'gh-checked: not allowed in this checkout; the owner runs it with /opt/homebrew/bin/gh');
});

test('mergePr reads exactly one PR number or URL past text flag values', () => {
  assert.equal(mergePr(['pr', 'merge', '118', '--squash', '-t', '5']), 118);
  assert.equal(mergePr(['pr', 'merge', 'https://github.com/synthetic/hermes-finance/pull/119']), 119);
  assert.equal(mergePr(['pr', 'merge', '--squash']), null);
  assert.equal(mergePr(['pr', 'merge', 'feat/x']), null);
});

test('pr merge refuses a custom subject, also inside a short-flag cluster', () => {
  for (const a of [['--subject', 'S'], ['--subject=S'], ['-t', 'S'], ['-dst=S'], ['-stS']]) assert.equal(refusal(['pr', 'merge', '3', ...a]), 'gh-checked: merge with gh\'s default subject; deploy and tag find PRs by it', a.join(' '));
  for (const a of [['--squash', '--body', 'B'], ['-bt'], ['-sb', 't']]) assert.equal(refusal(['pr', 'merge', '3', ...a]), null, a.join(' '));
});

test('merge, close, reopen, repo edit and label text is checked', () => {
  assert.deepEqual(messageArgs(['pr', 'merge', '3', '-t', 'S', '--body=B', '-F', 'f']), { inline: ['S', 'B'], files: ['f'], stdin: false });
  for (const c of [['pr', 'close'], ['pr', 'reopen'], ['issue', 'close'], ['issue', 'reopen']]) {
    assert.deepEqual(messageArgs([...c, '3', '-c', 'C', '--comment=D']), { ...none, inline: ['C', 'D'] }, c.join(' '));
  }
  assert.deepEqual(messageArgs(['repo', 'edit', '-d', 'D', '--homepage', 'H']), { ...none, inline: ['D', 'H'] });
  assert.deepEqual(messageArgs(['label', 'create', 'x', '-d', 'D']), { ...none, inline: ['x', 'D'] });
  assert.deepEqual(messageArgs(['label', 'edit', 'x', '--description', 'D']), { ...none, inline: ['x', 'D'] });
  assert.deepEqual(messageArgs(['label', '-R', 'o/r', 'create', 'L', '-c', 'fff']), { ...none, inline: ['L'] });
  assert.deepEqual(messageArgs(['label', 'edit', 'L', '--name', 'M', '-nN']), { ...none, inline: ['L', 'M', 'N'] });
  assert.deepEqual(messageArgs(['pr', 'create', '-d', 'x']), none);
});

test('namesHermes reads -R/--repo and GH_REPO', () => {
  assert.equal(namesHermes(['pr', '-R', 'synthetic/hermes-finance', 'create']), true);
  assert.equal(namesHermes(['pr', 'create', '--repo=https://github.com/synthetic/Hermes-Finance.git']), true);
  assert.equal(namesHermes(['pr', 'view', '-Rsynthetic/hermes-finance']), true);
  assert.equal(namesHermes(['pr', 'view'], 'synthetic/hermes-finance'), true);
  assert.equal(namesHermes(['pr', 'create', '-R', 'synthetic/other', '--title', 'hermes-finance']), false);
  assert.equal(namesHermes(['pr', 'view', '-R', 'synthetic/hermes-finance-old']), false);
  assert.equal(namesHermes(['pr', 'comment', 'https://github.com/synthetic/hermes-finance/pull/3', '-b', 'X']), true);
  assert.equal(namesHermes(['repo', 'edit', 'synthetic/hermes-finance', '-d', 'X']), true);
});

function cli(t: { after: (f: () => void) => void }, args: string[], input = '', extra: Record<string, string> = {}, setup?: (d: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-checked-'));
  setup?.(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'deny.txt'), 'Zorblax Bank\nQuentin Example\n');
  writeFileSync(join(dir, 'body.md'), 'paid Quentin Example\n');
  const stdinFile = join(dir, 'stdin');
  const env = { ...process.env, HERMES_DENYLIST: join(dir, 'deny.txt'), HERMES_ALLOWLIST: join(dir, 'none'), GH_CHECKED_STDIN: stdinFile };
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'gh-checked.ts'), ...args], { cwd: dir, env: { ...env, ...extra }, input, encoding: 'utf8' });
  return { ...r, stdinFile };
}

test('CLI passes clean text and prints the args NUL-separated', (t) => {
  const r = cli(t, ['pr', 'create', '--title', 'clean', '--body', 'fine']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'pr\0create\0--title\0clean\0--body\0fine\0');
});

test('CLI refuses a finding in inline text, a body file or stdin', (t) => {
  assert.equal(cli(t, ['pr', 'create', '--title', 'Zorblax Bank fix']).status, 1);
  const f = cli(t, ['pr', 'create', '-F', 'body.md']);
  assert.equal(f.status, 1);
  assert.match(f.stderr, /personal data/);
  assert.equal(f.stdout, '');
  assert.equal(cli(t, ['release', 'create', 'v1', '--notes-file', '-'], 'about zorblax bank\n').status, 1);
});

test('CLI replaces a clean stdin body with a file holding the same text', (t) => {
  const r = cli(t, ['pr', 'comment', '1', '--body-file=-'], 'clean body\n');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `pr\0comment\x001\0--body-file=${r.stdinFile}.0\0`);
  assert.equal(readFileSync(`${r.stdinFile}.0`, 'utf8'), 'clean body\n');
});

test('CLI sends a checked copy of a body file, and names the file in a finding', (t) => {
  const r = cli(t, ['pr', 'create', '-F', 'clean.md'], '', {}, (d) => writeFileSync(join(d, 'clean.md'), 'fine\n'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `pr\0create\0-F\0${r.stdinFile}.0\0`);
  assert.equal(readFileSync(`${r.stdinFile}.0`, 'utf8'), 'fine\n');
  assert.match(cli(t, ['pr', 'create', '-F', 'body.md']).stderr, /^body\.md:1: personal data/m);
});

test('CLI adds --verify-tag to release create', (t) => {
  const r = cli(t, ['release', 'create', 'v1.0.0', '-n', 'ok']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'release\0create\0--verify-tag\0v1.0.0\0-n\0ok\0');
  // always inserted: text that only looks like the flag does not stop it
  assert.equal(cli(t, ['release', 'create', 'v1.0.0', '--notes=--verify-tag']).stdout, 'release\0create\0--verify-tag\0v1.0.0\0--notes=--verify-tag\0');
});

test('CLI fails closed without a denylist, but only when there is text to check', () => {
  const env = { ...process.env, HERMES_DENYLIST: join(tmpdir(), 'no-such-denylist-xyz.txt'), HERMES_ALLOWLIST: join(tmpdir(), 'no-such-allowlist-xyz.txt') };
  const run = (a: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'gh-checked.ts'), ...a], { env, encoding: 'utf8' });
  assert.equal(run(['pr', 'create', '--title', 'x']).status, 1);
  assert.equal(run(['pr', 'view', '3']).status, 0);
});

test('CLI names an unreadable denylist as unreadable, not missing', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'gh-locked-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, 'deny.txt'), 'x');
  chmodSync(join(d, 'deny.txt'), 0o000);
  const r = cli(t, ['pr', 'create', '--title', 'x'], '', { HERMES_DENYLIST: join(d, 'deny.txt') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /denylist not found or not readable at /);
});

test('CLI refuses gist create/edit inside a checkout', (t) => {
  const r = cli(t, ['gist', 'create', 'body.md']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^personal-data check:/);
  assert.equal(cli(t, ['gist', 'list']).status, 0);
});

test('CLI outside a checkout checks only when the repo is Hermes', (t) => {
  const out = { GH_CHECKED_OUTSIDE: '1', GH_REPO: '' };
  assert.equal(cli(t, ['pr', 'create', '-R', 'synthetic/other', '--title', 'Zorblax Bank'], '', out).status, 0);
  assert.equal(cli(t, ['pr', 'create', '-R', 'synthetic/hermes-finance', '--title', 'Zorblax Bank'], '', out).status, 1);
  assert.equal(cli(t, ['pr', 'create', '--title', 'Zorblax Bank'], '', { ...out, GH_REPO: 'synthetic/hermes-finance' }).status, 1);
  assert.equal(cli(t, ['gist', 'create', 'body.md'], '', out).status, 0);
});

// a stub gh that answers the merge gate's evidence calls
const STUB_GH = `#!/bin/sh
echo "$*" >> "$(dirname "$0")/gh.log"
case "$*" in
  *checks*) echo '[{"name":"personal-data","bucket":"pass","event":"pull_request_target"}]' ;;
  api*) echo server/a.ts ;;
  *) echo '{"state":"OPEN","headRefOid":"${'1'.repeat(40)}"}' ;;
esac
`;

test('CLI pr merge needs the ledger through device and the owner merge stamp', (t) => {
  const setup = (stamped: boolean) => (d: string) => {
    execFileSync('git', ['init', '-q', d]);
    writeFileSync(join(d, 'gh'), STUB_GH);
    chmodSync(join(d, 'gh'), 0o755);
    const ledgers = join(d, '.superpowers', 'pipeline');
    mkdirSync(join(ledgers, 'l'), { recursive: true });
    const seat = [{ type: 'item.completed', item: { type: 'agent_message', text: 'no findings' } }, { type: 'turn.completed' }].map((e) => JSON.stringify(e)).join('\n');
    writeFileSync(join(ledgers, 'l', 'astra.jsonl'), seat);
    const hash = createHash('sha256').update(seat).digest('hex');
    const at = '2026-12-12T18:00:00.000Z';
    const head = '1'.repeat(40);
    const stamp = (s: string, note = 'ok') => `owner-ok ${s} ${at} l.md${['device', 'merge'].includes(s) ? ` head=${head}` : ''} "${note}"`;
    writeFileSync(join(ledgers, 'l.md'), ['kind: feature', 'release: 2.6.0', 'pr: 140', '- [x] design: d', '- [x] plan: p', '- [x] build: b', '- [x] gates: g',
      `- [-] review: astra=${hash}`, `- [x] fixes: open=0 head=${head}`, '- [x] pr: p', '- [x] ci: c', `- [x] device: head=${head}`, '- [ ] merge:', '- [ ] records:',
      stamp('design'), stamp('waive-review', 'seats=astra'), stamp('device'), ...(stamped ? [stamp('merge')] : [])].join('\n'));
  };
  const merge = (stamped: boolean) => {
    const d = mkdtempSync(join(tmpdir(), 'gh-merge-'));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    setup(stamped)(d);
    writeFileSync(join(d, 'deny.txt'), 'Zorblax Bank\n');
    const env = { ...process.env, HERMES_DENYLIST: join(d, 'deny.txt'), HERMES_ALLOWLIST: join(d, 'none'), GH_CHECKED_STDIN: join(d, 'stdin'), GH_CHECKED_REAL: join(d, 'gh') };
    return spawnSync(process.execPath, [join(import.meta.dirname, '..', 'gh-checked.ts'), 'pr', 'merge', '140', '--squash'], { cwd: d, env, encoding: 'utf8' });
  };
  const refused = merge(false);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /merge needs owner-ok/);
  const good = merge(true);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, `pr\0merge\x00140\0--squash\0--match-head-commit\0${'1'.repeat(40)}\0`);
  assert.equal(cli(t, ['pr', 'merge', '--squash']).status, 1);
});

// gh-checked.sh end to end, with a stub gh in place of the real one
// a copy of gh-checked.sh whose hardcoded real gh is a stub; gh-checked.ts beside it is a link to the real one
function wrapper(t: { after: (f: () => void) => void }, args: string[], cwd: string, input = '', env: Record<string, string> = {}) {
  const d = mkdtempSync(join(tmpdir(), 'gh-sh-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, 'gh'), '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n[ -t 0 ] || cat\n');
  chmodSync(join(d, 'gh'), 0o755);
  const sh = readFileSync(join(import.meta.dirname, '..', 'gh-checked.sh'), 'utf8');
  assert.match(sh, /^real=\/opt\/homebrew\/bin\/gh$/m);
  writeFileSync(join(d, 'gh-checked.sh'), sh.replace(/^real=.*$/m, `real=${join(d, 'gh')}`));
  symlinkSync(join(import.meta.dirname, '..', 'gh-checked.ts'), join(d, 'gh-checked.ts'));
  writeFileSync(join(d, 'deny.txt'), 'Zorblax Bank\n');
  const e = { ...process.env, HERMES_DENYLIST: join(d, 'deny.txt'), HERMES_ALLOWLIST: join(d, 'none'), GH_REPO: '', ...env };
  return spawnSync('bash', [join(d, 'gh-checked.sh'), ...args], { cwd, env: e, input, encoding: 'utf8' });
}

test('gh-checked.sh in this checkout passes checked args through and refuses findings', (t) => {
  const repoRoot = join(import.meta.dirname, '..', '..');
  const ok = wrapper(t, ['pr', 'create', '--title', 'two words', '--body', ''], repoRoot);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '[pr][create][--title][two words][--body][]');
  const bad = wrapper(t, ['pr', 'create', '--title', 'Zorblax Bank'], repoRoot);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(wrapper(t, ['repo', 'delete', 'x'], repoRoot).stderr, /not allowed in this checkout/);
  const piped = wrapper(t, ['pr', 'comment', '1', '-F', '-'], repoRoot, 'clean body\n');
  assert.equal(piped.status, 0, piped.stderr);
  assert.match(piped.stdout, /^\[pr\]\[comment\]\[1\]\[-F\]\[[^\]]+\/stdin\.0\]$/);
});

test('gh-checked.sh outside a checkout runs gh directly unless the args name Hermes', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'gh-out-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  assert.equal(wrapper(t, ['repo', 'delete', 'synthetic/other'], out).stdout, '[repo][delete][synthetic/other]');
  assert.equal(wrapper(t, ['issue', 'create', '-R', 'synthetic/hermes-finance', '-t', 'Zorblax Bank'], out).status, 1);
});

test('gh-checked.sh ignores a GH_CHECKED_REAL from the caller', (t) => {
  const repoRoot = join(import.meta.dirname, '..', '..');
  const r = wrapper(t, ['pr', 'view', '3'], repoRoot, '', { GH_CHECKED_REAL: '/bin/false' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '[pr][view][3]');
});

test('refusal: every gh api write is refused; only a standalone GET or a graphql query reads', () => {
  for (const a of [['api', '-X=PUT', 'repos/o/r/pulls/1/merge'], ['api', '-X=DELETE', 'repos/o/r/git/refs/tags/v1'], ['api', '-X', 'GET', 'search/issues', '-f', 'q=x'],
    ['api', 'repos/o/r/issues', '-f', 'title=x', '-tXGET'], ['api', 'repos/o/r/labels', '-f', '-X=GET'], ['api', 'repos/o/r/labels', '-fX=GET'], ['api', 'x', '--template', '-XGET', '-f', 'a=b'],
    ['api', 'x', '-q', '--method=GET', '--raw-field', 'a=b'], ['api', 'x', '--input', 'f.json'], ['api', 'x', '-iX', 'POST'], ['api', 'x', '--field', 'a=b'],
    ['api', 'graphql', '-f', 'query=mutation{a}'], ['api', 'graphql', '-F', 'query=@q.graphql'], ['api', 'graphql', '-f', 'query={a}', '--input', 'q.json']]) assert.ok(refusal(a), a.join(' '));
  for (const a of [['api', 'repos/o/r/pulls/3'], ['api', '-X', 'GET', 'search/issues'], ['api', '--method=GET', 'x'], ['api', '--paginate', 'graphql', '-f', 'query={a}'],
    ['api', '-H', 'Accept: x', 'graphql', '-F', 'query={viewer{login}}'], ['api', 'x', '-q', '.[] | .name']]) assert.equal(refusal(a), null, a.join(' '));
  assert.equal(command(['pr', '--draft', 'create']), 'pr create');
});

test('a value that only starts with - (a bullet) is text; a flag-shaped one is refused; -- with checked text is refused', () => {
  assert.deepEqual(messageArgs(['pr', 'create', '--body', '- one\n- two']), { ...none, inline: ['- one\n- two'] });
  assert.throws(() => messageArgs(['pr', 'create', '-t', '--body', 'S']), /=value/);
  for (const a of [['pr', 'create', '-l', '--', '--body', 'S'], ['release', 'create', 'v1.0.0', '--', '-hermes.db#x'], ['pr', 'review', '3', '-ce'], ['pr', 'review', '3', '-ae'], ['pr', 'review', '3', '-re']]) assert.ok(refused(a), a.join(' '));
  assert.equal(refusal(['search', 'code', '--', '--verify-tag=false']), null);
});

test('help skips default-deny only as the last arg after plain words', () => {
  for (const a of [['repo', 'create', 'x', '-h', 'http://a'], ['workflow', 'run', 'deploy.yml', '--ref', '-h'], ['release', 'delete', 'v1', '--', '-h']]) assert.ok(refusal(a), a.join(' '));
  assert.equal(refusal(['repo', 'create', '--help']), null);
});

test('CLI: gh pr merge --help passes without the merge gate', (t) => {
  const r = cli(t, ['pr', 'merge', '--help']);
  assert.equal(r.status, 0, r.stderr);
});

test('read commands are gh\'s own groups only; gh status reads', () => {
  assert.ok(refusal(['foo', 'list']));
  assert.equal(refusal(['status']), null);
});

test('mergePr: flag values are not the PR; only a hermes-finance PR URL', () => {
  assert.equal(mergePr(['pr', 'merge', '118', '--match-head-commit', 'abc']), 118);
  assert.equal(mergePr(['pr', 'merge', '118', '-R', 'synthetic/hermes-finance']), 118);
  assert.equal(mergePr(['pr', 'merge', '--author-email', '118']), null);
  assert.equal(mergePr(['pr', 'merge', '-A', '118', '--squash']), null);
  assert.equal(mergePr(['pr', 'merge', 'feature/pull/118']), null);
  assert.equal(mergePr(['pr', 'merge', 'https://github.com/evil/x/pull/118']), null);
  assert.deepEqual(messageArgs(['pr', 'merge', '1', '--author-email=x']), { ...none, inline: ['x'] });
});

test('release: --verify-tag=… is refused; release edit --tag and release assets are refused', () => {
  for (const a of [['release', 'create', 'v9.9.9', '--verify-tag=false'], ['release', 'edit', 'v1', '--tag', 'v9.9.9'], ['release', 'edit', 'v1', '--tag=v9.9.9'], ['release', 'create', 'v1', 'hermes.db#label']]) assert.ok(refusal(a), a.join(' '));
  assert.equal(refusal(['release', 'create', 'v1', '--target', 'main', '-n', 'x']), null);
});

test('repo edit --add-topic is checked; --attach, --recover and --editor are refused', () => {
  assert.deepEqual(messageArgs(['repo', 'edit', '--add-topic', 'T']), { ...none, inline: ['T'] });
  for (const a of [['pr', 'create', '--attach', 'f#alt'], ['pr', 'create', '--recover', 'x'], ['issue', 'create', '-e'], ['pr', 'create', '-de'], ['pr', 'review', '3', '--editor']]) assert.ok(refusal(a), a.join(' '));
});

test('a separately written text value that starts with - is refused', () => {
  assert.throws(() => messageArgs(['pr', 'create', '-l', '-t', '--body', 'S']), /=value/);
  assert.deepEqual(messageArgs(['pr', 'comment', '1', '-F', '-']), { ...none, stdin: true });
});

test('CLI: a term wrapped across lines of a body is refused; docs/ paths are not a gh rule', (t) => {
  const wrapped = cli(t, ['pr', 'comment', '1', '-F', '-'], 'about Zorblax\nBank today\n');
  assert.equal(wrapped.status, 1);
  assert.match(wrapped.stderr, /^gh stdin:2: personal data/m);
  const docs = cli(t, ['pr', 'create', '-F', 'docs/notes.md'], '', {}, (d) => { mkdirSync(join(d, 'docs')); writeFileSync(join(d, 'docs', 'notes.md'), 'fine\n'); });
  assert.equal(docs.status, 0, docs.stderr);
});

test('CLI pr merge refuses a --match-head-commit other than the PR head', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'gh-mhc-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, 'gh'), STUB_GH);
  chmodSync(join(d, 'gh'), 0o755);
  const env = { ...process.env, HERMES_DENYLIST: join(d, 'none'), HERMES_ALLOWLIST: join(d, 'none'), GH_CHECKED_STDIN: join(d, 'stdin'), GH_CHECKED_REAL: join(d, 'gh') };
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'gh-checked.ts'), 'pr', 'merge', '140', '--match-head-commit', 'abc'], { cwd: d, env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /differs from the PR head/);
});

test('CLI refuses a one-word CamelCase term glued into a PR title', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'gh-camel-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, 'deny.txt'), 'ZorblaxBank\n');
  const r = cli(t, ['pr', 'create', '--title', 'fix zorblaxbankRate'], '', { HERMES_DENYLIST: join(d, 'deny.txt') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /personal data/);
});

test('graphql queries with variables, header flags with X and -i read; editor flags skip text values', () => {
  for (const a of [['api', 'graphql', '-f', 'query=query($n:Int!){a(n:$n)}', '-F', 'n=3'], ['api', 'graphql', '--raw-field', 'query={a}'], ['api', '-HX-GitHub-Api-Version:2022-11-28', 'repos/o/r'],
    ['api', '-H', 'X-Y: 1', 'repos/o/r'], ['api', '-i', 'graphql', '-f', 'query={a}'], ['pr', 'create', '--body', '-performance fix'], ['pr', 'create', '-rdevops'], ['pr', 'create', '-pengineering']]) assert.equal(refusal(a), null, a.join(' '));
  for (const a of [['api', 'graphql', '-f', 'query=mutation{a}', '-F', 'n=3'], ['api', '-HX-Y:1', '-X', 'POST', 'x'], ['pr', 'create', '-de'], ['pr', 'review', '3', '-re']]) assert.ok(refused(a), a.join(' '));
});

test('U11: a short cluster ending in a value letter takes graphql as its value, so fields are writes', () => {
  for (const a of [['api', '-iH', 'graphql', 'repos/o/r/issues', '-f', 'title=x'], ['api', '-iq', 'graphql', 'repos/o/r/issues', '-f', 'title=x']]) assert.ok(refusal(a), a.join(' '));
});

test('U12: an X inside a header or field value is no method', () => {
  for (const a of [['api', '-iHX-GitHub-Api-Version:2022-11-28', 'repos/o/r'], ['api', 'graphql', '-f', 'query=q', '-FmaxX=10']]) assert.equal(refusal(a), null, a.join(' '));
  for (const a of [['api', '-iXPOST', 'x'], ['api', '-iX', 'DELETE', 'x'], ['api', '-iX=PUT', 'x'], ['api', 'x', '-iF', 'a=b']]) assert.ok(refusal(a), a.join(' '));
});

test('U13: auth token reads, so a GH_TOKEN=$(gh auth token --user x) prefix works', () => {
  assert.equal(refusal(['auth', 'token', '--user', 'x']), null);
  assert.ok(refusal(['auth', 'login']));
});

test('A4-17 fail closed: a letter that is no known flag of the command is refused, not guessed', () => {
  for (const a of [['pr', 'create', '-Zt', 'SECRET'], ['pr', 'create', '-dZt', 'SECRET']]) {
    assert.throws(() => messageArgs(a), /^Error: gh-checked: unknown short flag -Z in -.*Zt; write flags separately$/, a.join(' '));
    assert.throws(() => refusal(a), /unknown short flag -Z/, a.join(' '));
  }
  assert.deepEqual(messageArgs(['pr', 'create', '-rfrontend', '-t', 'x']), { ...none, inline: ['x'] });
  assert.deepEqual(messageArgs(['pr', 'create', '-dtX']), { ...none, inline: ['X'] });
  assert.equal(refusal(['pr', 'create', '-h']), null);
});

test('V13: a long value flag (--template, --jq, --hostname) takes the next arg, so a field after it is a write', () => {
  for (const a of [['api', 'repos/o/r/labels', '--template', '-q', '-f', 'name=x'], ['api', 'repos/o/r/labels', '--jq', '-t', '-f', 'name=x'], ['api', 'repos/o/r/labels', '--hostname', '-H', '-f', 'name=x']]) assert.ok(refusal(a), a.join(' '));
});

test('V14: a bool letter with an explicit value (-d=false) is no value letter', () => {
  for (const a of [['pr', 'create', '-d=false', '-t', 'x'], ['pr', 'merge', '118', '-s', '-d=false']]) assert.equal(refusal(a), null, a.join(' '));
  assert.deepEqual(messageArgs(['pr', 'create', '-d=false', '-t', 'x']), { ...none, inline: ['x'] });
});

test('V15: a cluster ending in a value letter (-sR, -dR, -fc) takes the next arg', () => {
  assert.equal(mergePr(['pr', 'merge', '118', '-sR', 'o/hermes-finance']), 118);
  assert.equal(refusal(['release', 'create', 'v1', '-dR', 'o/r', '-n', 'x']), null);
  assert.deepEqual(messageArgs(['label', 'create', 'x', '-fc', 'fff']), { ...none, inline: ['x'] });
});

test('V16: --allow-escape-sequences is a bool, so graphql stays the command word', () => {
  assert.equal(refusal(['api', '--allow-escape-sequences', 'graphql', '-f', 'query={a}']), null);
});

test('V13 fail closed: an unknown gh api long flag is refused; every flag from gh api --help parses', () => {
  assert.throws(() => refusal(['api', '--newbool', '-f', 'body=x', 'repos/o/r/issues']), /^Error: gh-checked: unknown flag --newbool for gh api; write it as --newbool=value or check gh-checked$/);
  for (const b of ['--allow-escape-sequences', '--include', '--paginate', '--silent', '--slurp', '--verbose']) {
    assert.equal(refusal(['api', b, 'repos/o/r/pulls/3']), null, b);
    assert.ok(refusal(['api', 'repos/o/r/labels', b, '-f', 'name=x']), b);
  }
  for (const v of ['--cache', '--header', '--hostname', '--jq', '--method', '--preview', '--template']) assert.equal(refusal(['api', 'repos/o/r/pulls/3', v, v === '--method' ? 'GET' : '-f']), null, v);
  for (const v of ['--field', '--raw-field', '--input']) assert.ok(refusal(['api', 'repos/o/r/labels', v, 'name=x']), v);
  assert.equal(refusal(['api', '--help']), null);
});
