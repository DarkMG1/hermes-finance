import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { findPersonalData, parseDenylist } from '../check-personal-data.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('CI containers are pinned by digest', () => {
  const workflow = read('.github/workflows/ci.yml');
  const images = [...workflow.matchAll(/(?:container:\s*|\/work\s+)((?:ghcr\.io\/realm\/swiftlint|public\.ecr\.aws\/docker\/library\/swift):[^\s]+)/g)].map((m) => m[1]);
  assert.equal(images.length, 2);
  for (const image of images) assert.match(image!, /@sha256:[a-f0-9]{64}$/);
});

test('hooks and CI scan lockfile contents through stdin to bypass inherited path exclusions', () => {
  assert.match(read('.githooks/pre-commit'), /git show :package-lock\.json/);
  assert.match(read('.githooks/pre-commit'), /gitleaks stdin --no-banner --redact/);
  assert.match(read('.github/workflows/ci.yml'), /gitleaks stdin --no-banner --redact < package-lock\.json/);
});

test('the current lockfile passes the personal-data rules', () => {
  const denylist = process.env['HERMES_DENYLIST'] ?? join(homedir(), '.config/hermes/personal-denylist.txt');
  // CI has no owner denylist and the agent sandbox refuses it (EPERM); email checks still run. The pre-commit hook and CI check terms.
  let terms: string[] = [];
  try { terms = parseDenylist(readFileSync(denylist, 'utf8')); } catch (e) { if (!['ENOENT', 'EPERM'].includes((e as NodeJS.ErrnoException).code!)) throw e; }
  assert.deepEqual(findPersonalData([{ path: 'package-lock.json', content: read('package-lock.json') }], terms), []);
});

test('only main\'s copy of the personal-data workflow and scanner gets the denylist secret, and runs no head code', () => {
  const w = read('.github/workflows/personal-data.yml');
  const on = w.slice(w.indexOf('\non:'), w.indexOf('\npermissions:'));
  // each trigger runs main's copy: PRs into main by pull_request_target, issue events on the default branch, pushes to main
  assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]), ['pull_request_target', 'issue_comment', 'issues', 'push']);
  assert.match(on, /pull_request_target:\n {4}branches: \[main\]/);
  assert.match(on, /push:\n {4}branches: \[main\]/);
  // the secret lives in an environment only main may use, so a branch's own workflow cannot read it
  assert.match(w, /^ {4}environment: personal-data$/m);
  // the default checkout (main) only; the head is fetched as data, nothing installed, no event text spliced into the shell
  assert.doesNotMatch(w, /\bref:|npm|worktree|head\.ref/);
  // the head sha appears only as the object to fetch
  assert.deepEqual(w.match(/^.*head\.sha.*$/gm), ['          HEAD_SHA: ${{ github.event.pull_request.head.sha }}']);
  const run = w.slice(w.indexOf('run: |'));
  assert.doesNotMatch(run, /\$\{\{/);
  assert.match(run, /^ +HERMES_DENYLIST=\S+ node scripts\/ci-personal-data\.ts$/m);
});

test('gitleaks stdin scans the current lockfile and detects a synthetic credential in lockfile JSON', (t) => {
  const args = ['stdin', '--no-banner', '--redact', '--log-level', 'error'];
  const clean = spawnSync('gitleaks', args, { encoding: 'utf8', input: read('package-lock.json') });
  if (clean.error && (clean.error as NodeJS.ErrnoException).code === 'ENOENT') { t.skip('gitleaks is installed separately in CI'); return; }
  assert.equal(clean.status, 0, clean.stderr);
  const credential = 'gh' + 'p_' + 'SyntheticQuillWrenMossFern0123456789AB'.slice(0, 36);
  const infected = spawnSync('gitleaks', args, { encoding: 'utf8', input: JSON.stringify({ packages: { synthetic: { resolved: `https://${credential}@example.test/package.tgz` } } }) });
  assert.equal(infected.status, 1, infected.stderr);
});
