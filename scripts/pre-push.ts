import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { findMessagePersonalData, findPersonalData, formatFinding, loadLists } from './check-personal-data.ts';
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

// Commits already on any remote are public, so only the rest are scanned.
export function outgoingCommits(r: PushRef, git: Git): string[] {
  if (isZero(r.localSha)) return [];
  const not = isZero(r.remoteSha) ? ['--remotes'] : [r.remoteSha, '--remotes'];
  return git(['rev-list', r.localSha, '--not', ...not]).split('\n').filter(Boolean);
}

// Added lines only, at their new-file line numbers. A merge shows only what differs from git's own
// re-merge of its parents (conflict resolutions and evil-merge content), so the merged branch's lines are not re-flagged.
export function commitFiles(sha: string, git: Git): { path: string; content: string }[] {
  const args = ['show', '--format=', '--diff-merges=remerge', '--diff-filter=d', sha];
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

export function scanPush(refs: PushRef[], git: Git, terms: string[], allow: Set<string>, checkRelease: (v: string) => string[]): string[] {
  const out: string[] = [];
  for (const r of refs) {
    if (isZero(r.localSha)) continue;
    for (const sha of outgoingCommits(r, git)) {
      const files = commitFiles(sha, git);
      const findings = [
        ...findPersonalData([...files, { path: 'file name', content: files.map((f) => f.path).join('\n') }], terms, allow),
        ...findMessagePersonalData(git(['log', '-1', '--format=%B', sha]), terms, allow),
      ];
      out.push(...findings.map((f) => `${sha.slice(0, 12)} ${formatFinding(f)}`));
    }
    const name = r.remoteRef.replace(/^refs\/(heads|tags)\//, '');
    out.push(...findPersonalData([{ path: 'ref name', content: name }], terms, allow).map(formatFinding));
    if (!r.remoteRef.startsWith('refs/tags/')) continue;
    if (git(['cat-file', '-t', r.localSha]).trim() === 'tag') {
      // message only: the header holds the tagger's email, the signature is base64 noise
      const body = git(['cat-file', 'tag', r.localSha]).split('\n\n').slice(1).join('\n\n');
      const message = body.split(/^-----BEGIN [A-Z ]*SIGNATURE-----$/m)[0]!;
      out.push(...findPersonalData([{ path: 'tag message', content: message }], terms, allow).map(formatFinding));
    }
    const v = name.match(/^v(\d+\.\d+\.\d+)$/);
    if (v) out.push(...checkRelease(v[1]!));
  }
  return out;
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
    const out = scanPush(parsePushLines(readFileSync(0, 'utf8')), git, terms, allow, (v) => runCli(['release', v], { ev: ghEvidence() }));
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
