import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { findMessagePersonalData, formatFinding, loadLists } from './check-personal-data.ts';
import { scanCommit } from './pre-push.ts';

type Texts = { path: string; content: string }[];
type Obj = { title?: unknown; body?: unknown; head?: { ref?: unknown; sha: string }; base: { sha: string }; comment?: { body?: unknown }; pull_request?: Obj };

export function eventTexts(event: unknown): { texts: Texts; range: [string, string] | null } {
  const e = (event ?? {}) as Partial<Obj>;
  const pr = e.pull_request;
  const pairs: [string, unknown][] = pr
    ? [['PR title', pr.title], ['PR body', pr.body], ['branch name', pr.head?.ref]]
    : [['comment', e.comment?.body]];
  return {
    texts: pairs.flatMap(([path, content]) => (typeof content === 'string' ? [{ path, content }] : [])),
    range: pr ? [pr.base.sha, pr.head!.sha] : null,
  };
}

function main(): void {
  try {
    const { terms } = loadLists(); // no allowlist in CI
    const git = (a: string[]) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
    const { texts, range } = eventTexts(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8')));
    const out = texts.flatMap((t) => findMessagePersonalData(t.content, terms).map((f) => formatFinding({ ...f, path: t.path })));
    if (range) for (const sha of git(['rev-list', `${range[0]}..${range[1]}`]).split('\n').filter(Boolean)) out.push(...scanCommit(sha, git, terms));
    for (const l of out) console.log(l);
    if (out.length) process.exit(1);
    console.log('personal-data CI: clean');
  } catch (e) {
    console.log(`personal-data CI: failed closed: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
