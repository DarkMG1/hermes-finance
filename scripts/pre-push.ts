import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileText, findMessagePersonalData, findPersonalData, formatFinding, loadLists, nulForms, spaced, type ScanFile } from './check-personal-data.ts';
import { ghEvidence, runCli } from './pipeline-check.ts';

export type PushRef = { localRef: string; localSha: string; remoteRef: string; remoteSha: string };
type Git = (a: string[]) => string;

const isZero = (sha: string) => /^0+$/.test(sha);

export function parsePushLines(stdin: string): PushRef[] {
  return stdin.split('\n').filter((l) => l.trim()).map((l) => {
    const [localRef = '', localSha = '', remoteRef = '', remoteSha = ''] = l.trim().split(' ');
    return { localRef, localSha, remoteRef, remoteSha };
  });
}

// Commits already on the remote being pushed to are public, so only the rest are scanned.
export function outgoingCommits(r: PushRef, remote: string, git: Git): string[] {
  if (isZero(r.localSha)) return [];
  if (!isZero(r.remoteSha)) {
    try { git(['cat-file', '-e', `${r.remoteSha}^{commit}`]); } catch {
      throw new Error(`personal-data check: ${r.remoteSha} is not in local history; git fetch first`);
    }
  }
  const not = isZero(r.remoteSha) ? [] : [r.remoteSha];
  return git(['rev-list', r.localSha, '--not', ...not, `--remotes=${remote}`]).split('\n').filter(Boolean);
}

// git passes a URL as the remote for a push by URL; only a named remote's own refs count as public
export function remoteName(remote: string, git: Git): string {
  const names = git(['remote']).split('\n').filter(Boolean);
  const name = names.includes(remote) ? remote : names.find((n) => git(['remote', 'get-url', '--push', n]).trim() === remote);
  if (!name) throw new Error('personal-data check: push refused, push to a named remote');
  // the fetch side's refs count as public, so they must be the push side's
  const url = (a: string[]) => git(['remote', 'get-url', ...a, name]).trim();
  if (url([]) !== url(['--push', '--all'])) throw new Error(`personal-data check: push refused, ${name} pushes somewhere other than it fetches from`);
  return name;
}

// Added lines with ctx lines of context (a term can wrap onto unchanged lines), at their new-file line numbers. A merge shows only what differs from git's own
// re-merge of its parents (conflict resolutions and evil-merge content), so the merged branch's lines are not re-flagged.
export function commitFiles(sha: string, git: Git, ctx = 3): ScanFile[] {
  // git skips remerge-diff for octopus merges and exits 0, so they would pass unscanned
  if (git(['rev-list', '--parents', '-n1', sha]).trim().split(' ').length > 3) {
    throw new Error(`personal-data check: ${sha} is an octopus merge, which cannot be scanned; merge one branch at a time`);
  }
  // suppressBlankEmpty would print blank context lines without their leading space
  const args = ['-c', 'diff.suppressBlankEmpty=false', 'show', '--format=', '--no-color', '--no-textconv', '--diff-merges=remerge', '--diff-filter=d', sha];
  const names = git([...args, '--name-only', '-z']).split('\0').filter(Boolean);
  // a typechange shows as a deletion plus an addition; the deletion has no name in --name-only
  const sections = git([...args, `--unified=${ctx}`]).split(/^diff --git .*$/m).slice(1).filter((d) => !/^deleted file mode /m.test(d));
  if (sections.length !== names.length) throw new Error(`personal-data check: cannot map the diff of ${sha} to file names`);
  return names.flatMap((path, i) => {
    // git shows UTF-16 and binaries as binary (or, with a diff attribute, as NUL-split text); the whole blob is scanned
    const sec = sections[i]!;
    if (/^Binary files /m.test(sec) || sec.includes('\0')) {
      const gitDir = git(['rev-parse', '--absolute-git-dir']).trim();
      let buf: Buffer;
      try {
        buf = execFileSync('git', ['--git-dir', gitDir, 'cat-file', 'blob', `${sha}:${path}`], { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        throw new Error(`personal-data check: cannot read file#${i + 1} of ${sha}`);
      }
      // NUL-split text that is not UTF-16 is scanned as its diff lines (the NUL can also sit in a removed line only)
      const text = fileText(buf);
      if (!sec.includes('\0') || (buf.includes(0) && text[0]!.wrap !== false)) return text.map((t) => ({ path, ...t }));
    }
    const lines: string[] = [];
    const added = new Set<number>();
    const joins = new Set<number>();
    let at = 0;
    for (const l of sec.split('\n')) {
      const hunk = l.match(/^@@+ (?:-\S+ )+\+(\d+)/);
      if (hunk) at = Number(hunk[1]);
      else if (at && /^[+ ]/.test(l)) {
        if (l[0] === '+') added.add(at);
        lines[at++ - 1] = l.slice(1);
      } else if (at && l[0] === '-') joins.add(at);
    }
    const content = Array.from(lines, (l) => l ?? '').join('\n');
    return (content.includes('\0') ? nulForms(content) : [content]).map((c) => ({ path, content: c, added, joins }));
  });
}

// anon: file paths print as file#<n> (CI logs are public, and a file name can hold a term); runs: scan binaries' printable runs (CI skips them, but not the path rules)
export function scanCommit(sha: string, git: Git, terms: string[], allow?: Set<string>, anon = false, runs = true): string[] {
  const files = commitFiles(sha, git, Math.max(3, ...terms.map((t) => spaced(t).split(' ').length - 1)));
  // a file with NULs comes twice, so paths and findings are deduped
  const paths = [...new Set(files.map((f) => f.path))];
  const label = (p: string) => { const i = paths.indexOf(p); return anon && i >= 0 ? `file#${i + 1}` : p; };
  return [...new Set([
    ...findPersonalData(runs ? files : files.map((f) => (f.wrap === false ? { ...f, content: '' } : f)), terms, allow).map((f) => formatFinding({ ...f, path: label(f.path) })),
    // each name alone (a wrap inside one name is found, two names are never joined), numbered as lines of the list of names
    ...paths.flatMap((p, i) => findPersonalData([{ path: 'file name', content: p }], terms, allow)
      .map((f) => formatFinding({ ...f, line: f.line + paths.slice(0, i).reduce((n, q) => n + q.split('\n').length, 0) }))),
    ...findMessagePersonalData(git(['log', '-1', '--format=%B', sha]), terms, allow).map(formatFinding),
    ...findPersonalData([{ path: 'identity', content: git(['log', '-1', '--format=%an%n%ae%n%cn%n%ce', sha]), wrap: false }], terms, allow).map(formatFinding),
  ])].map((f) => `${sha.slice(0, 12)} ${f}`);
}

// An annotated tag's header (its own name, the tagger) and message, down to the object it finally points at.
export function scanTag(obj: string, git: Git, terms: string[], allow?: Set<string>): { out: string[]; obj: string } {
  const out: string[] = [];
  while (git(['cat-file', '-t', obj]).trim() === 'tag') {
    const tag = git(['cat-file', 'tag', obj]);
    const at = tag.indexOf('\n\n');
    const header = (at < 0 ? tag : tag.slice(0, at)).split('\n');
    out.push(...findPersonalData([{ path: 'tag header', content: header.filter((l) => /^(tag|tagger) /.test(l)).join('\n'), wrap: false }], terms, allow).map(formatFinding));
    out.push(...findMessagePersonalData(stripSignature(at < 0 ? '' : tag.slice(at + 2)), terms, allow, 'tag message').map(formatFinding));
    obj = header.find((l) => l.startsWith('object '))!.slice(7);
  }
  return { out, obj };
}

export function scanPush(remote: string, refs: PushRef[], git: Git, terms: string[], allow: Set<string>, checkRelease: (v: string, commit: string) => string[]): string[] {
  const out: string[] = [];
  const scan = (path: string, content: string) => findPersonalData([{ path, content }], terms, allow).map(formatFinding);
  const name = remoteName(remote, git);
  for (const r of refs) {
    // main changes only by a PR merged on GitHub
    if (r.remoteRef === 'refs/heads/main') { out.push('refs/heads/main: push refused, main changes only through a merged PR'); continue; }
    if (isZero(r.localSha)) continue;
    // The tag object's own name can differ from the pushed ref name, and a tag can point at another tag.
    const { out: tagOut, obj } = scanTag(r.localSha, git, terms, allow);
    if (git(['cat-file', '-t', obj]).trim() !== 'commit') {
      out.push(`${r.remoteRef}: push refused, it does not point at a commit`);
      continue;
    }
    for (const sha of outgoingCommits(r, name, git)) out.push(...scanCommit(sha, git, terms, allow));
    out.push(...scan('ref name', r.remoteRef.replace(/^refs\/(heads|tags)\//, '')), ...tagOut);
    // every tag is a release tag: one without the v (2.6.0) would skip the release check
    if (!r.remoteRef.startsWith('refs/tags/')) continue;
    const v = r.remoteRef.match(/^refs\/tags\/v(\d+\.\d+\.\d+)$/);
    if (!v) out.push(`${r.remoteRef}: push refused, release tags are vX.Y.Z`);
    else if (obj === r.localSha) out.push(`${r.remoteRef}: push refused, a release tag must be annotated (git tag -s)`);
    else if (!onMain(obj, name, git)) out.push(`${r.remoteRef}: push refused, its commit is not on ${name}/main (fetch first)`);
    else out.push(...checkRelease(v[1]!, obj));
  }
  return out;
}

function onMain(commit: string, remote: string, git: Git): boolean {
  try { git(['merge-base', '--is-ancestor', commit, `refs/remotes/${remote}/main`]); return true; } catch { return false; }
}

// A signed tag ends with a base64 signature block, which can spell short terms by chance; only that trailing block is dropped.
// An SSH signature's body must start with base64 "SSHSIG".
function stripSignature(message: string): string {
  const m = message.match(/(?:^|\n)-----BEGIN ([A-Z ]+ )?SIGNATURE-----\n([A-Za-z0-9+/=\n]*)-----END \1?SIGNATURE-----\n?$/);
  if (!m || (m[1] === 'SSH ' && !m[2]!.startsWith('U1NIU0lH'))) return message;
  return message.slice(0, m.index! + (m[0].startsWith('\n') ? 1 : 0));
}

function main(): void {
  try {
    const { terms, allow } = loadLists();
    const git: Git = (a) => {
      try {
        return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
      } catch {
        throw new Error(`personal-data check: push refused, git ${a.join(' ')} failed`);
      }
    };
    const remote = process.argv[2];
    if (!remote) throw new Error('personal-data check: push refused, no remote name given');
    const out = scanPush(remote, parsePushLines(readFileSync(0, 'utf8')), git, terms, allow, (v, commit) => runCli(['release', v, commit], { ev: ghEvidence() }));
    for (const line of out) console.log(line);
    if (out.length) process.exit(1);
    console.log('personal-data check: clean');
  } catch (e) {
    const msg = (e as Error).message;
    console.log(msg.startsWith('personal-data check:') || msg.startsWith('pipeline:') ? msg : `personal-data check: push refused: ${msg}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
