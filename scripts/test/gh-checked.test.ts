import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messageArgs, namesHermes } from '../gh-checked.ts';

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

test('subcommand is found past -R/--repo and other leading flags', () => {
  assert.deepEqual(messageArgs(['pr', '-R', 'o/r', 'create', '--title', 'T']), { ...none, inline: ['T'] });
  assert.deepEqual(messageArgs(['pr', '--repo=o/r', 'create', '-b', 'B']), { ...none, inline: ['B'] });
  assert.deepEqual(messageArgs(['issue', '-Ro/r', 'comment', '1', '-b', 'B']), { ...none, inline: ['B'] });
  assert.deepEqual(messageArgs(['release', '--repo', 'o/r', 'create', 'v1', '-n', 'N']), { ...none, inline: ['N'] });
});

test('short-flag clusters: the first text letter takes the rest or the next arg', () => {
  assert.deepEqual(messageArgs(['pr', 'create', '-dt', 'T']), { ...none, inline: ['T'] });
  assert.deepEqual(messageArgs(['pr', 'review', '3', '-cb', 'B']), { ...none, inline: ['B'] });
  assert.deepEqual(messageArgs(['pr', 'create', '-dtT2', '-dF=-']), { ...none, inline: ['T2'], stdin: true });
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

function cli(t: { after: (f: () => void) => void }, args: string[], input = '', extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-checked-'));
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
  assert.equal(r.stdout, `pr\0comment\x001\0--body-file=${r.stdinFile}\0`);
  assert.equal(readFileSync(r.stdinFile, 'utf8'), 'clean body\n');
});

test('CLI fails closed without a denylist, but only when there is text to check', () => {
  const env = { ...process.env, HERMES_DENYLIST: join(tmpdir(), 'no-such-denylist-xyz.txt') };
  const run = (a: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'gh-checked.ts'), ...a], { env, encoding: 'utf8' });
  assert.equal(run(['pr', 'create', '--title', 'x']).status, 1);
  assert.equal(run(['pr', 'view', '3']).status, 0);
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
