import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { findMessagePersonalData, formatFinding, loadLists } from './check-personal-data.ts';
import { scanCommit, scanTag } from './pre-push.ts';

type Texts = { path: string; content: string }[];
type Ev = {
  pull_request?: { title?: unknown; body?: unknown; head?: { ref?: unknown; sha?: unknown }; base?: { sha?: unknown } };
  issue?: { title?: unknown; body?: unknown };
  comment?: { body?: unknown };
  review?: { body?: unknown };
  release?: { name?: unknown; body?: unknown; tag_name?: unknown };
  ref?: unknown; before?: unknown; after?: unknown; deleted?: unknown; forced?: unknown;
  repository?: { default_branch?: unknown };
};
const bad = (why: string) => new Error(`personal-data check: malformed event, ${why}`);

export function eventTexts(event: unknown): { texts: Texts; range: [string, string] | null } {
  if (typeof event !== 'object' || event === null) throw bad('not an object');
  const e = event as Ev;
  let pairs: [string, unknown][];
  let range: [string, string] | null = null;
  // comment and review events also carry pull_request/issue, so they are matched first
  if (e.comment) pairs = [['comment', e.comment.body]];
  else if (e.review) pairs = [['review', e.review.body]];
  else if (e.pull_request) {
    const { title, body, head, base } = e.pull_request;
    if (typeof head?.ref !== 'string' || typeof head.sha !== 'string' || typeof base?.sha !== 'string') throw bad('pull_request lacks head or base');
    pairs = [['PR title', title], ['PR body', body], ['branch name', head.ref]];
    range = [base.sha, head.sha];
  } else if (e.issue) pairs = [['issue title', e.issue.title], ['issue body', e.issue.body]];
  else if (e.release) pairs = [['release name', e.release.name], ['release notes', e.release.body], ['tag name', e.release.tag_name]];
  else if (typeof e.ref === 'string') {
    // a push: the ref name, and the commits it adds; a new or force-pushed ref (whose old tip the clone may lack): those not on the default branch
    const { before, after, deleted } = e;
    const main = e.repository?.default_branch;
    if (typeof before !== 'string' || typeof after !== 'string' || typeof main !== 'string') throw bad('push lacks before, after or repository');
    // ranged from itself, a force-push to the default branch would scan nothing
    if (e.forced === true && e.ref === `refs/heads/${main}`) throw bad('force-push to the default branch');
    pairs = [['ref name', e.ref.replace(/^refs\/(heads|tags)\//, '')]];
    if (deleted !== true) range = [/^0+$/.test(before) || e.forced === true ? `refs/remotes/origin/${main}` : before, after];
  } else throw bad('no scannable text');
  return { texts: pairs.flatMap(([path, content]) => (typeof content === 'string' ? [{ path, content }] : [])), range };
}

export function scanEvent(event: unknown, git: (a: string[]) => string, terms: string[]): string[] {
  if (!terms.length) throw new Error('personal-data check: denylist is empty');
  const { texts, range } = eventTexts(event); // no allowlist in CI
  const out = texts.flatMap((t) => findMessagePersonalData(t.content, terms, undefined, t.path).map(formatFinding));
  if (range) for (const sha of git(['rev-list', `${range[0]}..${range[1]}`]).split('\n').filter(Boolean)) out.push(...scanCommit(sha, git, terms, undefined, true, false));
  // an annotated tag's tagger and message, as pre-push scans them
  const e = event as Ev;
  if (typeof e.ref === 'string' && e.ref.startsWith('refs/tags/') && e.deleted !== true && typeof e.after === 'string') out.push(...scanTag(e.after, git, terms).out);
  return out;
}

function main(): void {
  try {
    const { terms } = loadLists();
    const git = (a: string[]) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
    const out = scanEvent(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8')), git, terms);
    for (const l of out) console.log(l);
    if (out.length) process.exit(1);
    console.log('personal-data CI: clean');
  } catch (e) {
    const m = (e as Error).message;
    console.log(m.startsWith('personal-data check:') ? m : `personal-data check: failed closed: ${m}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
