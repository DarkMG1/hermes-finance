import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitFiles, outgoingCommits, parsePushLines, scanCommit, scanPush, scanTag, type PushRef } from '../pre-push.ts';

const terms = ['Zorblax Bank', 'Quentin Example'];
const ZERO = '0'.repeat(40);
const noRelease = () => [];
const AT = '@';
const S = (sha: string) => sha.slice(0, 12);
// every tag is a release tag; these tests look only at what the scan finds in non-release tags
const scanTags = (...a: Parameters<typeof scanPush>) => scanPush(...a).filter((l) => !l.endsWith('release tags are vX.Y.Z'));

function repo(t: { after: (f: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'pre-push-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'user.name=Synthetic Quill', '-c', 'user.email=synthetic@example.com', '-c', 'init.defaultBranch=main'];
  execFileSync('git', [...cfg, 'init', '-q', '--bare', join(root, 'remote.git')]);
  execFileSync('git', [...cfg, 'clone', '-q', join(root, 'remote.git'), join(root, 'clone')], { stdio: 'ignore' });
  const dir = join(root, 'clone');
  const git = (a: string[]) => execFileSync('git', [...cfg, ...a], { cwd: dir, encoding: 'utf8' });
  const commit = (file: string, text: string, msg = 'synthetic change') => {
    writeFileSync(join(dir, file), text);
    git(['add', '-A']);
    git(['commit', '-q', '-m', msg]);
    return git(['rev-parse', 'HEAD']).trim();
  };
  return { git, commit, root, dir, cfg };
}

const branchRef = (name: string, localSha: string, remoteSha = ZERO): PushRef =>
  ({ localRef: `refs/heads/${name}`, localSha, remoteRef: `refs/heads/${name}`, remoteSha });

test('parsePushLines reads the four fields per line', () => {
  assert.deepEqual(parsePushLines(`refs/heads/a ${'1'.repeat(40)} refs/heads/a ${ZERO}\n\n`), [branchRef('a', '1'.repeat(40))]);
});

test('new branch scans only unpushed commits', (t) => {
  const { git, commit } = repo(t);
  commit('pub.txt', 'public Zorblax Bank line\n');
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', '-b', 'feat']);
  commit('a.txt', 'clean\n');
  const head = commit('b.txt', 'one\ntwo Quentin Example\n', 'msg about Zorblax Bank');
  const ref = branchRef('feat', head);
  assert.equal(outgoingCommits(ref, 'origin', git).length, 2);
  const out = scanPush('origin', [ref], git, terms, new Set(), noRelease);
  assert.deepEqual(out, [`${head.slice(0, 12)} b.txt:2: personal data (term #1)`, `${head.slice(0, 12)} commit message:1: personal data (term #0)`]);
});

test('merge of main into branch does not re-flag main\'s lines', (t) => {
  const { git, commit } = repo(t);
  commit('f.txt', 'a\nb\n');
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', '-b', 'feat']);
  commit('g.txt', 'branch\n');
  const pushed = git(['rev-parse', 'HEAD']).trim();
  git(['push', '-q', 'origin', 'feat']);
  git(['checkout', '-q', 'main']);
  commit('f.txt', 'Zorblax Bank on main\na\nb\n');
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', 'feat']);
  git(['merge', '-q', '--no-edit', 'main']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head, pushed)], git, terms, new Set(), noRelease), []);
  assert.deepEqual(scanPush('origin', [branchRef('feat2', head)], git, terms, new Set(), noRelease), []);
});

test('branch name with a term is refused', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  const out = scanPush('origin', [branchRef('fix/zorblax-bank-sync', head), branchRef('quentin example', head)], git, terms, new Set(), noRelease);
  assert.deepEqual(out, ['ref name:1: personal data (term #0)', 'ref name:1: personal data (term #1)']);
});

test('tag message with a term is refused', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'v1.0.0', '-m', 'release for Zorblax Bank']);
  const sha = git(['rev-parse', 'v1.0.0']).trim();
  const ref: PushRef = { localRef: 'refs/tags/v1.0.0', localSha: sha, remoteRef: 'refs/tags/v1.0.0', remoteSha: ZERO };
  assert.ok(scanPush('origin', [ref], git, terms, new Set(), noRelease).includes('tag message:1: personal data (term #0)'));
});

const tagRef = (git: (a: string[]) => string, name: string, remoteRef = `refs/tags/${name}`): PushRef =>
  ({ localRef: `refs/tags/${name}`, localSha: git(['rev-parse', name]).trim(), remoteRef, remoteSha: ZERO });

test('tag v9.9.9 runs the release check on the tagged commit', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  git(['push', '-q', 'origin', 'main']);
  git(['tag', '-a', 'v9.9.9', '-m', 'release']);
  const seen: string[][] = [];
  const out = scanPush('origin', [tagRef(git, 'v9.9.9')], git, terms, new Set(), (v, c) => { seen.push([v, c]); return ['pipeline: release 9.9.9 incomplete']; });
  assert.deepEqual(seen, [['9.9.9', head]]);
  assert.deepEqual(out, ['pipeline: release 9.9.9 incomplete']);
});

test('release-like tags: only annotated vX.Y.Z on the remote main pass to the release check', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['push', '-q', 'origin', 'main']);
  const ran = () => ['release ran'];
  for (const n of ['v2.6.0-rc1', 'V2.6.0', 'v2.6', '2.6.0']) {
    git(['tag', '-a', n, '-m', 'x']);
    assert.deepEqual(scanPush('origin', [tagRef(git, n)], git, terms, new Set(), ran), [`refs/tags/${n}: push refused, release tags are vX.Y.Z`]);
  }
  git(['tag', 'v3.0.0']);
  assert.deepEqual(scanPush('origin', [tagRef(git, 'v3.0.0')], git, terms, new Set(), ran), ['refs/tags/v3.0.0: push refused, a release tag must be annotated (git tag -s)']);
  git(['checkout', '-q', '-b', 'side']);
  commit('b.txt', 'clean\n');
  git(['tag', '-a', 'v3.1.0', '-m', 'x']);
  const off = scanPush('origin', [tagRef(git, 'v3.1.0')], git, terms, new Set(), ran);
  assert.equal(off.at(-1), 'refs/tags/v3.1.0: push refused, its commit is not on origin/main (fetch first)');
});

test('a tag on a blob or tree is refused', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'blobtag', '-m', 'x', 'HEAD:a.txt']);
  assert.deepEqual(scanPush('origin', [tagRef(git, 'blobtag')], git, terms, new Set(), noRelease), ['refs/tags/blobtag: push refused, it does not point at a commit']);
});

test('a push by URL counts only the matching named remote as public; an unknown URL is refused', (t) => {
  const { git, commit, root } = repo(t);
  commit('pub.txt', 'Zorblax Bank\n');
  git(['push', '-q', 'origin', 'main']);
  const head = commit('b.txt', 'clean\n');
  assert.deepEqual(scanPush(join(root, 'remote.git'), [branchRef('feat', head)], git, terms, new Set(), noRelease), []);
  assert.throws(() => scanPush(join(root, 'elsewhere.git'), [branchRef('feat', head)], git, terms, new Set(), noRelease), /push to a named remote/);
});

test('a push to main is refused: main changes only through a merged PR', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  assert.deepEqual(scanPush('origin', [branchRef('main', head)], git, terms, new Set(), noRelease), ['refs/heads/main: push refused, main changes only through a merged PR']);
});

test('a UTF-16 file shown as text by a diff attribute is still decoded', (t) => {
  const { git, dir } = repo(t);
  writeFileSync(join(dir, '.gitattributes'), '*.txt diff\n');
  writeFileSync(join(dir, 'u.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok\nZorblax Bank\n', 'utf16le')]));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'u']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} u.txt:2: personal data (term #0)`]);
});

test('an unreadable blob is reported as file#n, never by its path', () => {
  const sha = 'c'.repeat(40);
  const git = (a: string[]) => {
    if (a[0] === 'rev-list') return `${sha} ${'d'.repeat(40)}`;
    if (a[0] === 'rev-parse') return '/nonexistent-git-dir';
    return a.includes('--name-only') ? 'zorblax-secret.txt\0' : 'diff --git a/x b/x\nBinary files /dev/null and b/x differ\n';
  };
  assert.throws(() => commitFiles(sha, git), (e: Error) => e.message === `personal-data check: cannot read file#1 of ${sha}`);
});

test('a typechange (file to symlink) is scanned, not refused', (t) => {
  const { git, commit, dir } = repo(t);
  commit('a.txt', 'clean\n');
  unlinkSync(join(dir, 'a.txt'));
  symlinkSync('zorblax', join(dir, 'a.txt'));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'link']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, ['zorblax'], new Set(), noRelease), [`${S(head)} a.txt:1: personal data (term #0)`]);
});

test('a UTF-16 file is decoded and scanned', (t) => {
  const { git, dir } = repo(t);
  writeFileSync(join(dir, 'u.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok\nZorblax Bank\n', 'utf16le')]));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'u']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} u.txt:2: personal data (term #0)`]);
});

test('scanCommit anon prints file#n instead of the path', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  const head = commit('zorblax-bank.txt', 'Zorblax Bank\n');
  assert.deepEqual(scanCommit(head, git, terms, undefined, true), [`${S(head)} file#1:1: personal data (term #0)`, `${S(head)} file name:1: personal data (term #0)`]);
});

test('delete push scans nothing', (t) => {
  const { git } = repo(t);
  const ref: PushRef = { localRef: '(delete)', localSha: ZERO, remoteRef: 'refs/heads/quentin-example', remoteSha: '1'.repeat(40) };
  assert.deepEqual(outgoingCommits(ref, 'origin', git), []);
  assert.deepEqual(scanPush('origin', [ref], git, terms, new Set(), () => ['x']), []);
});

test('file names are scanned with separators read as spaces', (t) => {
  const { git, commit } = repo(t);
  const a = commit('Quentin_Example.ts', 'clean\n');
  const b = commit('zorblax-bank.md', 'clean\n');
  assert.deepEqual(scanPush('origin', [branchRef('feat', b)], git, terms, new Set(), noRelease), [
    `${S(b)} file name:1: personal data (term #0)`, `${S(a)} file name:1: personal data (term #1)`,
  ]);
});

test('root commit is scanned whole', (t) => {
  const { git, commit } = repo(t);
  const head = commit('r.txt', 'x\nQuentin Example\n');
  assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} r.txt:2: personal data (term #1)`]);
});

test('octopus merge is refused', (t) => {
  const { git, commit } = repo(t);
  commit('base.txt', 'base\n');
  for (const b of ['o1', 'o2']) {
    git(['checkout', '-q', '-b', b, 'main']);
    commit(`${b}.txt`, `${b}\n`);
  }
  git(['checkout', '-q', 'main']);
  commit('main.txt', 'main\n');
  git(['merge', '-q', '--no-edit', 'o1', 'o2']);
  assert.equal(git(['rev-list', '--parents', '-n1', 'HEAD']).trim().split(' ').length, 4);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.throws(() => scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease),
    { message: `personal-data check: ${head} is an octopus merge, which cannot be scanned; merge one branch at a time` });
});

test('color.ui=always does not break the scan', (t) => {
  const { git, commit } = repo(t);
  git(['config', 'color.ui', 'always']);
  const head = commit('a.txt', 'Zorblax Bank\n');
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} a.txt:1: personal data (term #0)`]);
});

test('only the pushed-to remote counts as public', (t) => {
  const { git, commit, root } = repo(t);
  execFileSync('git', ['init', '-q', '--bare', join(root, 'other.git')]);
  git(['remote', 'add', 'other', join(root, 'other.git')]);
  const head = commit('a.txt', 'Zorblax Bank\n');
  git(['push', '-q', 'other', 'main']);
  assert.deepEqual(scanPush('other', [branchRef('feat', head)], git, terms, new Set(), noRelease), []);
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} a.txt:1: personal data (term #0)`]);
});

test('remote sha missing locally asks for a fetch', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.txt', 'clean\n');
  const gone = 'f'.repeat(40);
  assert.throws(() => outgoingCommits(branchRef('feat', head, gone), 'origin', git),
    { message: `personal-data check: ${gone} is not in local history; git fetch first` });
});

test('tag message: a fake signature marker hides nothing; a real trailing block is skipped', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  const tag = (name: string, msg: string): PushRef => {
    git(['tag', '-a', name, '-m', msg]);
    return { localRef: `refs/tags/${name}`, localSha: git(['rev-parse', name]).trim(), remoteRef: `refs/tags/${name}`, remoteSha: ZERO };
  };
  const fake = tag('t1', 'notes\n-----BEGIN SSH SIGNATURE-----\nZorblax Bank');
  assert.deepEqual(scanTags('origin', [fake], git, terms, new Set(), noRelease), ['tag message:3: personal data (term #0)']);
  const block = tag('t2', 'notes\n-----BEGIN SSH SIGNATURE-----\nU1NIU0lH+/Cafe\n-----END SSH SIGNATURE-----');
  assert.deepEqual(scanTags('origin', [block], git, [...terms, 'Cafe'], new Set(), noRelease), []);
  const only = tag('t3', '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH+/Cafe\n-----END SSH SIGNATURE-----');
  assert.deepEqual(scanTags('origin', [only], git, [...terms, 'Cafe'], new Set(), noRelease), []);
  const wrong = tag('t4', 'notes\n-----BEGIN SSH SIGNATURE-----\nab+/Cafe\n-----END SSH SIGNATURE-----');
  assert.deepEqual(scanTags('origin', [wrong], git, [...terms, 'Cafe'], new Set(), noRelease), ['tag message:3: personal data (term #2)']);
});

test('author, committer and tagger identities are scanned', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['commit', '-q', '--allow-empty', '-m', 'x', `--author=Quentin Example <qe${AT}corp.io>`]);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanTags('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [
    `${S(head)} identity:1: personal data (term #1)`, `${S(head)} identity:2: email address`,
  ]);
  git(['-c', `user.email=tagger${AT}corp.io`, 'tag', '-a', 'id-tag', '-m', 'ok', 'HEAD~1']);
  const ref = tagRef(git, 'id-tag');
  assert.deepEqual(scanTags('origin', [ref], git, terms, new Set(), noRelease), ['tag header:2: email address']);
});

test('pre-push main exits 1 with a personal-data message when git fails', (t) => {
  const { dir, root } = repo(t);
  const deny = join(root, 'deny.txt');
  writeFileSync(deny, 'Zorblax Bank\n');
  const res = spawnSync(process.execPath, [join(import.meta.dirname, '../pre-push.ts'), 'origin', 'url'], {
    cwd: dir, encoding: 'utf8', input: `refs/heads/x ${'1'.repeat(40)} refs/heads/x ${ZERO}\n`,
    env: { ...process.env, HERMES_DENYLIST: deny, HERMES_ALLOWLIST: join(root, 'none.txt') },
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^personal-data check: push refused/);
});

test('the tag object\'s own name and nested tags are scanned', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'quentin-example', '-m', 'ok']);
  const renamed: PushRef = { localRef: 'refs/tags/quentin-example', localSha: git(['rev-parse', 'quentin-example']).trim(), remoteRef: 'refs/tags/x1.0.0', remoteSha: ZERO };
  assert.deepEqual(scanTags('origin', [renamed], git, terms, new Set(), noRelease), ['tag header:1: personal data (term #1)']);
  git(['tag', '-a', 'zorblaxBank', '-m', 'Quentin Example inside']);
  git(['tag', '-a', 'outer', '-m', 'ok', 'zorblaxBank']);
  const outer: PushRef = { localRef: 'refs/tags/outer', localSha: git(['rev-parse', 'outer']).trim(), remoteRef: 'refs/tags/outer', remoteSha: ZERO };
  assert.deepEqual(scanTags('origin', [outer], git, terms, new Set(), noRelease), [
    'tag header:1: personal data (term #0)', 'tag message:1: personal data (term #1)',
  ]);
});

test('camelCase names match multi-word terms', (t) => {
  const { commit, git } = repo(t);
  const head = commit('QuentinExample.ts', 'clean\n');
  assert.deepEqual(scanPush('origin', [branchRef('fixZorblaxBank', head)], git, terms, new Set(), noRelease), [
    `${S(head)} file name:1: personal data (term #1)`, 'ref name:1: personal data (term #0)',
  ]);
});

test('an annotated tag pushed outside refs/tags is still scanned, without the release check', (t) => {
  const { git, commit } = repo(t);
  commit('a.txt', 'clean\n');
  git(['tag', '-a', 'v2.0.0', '-m', 'for Quentin Example']);
  const ref: PushRef = { localRef: 'refs/tags/v2.0.0', localSha: git(['rev-parse', 'v2.0.0']).trim(), remoteRef: 'refs/custom/v2.0.0', remoteSha: ZERO };
  assert.deepEqual(scanPush('origin', [ref], git, terms, new Set(), () => ['release ran']), ['tag message:1: personal data (term #1)']);
});

test('a capital run before a capitalized word is split', (t) => {
  const { git, commit } = repo(t);
  const head = commit('clean.txt', 'clean\n');
  assert.deepEqual(scanPush('origin', [branchRef('ZORBLAXBank', head)], git, terms, new Set(), noRelease), ['ref name:1: personal data (term #0)']);
});

test('NUL-split text without a UTF-16 BOM is scanned as its diff lines', (t) => {
  const { git, dir } = repo(t);
  writeFileSync(join(dir, '.gitattributes'), '*.txt diff\n');
  writeFileSync(join(dir, 'n.txt'), 'ok\0\nZorblax Bank\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'n']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} n.txt:2: personal data (term #0)`]);
});

test('a remote that fetches from one URL and pushes to another is refused', (t) => {
  const { git, commit, root } = repo(t);
  const head = commit('a.txt', 'clean\n');
  git(['remote', 'set-url', '--push', 'origin', join(root, 'elsewhere.git')]);
  assert.throws(() => scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), /pushes somewhere other than it fetches from/);
});

test('pre-push finds a one-word CamelCase term in glued code', (t) => {
  const { git, commit } = repo(t);
  const head = commit('a.ts', 'const zorblaxbankRate = 1\n');
  assert.equal(scanPush('origin', [branchRef('feat', head)], git, ['ZorblaxBank'], new Set(), noRelease).length, 1);
});

test('NUL-separated fields keep their word boundaries', (t) => {
  const { git, dir } = repo(t);
  writeFileSync(join(dir, '.gitattributes'), '*.txt diff\n');
  writeFileSync(join(dir, 'f.txt'), 'field\0zorblax bank\0paid\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'f']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), [`${S(head)} f.txt:1: personal data (term #0)`]);
});

test('a second push URL other than the fetch URL is refused', (t) => {
  const { git, commit, root } = repo(t);
  const head = commit('a.txt', 'clean\n');
  const url = git(['remote', 'get-url', 'origin']).trim();
  git(['remote', 'set-url', '--add', '--push', 'origin', url]);
  git(['remote', 'set-url', '--add', '--push', 'origin', join(root, 'elsewhere.git')]);
  assert.throws(() => scanPush('origin', [branchRef('feat', head)], git, terms, new Set(), noRelease), /pushes somewhere other than it fetches from/);
});

test('added lines are scanned as written: allowlist kept, no seam, wraps over three lines and over NUL fields found', (t) => {
  const { git, commit, dir } = repo(t);
  const a = commit('a.txt', 'see Zorblax Bank docs\n');
  assert.deepEqual(scanCommit(a, git, terms, new Set(['a.txt\tsee Zorblax Bank docs'])), []);
  assert.deepEqual(scanCommit(commit('b.txt', 'Bank fees went to Zorblax\n'), git, terms), []);
  const c = commit('c.txt', 'x Synthetic\nWren\nMoss y\n');
  assert.deepEqual(scanCommit(c, git, ['Synthetic Wren Moss']), [`${S(c)} c.txt:3: personal data (term #0)`]);
  writeFileSync(join(dir, '.gitattributes'), '*.dat diff\n');
  const f = commit('f.dat', 'field\0zorblax\nbank\0paid\n');
  assert.deepEqual(scanCommit(f, git, terms), [`${S(f)} f.dat:2: personal data (term #0)`]);
  writeFileSync(join(dir, 'u.dat'), Buffer.from('paid Zorblax\nBank today\n', 'utf16le'));
  const u = commit('z.txt', 'clean\n');
  assert.deepEqual(scanCommit(u, git, terms, undefined, true), [`${S(u)} file#1:2: personal data (term #0)`]);
});

test('file names, identity lines and tag header lines are not joined into a wrapped term', (t) => {
  const { git, dir } = repo(t);
  mkdirSync(join(dir, 'A'));
  mkdirSync(join(dir, 'Wren'));
  writeFileSync(join(dir, 'A', 'Synthetic'), 'clean\n');
  writeFileSync(join(dir, 'Wren', 'index.md'), 'clean\n');
  git(['add', '-A']);
  git(['-c', 'user.name=Pat Synthetic', '-c', 'user.email=wren@example.com', 'commit', '-q', '-m', 'two files']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanCommit(head, git, ['Synthetic Wren']), []);
  git(['-c', 'user.name=Wren', 'tag', '-a', 'x-Synthetic', '-m', 'clean']);
  assert.deepEqual(scanTag(git(['rev-parse', 'x-Synthetic']).trim(), git, ['Synthetic Wren']).out, []);
});

test('an added line that completes a term with an unchanged neighbour is found; unchanged lines alone are not', (t) => {
  const { git, commit } = repo(t);
  commit('r.md', 'intro Zorblax\n');
  const b = commit('r.md', 'intro Zorblax\nBank end\n');
  assert.deepEqual(scanCommit(b, git, terms), [`${S(b)} r.md:2: personal data (term #0)`]);
  commit('s.md', `old Zorblax Bank and x${AT}corp.io\nwraps Zorblax\nBank here\nlast\n`);
  assert.deepEqual(scanCommit(commit('s.md', `old Zorblax Bank and x${AT}corp.io\nwraps Zorblax\nBank here\nlast\nnew clean line\n`), git, terms), []);
});

test('a binary file is scanned as its printable runs at pre-commit and pre-push; a run can be allowlisted', (t) => {
  const { git, dir, root } = repo(t);
  let seed = 7;
  const noise = Buffer.from(Array.from({ length: 4096 }, () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) >> 16 & 0xff));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]), noise]);
  writeFileSync(join(dir, 'b.bin'), Buffer.concat([png.subarray(0, 12), Buffer.from('xx\0Zorblax Bank\0yy\0Zorblax\0Bank\0')]));
  writeFileSync(join(dir, 'p.png'), png);
  git(['add', '-A']);
  const deny = join(root, 'deny.txt');
  const allowFile = join(root, 'allow.txt');
  writeFileSync(deny, 'Zorblax Bank\n');
  const preCommit = () => spawnSync(process.execPath, [join(import.meta.dirname, '../check-personal-data.ts')], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, HERMES_DENYLIST: deny, HERMES_ALLOWLIST: allowFile },
  }).stdout;
  assert.equal(preCommit(), 'b.bin:1: personal data (term #0)\n');
  writeFileSync(allowFile, 'b.bin\tZorblax Bank\n');
  assert.equal(preCommit(), 'personal-data check: clean\n');
  git(['commit', '-q', '-m', 'binaries']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanCommit(head, git, terms), [`${S(head)} b.bin:1: personal data (term #0)`]);
  assert.deepEqual(scanCommit(head, git, terms, new Set(['b.bin\tZorblax Bank'])), []);
});

test('V05: a term wrapped inside one file name is found; two names are still never joined', (t) => {
  const { git, commit } = repo(t);
  const head = commit('Synthetic\nMoss.md', 'clean\n');
  assert.deepEqual(scanCommit(head, git, ['Synthetic Moss']), [`${S(head)} file name:2: personal data (term #0)`]);
  assert.deepEqual(scanCommit(head, git, ['Synthetic Moss'], new Set(['file name\tSynthetic', 'file name\tMoss.md'])), []);
});

test('V06: the diff context is as long as the longest term, so a five-line wrap completed by one added line is found', (t) => {
  const { git, commit } = repo(t);
  commit('r.md', 'Alpha\nBeta\nGamma\nDelta\nend\n');
  const b = commit('r.md', 'Alpha\nBeta\nGamma\nDelta\nEpsilon\nend\n');
  assert.deepEqual(scanCommit(b, git, ['Alpha Beta Gamma Delta Epsilon']), [`${S(b)} r.md:5: personal data (term #0)`]);
});

test('V07: a deletion that joins two unchanged lines into a term is found; unchanged wraps elsewhere are not', (t) => {
  const { git, commit } = repo(t);
  commit('r.md', 'a\npaid Zorblax\ntemp\nBank today\nmore Zorblax\nBank here\n');
  const b = commit('r.md', 'a\npaid Zorblax\nBank today\nmore Zorblax\nBank here\n');
  assert.deepEqual(scanCommit(b, git, terms), [`${S(b)} r.md:3: personal data (term #0)`]);
});

test('V08: with diff.suppressBlankEmpty set, a blank context line still keeps its place', (t) => {
  const { git, commit } = repo(t);
  git(['config', 'diff.suppressBlankEmpty', 'true']);
  commit('r.md', 'Synthetic\n\nend\n');
  assert.deepEqual(scanCommit(commit('r.md', 'Synthetic\n\nMoss\nend\n'), git, ['Synthetic Moss']), []);
});

test('V09: a NUL file with a diff attribute is scanned as lines at pre-commit and pre-push, so one allowlist key clears both', (t) => {
  const { git, dir, root } = repo(t);
  writeFileSync(join(dir, '.gitattributes'), '*.dat diff\n');
  writeFileSync(join(dir, 'f.dat'), 'field\0Zorblax Bank\0paid\nnext\0zorblax\nbank\0end\n');
  writeFileSync(join(dir, 'b.bin'), 'field\0Zorblax Bank\0paid\n');
  git(['add', '-A']);
  const deny = join(root, 'deny.txt');
  const allowFile = join(root, 'allow.txt');
  writeFileSync(deny, 'Zorblax Bank\n');
  const preCommit = () => spawnSync(process.execPath, [join(import.meta.dirname, '../check-personal-data.ts')], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, HERMES_DENYLIST: deny, HERMES_ALLOWLIST: allowFile },
  }).stdout;
  const found = ['b.bin:2: personal data (term #0)', 'f.dat:1: personal data (term #0)', 'f.dat:3: personal data (term #0)'];
  assert.equal(preCommit(), found.join('\n') + '\n');
  const allow = ['b.bin\tZorblax Bank', 'f.dat\tfield Zorblax Bank paid', 'f.dat\tnext zorblax', 'f.dat\tbank end'];
  writeFileSync(allowFile, allow.join('\n') + '\n');
  assert.equal(preCommit(), 'personal-data check: clean\n');
  git(['commit', '-q', '-m', 'fields']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanCommit(head, git, terms), found.map((l) => `${S(head)} ${l}`));
  assert.deepEqual(scanCommit(head, git, terms, new Set(allow)), []);
});

test('W1: a diff driver marked binary makes pre-commit and pre-push both scan runs, with the same allowlist key', (t) => {
  const { git, dir, root } = repo(t);
  git(['config', 'diff.bin.binary', 'true']);
  writeFileSync(join(dir, '.gitattributes'), '*.dat diff=bin\n');
  writeFileSync(join(dir, 'f.dat'), 'field\0Zorblax Bank\0paid\n');
  git(['add', '-A']);
  const deny = join(root, 'deny.txt');
  const allowFile = join(root, 'allow.txt');
  writeFileSync(deny, 'Zorblax Bank\n');
  const preCommit = () => spawnSync(process.execPath, [join(import.meta.dirname, '../check-personal-data.ts')], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, HERMES_DENYLIST: deny, HERMES_ALLOWLIST: allowFile },
  }).stdout;
  assert.equal(preCommit(), 'f.dat:2: personal data (term #0)\n');
  writeFileSync(allowFile, 'f.dat\tZorblax Bank\n');
  assert.equal(preCommit(), 'personal-data check: clean\n');
  git(['commit', '-q', '-m', 'fields']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanCommit(head, git, terms), [`${S(head)} f.dat:2: personal data (term #0)`]);
  assert.deepEqual(scanCommit(head, git, terms, new Set(['f.dat\tZorblax Bank'])), []);
});

test('R4: two file names holding a term are reported separately, by their place in the commit', (t) => {
  const { git, dir } = repo(t);
  mkdirSync(join(dir, 'x'));
  writeFileSync(join(dir, 'x', 'Zorblax Bank.txt'), 'clean\n');
  writeFileSync(join(dir, 'Zorblax Bank.md'), 'clean\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'two names']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanCommit(head, git, terms), [`${S(head)} file name:1: personal data (term #0)`, `${S(head)} file name:2: personal data (term #0)`]);
  assert.deepEqual(scanCommit(head, git, terms, new Set(['file name\tZorblax Bank.md'])), [`${S(head)} file name:2: personal data (term #0)`]);
});

test('W01: text git diffs as lines stays scanned as lines when its bytes also read as UTF-16 (a stray NUL, a control or Latin-1 byte, even length)', (t) => {
  const even = (s: string) => Buffer.from(s.length % 2 ? `${s} ` : s, 'latin1');
  const tail = 'paid Zorblax\nBank today\nwrapped Zorblax Bank one\n';
  // a one-line hit is listed before a wrap
  const cases: [Buffer, string, number[]][] = [
    [even(`\x1b[32mok\x1b[0m\0 log\n${tail}`), '*.log diff\n', [4, 3]],
    [Buffer.from('row\x1fA\0Zorblax\0Bank'), '*.log diff\n', [1]],
    // no attribute: the first NUL is past the 8000 bytes git checks
    [even(`caf\xe9 ${'lorem ipsum '.repeat(900)}\nx\0y\n${tail}`), '\n', [5, 4]],
  ];
  for (const [buf, attrs, lines] of cases) {
    const { git, dir } = repo(t);
    writeFileSync(join(dir, '.gitattributes'), attrs);
    writeFileSync(join(dir, 'f.log'), buf);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'log']);
    const head = git(['rev-parse', 'HEAD']).trim();
    assert.deepEqual(scanCommit(head, git, terms, undefined, false, true), lines.map((n) => `${S(head)} f.log:${n}: personal data (term #0)`), JSON.stringify(buf.toString('latin1').slice(0, 20)));
    assert.deepEqual(scanCommit(head, git, terms, undefined, true, false), lines.map((n) => `${S(head)} file#2:${n}: personal data (term #0)`));
  }
});

test('W09: a clean merge that joins its parents\' lines into a term is found at the merge; a term a parent already held is not', (t) => {
  const { git, commit } = repo(t);
  const t3 = ['Synthetic Wren Moss', 'Zorblax Bank'];
  commit('r.md', 'Other\nWren\nOther\nx\nx\nx\nx\nold Zorblax Bank\n');
  git(['checkout', '-q', '-b', 'feat']);
  const a = commit('r.md', 'Other\nWren\nMoss\nx\nx\nx\nx\nold Zorblax Bank\n');
  git(['checkout', '-q', 'main']);
  const b = commit('r.md', 'Synthetic\nWren\nOther\nx\nx\nx\nx\nold Zorblax Bank\n');
  git(['merge', '-q', '--no-edit', 'feat']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.equal(git(['show', 'HEAD:r.md']), 'Synthetic\nWren\nMoss\nx\nx\nx\nx\nold Zorblax Bank\n');
  for (const sha of [a, b]) assert.deepEqual(scanCommit(sha, git, t3), []);
  assert.deepEqual(scanCommit(head, git, t3), [`${S(head)} r.md:3: personal data (term #0)`]);
  assert.deepEqual(scanCommit(head, git, t3, undefined, true, false), [`${S(head)} file#1:3: personal data (term #0)`]);
  assert.deepEqual(scanCommit(head, git, t3, new Set(['r.md\tSynthetic', 'r.md\tWren', 'r.md\tMoss'])), []);
  // a file only the merge has (no parent holds it) is reported once
  writeFileSync(join(git(['rev-parse', '--show-toplevel']).trim(), 'n\nn.md'), 'new Zorblax Bank\n');
  git(['add', '-A']);
  git(['commit', '-q', '--amend', '--no-edit']);
  const evil = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(scanCommit(evil, git, t3), [`${S(evil)} n\nn.md:1: personal data (term #1)`, `${S(evil)} r.md:3: personal data (term #0)`]);
});

test('R7-1: one allowlist key (the decoded line) clears a UTF-16 file that git diffs as text, at pre-commit and pre-push', (t) => {
  const text = Buffer.from('ok\nJosé Zorblax Bank\n', 'utf16le');
  const be = Buffer.from(text).swap16();
  const files = { 'le.u': text, 'be.u': be, 'lebom.u': Buffer.concat([Buffer.from([0xff, 0xfe]), text]), 'bebom.u': Buffer.concat([Buffer.from([0xfe, 0xff]), be]) };
  const { git, dir, root } = repo(t);
  writeFileSync(join(dir, '.gitattributes'), '*.u diff\n');
  for (const [name, buf] of Object.entries(files)) writeFileSync(join(dir, name), buf);
  git(['add', '-A']);
  const allow = Object.keys(files).map((name) => `${name}\tJosé Zorblax Bank`);
  writeFileSync(join(root, 'deny.txt'), 'Zorblax Bank\n');
  writeFileSync(join(root, 'allow.txt'), allow.join('\n') + '\n');
  const preCommit = (allowFile: string) => spawnSync(process.execPath, [join(import.meta.dirname, '../check-personal-data.ts')], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, HERMES_DENYLIST: join(root, 'deny.txt'), HERMES_ALLOWLIST: join(root, allowFile) },
  }).stdout;
  assert.equal(preCommit('none.txt').split('\n').filter(Boolean).length, 4);
  assert.equal(preCommit('allow.txt'), 'personal-data check: clean\n');
  git(['commit', '-q', '-m', 'utf16']);
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.equal(scanCommit(head, git, terms).length, 4);
  assert.deepEqual(scanCommit(head, git, terms, new Set(allow)), []);
});

test('R7-2: a merge where both sides change the same 200 files is scanned about as fast as one side\'s commit', (t) => {
  const { git, dir } = repo(t);
  const write = (first: string, last: string) => {
    for (let i = 0; i < 200; i++) writeFileSync(join(dir, `f${i}.txt`), [first, ...Array.from({ length: 298 }, (_, j) => `row ${i} ${j}`), last].join('\n') + '\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'rows']);
    return git(['rev-parse', 'HEAD']).trim();
  };
  write('a', 'z');
  git(['checkout', '-q', '-b', 'feat']);
  const side = write('a', 'feat');
  git(['checkout', '-q', 'main']);
  write('main', 'z');
  git(['merge', '-q', '--no-edit', 'feat']);
  const time = (sha: string) => { const t0 = performance.now(); assert.deepEqual(scanCommit(sha, git, terms), []); return performance.now() - t0; };
  const [one, merge] = [time(side), time(git(['rev-parse', 'HEAD']).trim())];
  assert.ok(merge < 10 * one, `merge ${merge | 0} ms, one side ${one | 0} ms`);
});
