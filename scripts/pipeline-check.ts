import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDeploy, checkLedger, checkMerge, checkRelease, parseLedger, type Evidence, type Ledger } from './pipeline.ts';

export const sh = (cmd: string) => (args: string[]) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    // gh pr checks exits non-zero while checks are pending or failing but still prints the JSON
    const out = (e as { stdout?: unknown }).stdout;
    if (args[0] === 'pr' && args[1] === 'checks' && typeof out === 'string' && out.trim()) return out;
    throw e;
  }
};

export function ghEvidence(run: (args: string[]) => string = sh('gh')): Evidence {
  const json = (pr: number, sub: string, field: string) => JSON.parse(run(['pr', sub, String(pr), '--json', field]));
  return {
    // a seat output counts only when it is one finished, non-empty run
    seatHash(ledgerPath, seat) {
      const base = join(ledgerPath.replace(/\.md$/, ''), seat);
      const files = ['.json', '.jsonl'].map((x) => base + x).filter((f) => existsSync(f));
      if (files.length !== 1) return null;
      const buf = readFileSync(files[0]!);
      return finished(files[0]!, buf.toString('utf8')) ? createHash('sha256').update(buf).digest('hex') : null;
    },
    prMerged: (pr) => json(pr, 'view', 'state').state === 'MERGED',
    prChecksGreen(pr) {
      // the PR's own personal-data run: main's workflow, never a same-named job a branch adds on pull_request
      const checks = json(pr, 'checks', 'name,bucket,event') as { name: string; bucket: string; event: string }[];
      // PRs before 120 (the one that moved the check to pull_request_target) ran it on pull_request
      const event = pr < 120 ? 'pull_request' : 'pull_request_target';
      return checks.some((c) => c.name === 'personal-data' && c.event === event && c.bucket === 'pass') && checks.every((c) => c.bucket === 'pass' || c.bucket === 'skipping');
    },
    // gh pr view --json files stops at 100 files; a renamed file counts at its old path too
    prFiles: (pr) =>
      run(['api', '--paginate', `repos/{owner}/{repo}/pulls/${pr}/files`, '--jq', '.[] | .filename, (.previous_filename // empty)']).split('\n').filter(Boolean),
    prHead: (pr) => json(pr, 'view', 'headRefOid').headRefOid,
    prMergeCommit: (pr) => json(pr, 'view', 'mergeCommit').mergeCommit?.oid ?? '',
  };
}

function finished(file: string, text: string): boolean {
  try {
    if (file.endsWith('.jsonl')) {
      // every line parses, the run ended on a completed turn, and that last turn said something
      const events = text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      return events.at(-1)?.type === 'turn.completed' &&
        events.slice(events.findLastIndex((e) => e.type === 'turn.started') + 1).some((e) => e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string' && e.item.text.trim() !== '');
    }
    const j = JSON.parse(text);
    const out = j.result ?? j.response;
    return !j.is_error && typeof out === 'string' && out.trim() !== '';
  } catch {
    return false;
  }
}

// Every first-parent commit from fromSha to `to` must be a PR merge (merge commit or squash), so nothing reaches prod around a ledger.
export type Merged = { pr: number; sha: string };
export function prsBetween(fromSha: string, git: (args: string[]) => string = sh('git'), to = 'HEAD'): Merged[] {
  let out: string;
  try {
    out = git(['log', '--first-parent', '--format=%H%x00%p%x00%s', `${fromSha}..${to}`]);
  } catch {
    throw new Error(`pipeline: ${fromSha} is not in local history; git fetch first`);
  }
  return out.split('\n').filter(Boolean).map((l) => {
    const [h, parents, subject] = l.split('\0') as [string, string, string];
    // a merge commit (two parents) names its PR first; a squash (one parent) only in its trailing (#N)
    const m = parents.split(' ').length === 2 ? subject.match(/^Merge pull request #(\d+)/) : subject.match(/\(#(\d+)\)$/);
    if (!m) throw new Error(`pipeline: commit ${h} is not a PR merge`);
    return { pr: Number(m[1]), sha: h };
  });
}

export function loadLedgers(dir = '.superpowers/pipeline'): Ledger[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => parseLedger(join(dir, f), readFileSync(join(dir, f), 'utf8')));
}

export type Deps = { ev: Evidence; git?: (args: string[]) => string; dir?: string };

// An evidence failure becomes a problem and a failing answer, so every other ledger and PR is still checked.
function failClosed(ev: Evidence, errors: string[]): Evidence {
  const g = <T>(fallback: T, f: () => T) => {
    try { return f(); } catch (e) { errors.push(`pipeline: evidence failed: ${(e as Error).message}`); return fallback; }
  };
  return {
    seatHash: (p, s) => g(null, () => ev.seatHash(p, s)),
    prMerged: (n) => g(false, () => ev.prMerged(n)),
    prChecksGreen: (n) => g(false, () => ev.prChecksGreen(n)),
    prFiles: (n) => g(['app-ios/', 'server/'], () => ev.prFiles(n)),
    prHead: (n) => g('', () => ev.prHead(n)),
    prMergeCommit: (n) => g('', () => ev.prMergeCommit(n)),
  };
}

export function runCli(argv: string[], deps: Deps): string[] {
  const errors: string[] = [];
  return [...runChecks(argv, { ...deps, ev: failClosed(deps.ev, errors) }), ...errors];
}

// The PRs merged since the previous release: the highest vX.Y.Z tag (other than this one) reachable from `to`.
export function releasePrs(version: string, to: string, git: (args: string[]) => string = sh('git')): Merged[] {
  const num = (t: string) => t.slice(1).split('.').map(Number);
  const cmp = (a: string, b: string) => { const [x, y] = [num(a), num(b)]; return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!; };
  // annotated tags only (a local lightweight tag is no release), below this version
  // and published: a local tag whose push failed is no release
  const remote = new Set(git(['ls-remote', '--tags', 'origin']).split('\n').map((l) => l.trim().replace(/\s+refs\/tags\//, ' ')));
  const tags = git(['for-each-ref', '--merged', to, '--format=%(objecttype) %(objectname) %(refname:short)', 'refs/tags/v*']).split('\n')
    .flatMap((l) => { const [type, sha, t] = l.trim().split(' '); return type === 'tag' && /^v\d+\.\d+\.\d+$/.test(t ?? '') && cmp(t!, `v${version}`) < 0 && remote.has(`${sha} ${t}`) ? [t!] : []; });
  const prev = tags.sort(cmp).at(-1);
  if (!prev) throw new Error(`pipeline: no release tag before v${version} reachable from ${to}`);
  return prsBetween(prev, git, to);
}

function runChecks(argv: string[], deps: Deps): string[] {
  const [mode, arg, flag, through] = argv;
  if (mode === 'ledger' && arg) {
    const l = parseLedger(arg, readFileSync(arg, 'utf8'));
    // resolved only when an n/a needs proof; on a release PR branch (unmerged commits) there is none
    const prs = () => { try { return releasePrs(l.release!, 'HEAD', deps.git).map((m) => m.pr); } catch { return undefined; } };
    return checkLedger(l, deps.ev, flag === '--through' ? through : undefined, l.kind === 'release' ? prs : undefined);
  }
  // a squash subject's (#N) is only a claim: N's merge commit on GitHub must be that commit
  const merges = (ms: Merged[]) => ms.flatMap(({ pr, sha }) => (deps.ev.prMergeCommit(pr) === sha ? [] : [`pipeline: commit ${sha} is not PR #${pr}'s merge`]));
  if (mode === 'release' && arg) {
    const ms = releasePrs(arg, flag ?? 'HEAD', deps.git);
    return [...checkRelease(arg, loadLedgers(deps.dir), deps.ev, ms.map((m) => m.pr)), ...merges(ms)];
  }
  if (mode === 'deploy' && arg) {
    const prs = prsBetween(arg, deps.git, flag ?? 'HEAD');
    // an empty range is the live release itself or a checkout behind it, which would downgrade prod
    if (!prs.length) return ['pipeline: deploy: no PR merged since the live release (HEAD at or behind it); a rollback is the owner\'s'];
    return [...checkDeploy(prs.map((m) => m.pr), loadLedgers(deps.dir), deps.ev), ...merges(prs)];
  }
  if (mode === 'merge' && /^\d+$/.test(arg ?? '')) return checkMerge(Number(arg), loadLedgers(deps.dir), deps.ev);
  throw new Error('pipeline: usage: pipeline-check.ts ledger <path> [--through <stage>] | release <x.y.z> [<commit>] | deploy <fromSha> [<commit>] | merge <pr>');
}

function main() {
  try {
    const problems = runCli(process.argv.slice(2), { ev: ghEvidence() });
    if (problems.length) {
      console.error(problems.join('\n'));
      process.exit(1);
    }
    console.log('pipeline: ok');
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

if (import.meta.main) main();
