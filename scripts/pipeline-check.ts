import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDeploy, checkLedger, checkRelease, parseLedger, type Evidence, type Ledger } from './pipeline.ts';

const sh = (cmd: string) => (args: string[]) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    // gh pr checks exits non-zero while checks are pending or failing but still prints the JSON
    const out = (e as { stdout?: unknown }).stdout;
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'checks' && typeof out === 'string' && out.trim()) return out;
    throw e;
  }
};

export function ghEvidence(run: (args: string[]) => string = sh('gh')): Evidence {
  const json = (pr: number, sub: string, field: string) => JSON.parse(run(['pr', sub, String(pr), '--json', field]));
  return {
    seatHash(ledgerPath, seat) {
      const base = join(ledgerPath.replace(/\.md$/, ''), seat);
      const file = ['.json', '.jsonl'].map((x) => base + x).find((f) => existsSync(f));
      return file ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
    },
    prMerged: (pr) => json(pr, 'view', 'state').state === 'MERGED',
    prChecksGreen(pr) {
      const checks = json(pr, 'checks', 'bucket') as { bucket: string }[];
      return checks.length > 0 && checks.every((c) => c.bucket === 'pass' || c.bucket === 'skipping');
    },
    // gh pr view --json files stops at 100 files
    prTouchesApp: (pr) =>
      run(['api', '--paginate', `repos/{owner}/{repo}/pulls/${pr}/files`, '--jq', '.[].filename']).split('\n').some((f) => f.startsWith('app-ios/')),
  };
}

export function prsBetween(fromSha: string, git: (args: string[]) => string = sh('git')): number[] {
  let out: string;
  try {
    out = git(['log', '--merges', '--format=%s', `${fromSha}..HEAD`]);
  } catch {
    throw new Error(`pipeline: ${fromSha} is not in local history; git fetch first`);
  }
  return out.split('\n').flatMap((s) => {
    const m = s.match(/^Merge pull request #(\d+)/);
    return m ? [Number(m[1])] : [];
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
    prTouchesApp: (n) => g(true, () => ev.prTouchesApp(n)),
  };
}

export function runCli(argv: string[], deps: Deps): string[] {
  const errors: string[] = [];
  return [...runChecks(argv, { ...deps, ev: failClosed(deps.ev, errors) }), ...errors];
}

function runChecks(argv: string[], deps: Deps): string[] {
  const [mode, arg, flag, through] = argv;
  if (mode === 'ledger' && arg) {
    const l = parseLedger(arg, readFileSync(arg, 'utf8'));
    return checkLedger(l, deps.ev, flag === '--through' ? through : undefined);
  }
  if (mode === 'release' && arg) return checkRelease(arg, loadLedgers(deps.dir), deps.ev);
  if (mode === 'deploy' && arg) return checkDeploy(prsBetween(arg, deps.git), loadLedgers(deps.dir), deps.ev);
  throw new Error('pipeline: usage: pipeline-check.ts ledger <path> [--through <stage>] | release <x.y.z> | deploy <fromSha>');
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
