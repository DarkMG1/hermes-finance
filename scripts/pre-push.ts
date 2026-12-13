import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { findMessagePersonalData, findPersonalData, formatFinding, loadLists, splitCamel } from './check-personal-data.ts';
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

// Added lines only, at their new-file line numbers. A merge shows only what differs from git's own
// re-merge of its parents (conflict resolutions and evil-merge content), so the merged branch's lines are not re-flagged.
export function commitFiles(sha: string, git: Git): { path: string; content: string }[] {
  // git skips remerge-diff for octopus merges and exits 0, so they would pass unscanned
  if (git(['rev-list', '--parents', '-n1', sha]).trim().split(' ').length > 3) {
    throw new Error(`personal-data check: ${sha} is an octopus merge, which cannot be scanned; merge one branch at a time`);
  }
  const args = ['show', '--format=', '--no-color', '--no-textconv', '--diff-merges=remerge', '--diff-filter=d', sha];
  const names = git([...args, '--name-only', '-z']).split('\0').filter(Boolean);
  const sections = git([...args, '--unified=0']).split(/^diff --git .*$/m).slice(1);
  if (sections.length !== names.length) throw new Error(`personal-data check: cannot map the diff of ${sha} to file names`);
  return names.map((path, i) => {
    const lines: string[] = [];
    let at = 0;
    for (const l of sections[i]!.split('\n')) {
      const hunk = l.match(/^@@+ (?:-\S+ )+\+(\d+)/);
      if (hunk) at = Number(hunk[1]);
      else if (at && l.startsWith('+')) lines[at++ - 1] = l.slice(1);
    }
    return { path, content: Array.from(lines, (l) => l ?? '').join('\n') };
  });
}

// Multi-word terms are written with spaces; names use - _ . / or camelCase instead. Each line holds the name and its spaced form.
export const names = (list: string[]) =>
  list.map((n) => `${n} ${splitCamel(n).replace(/[-_./]+/g, ' ')}`).join('\n');

export function scanCommit(sha: string, git: Git, terms: string[], allow?: Set<string>): string[] {
  const files = commitFiles(sha, git);
  return [
    ...findPersonalData([...files, { path: 'file name', content: names(files.map((f) => f.path)) }], terms, allow).map(formatFinding),
    ...findMessagePersonalData(git(['log', '-1', '--format=%B', sha]), terms, allow).map(formatFinding),
    ...findPersonalData([{ path: 'identity', content: git(['log', '-1', '--format=%an%n%ae%n%cn%n%ce', sha]) }], terms, allow).map(formatFinding),
  ].map((f) => `${sha.slice(0, 12)} ${f}`);
}

export function scanPush(remote: string, refs: PushRef[], git: Git, terms: string[], allow: Set<string>, checkRelease: (v: string) => string[]): string[] {
  const out: string[] = [];
  const scan = (path: string, content: string) => findPersonalData([{ path, content }], terms, allow).map(formatFinding);
  for (const r of refs) {
    if (isZero(r.localSha)) continue;
    for (const sha of outgoingCommits(r, remote, git)) {
      out.push(...scanCommit(sha, git, terms, allow));
    }
    const name = r.remoteRef.replace(/^refs\/(heads|tags)\//, '');
    out.push(...scan('ref name', names([name])));
    // The tag object's own name can differ from the pushed ref name, and a tag can point at another tag.
    for (let obj = r.localSha; git(['cat-file', '-t', obj]).trim() === 'tag';) {
      const tag = git(['cat-file', 'tag', obj]);
      const at = tag.indexOf('\n\n');
      const header = (at < 0 ? tag : tag.slice(0, at)).split('\n');
      out.push(...scan('tag header', names(header.filter((l) => /^(tag|tagger) /.test(l)))));
      out.push(...scan('tag message', stripSignature(at < 0 ? '' : tag.slice(at + 2))));
      obj = header.find((l) => l.startsWith('object '))!.slice(7);
    }
    const v = r.remoteRef.match(/^refs\/tags\/v(\d+\.\d+\.\d+)$/);
    if (v) out.push(...checkRelease(v[1]!));
  }
  return out;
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
    const out = scanPush(remote, parsePushLines(readFileSync(0, 'utf8')), git, terms, allow, (v) => runCli(['release', v], { ev: ghEvidence() }));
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
