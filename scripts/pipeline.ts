export type Kind = 'feature' | 'bugfix' | 'decision' | 'datafix' | 'release';
export const SEATS = ['mythos', 'opus', 'fable', 'astra', 'hydrogen'] as const;
export const STAGES: Record<Kind, readonly string[]> = {
  feature: ['design', 'plan', 'build', 'gates', 'review', 'fixes', 'pr', 'ci', 'device', 'merge', 'records'],
  bugfix: ['reproduce', 'rootcause', 'test', 'fix', 'gates', 'review', 'fixes', 'pr', 'ci', 'device', 'merge', 'records'],
  decision: ['recon', 'options', 'decide', 'ruling'],
  datafix: ['backup', 'dryrun', 'approve', 'apply', 'verify'],
  release: ['bump', 'merge', 'deploy', 'health', 'device', 'tag', 'notes', 'records'],
};
export const OWNER_STAGES: ReadonlySet<string> = new Set(['design', 'decide', 'approve', 'device', 'merge', 'tag']);

export type Stage = { id: string; mark: 'x' | ' ' | '-'; text: string };
export type OwnerOk = { stage: string; at: string; note: string };
export type Ledger = { path: string; kind: Kind; release: string | null; pr: number | null; stages: Stage[]; owner: OwnerOk[] };
export type Evidence = {
  seatHash(ledgerPath: string, seat: string): string | null;
  prMerged(pr: number): boolean;
  prChecksGreen(pr: number): boolean;
  prTouchesApp(pr: number): boolean;
};

const STAGE_LINE = /^- \[([x \-])\] ([\w-]+):[ \t]*(.*)$/;
const OWNER_LINE = /^owner-ok (\S+) (\S+) "(.*)"\s*$/;
const NEEDS_RELEASE = new Set<Kind>(['feature', 'bugfix', 'release']);

export function parseLedger(path: string, text: string): Ledger {
  const head: Record<string, string> = {};
  const stages: Stage[] = [];
  const owner: OwnerOk[] = [];
  for (const line of text.split(/\r?\n/)) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(STAGE_LINE))) stages.push({ id: m[2]!, mark: m[1] as Stage['mark'], text: m[3]!.trim() });
    else if ((m = line.match(OWNER_LINE))) owner.push({ stage: m[1]!, at: m[2]!, note: m[3]! });
    else if ((m = line.match(/^(kind|release|pr):(.*)$/))) {
      const key = m[1]!;
      if (key in head) throw new Error(`pipeline: ${path}: duplicate ${key}: line`);
      head[key] = m[2]!.trim();
    }
  }
  if (head.pr !== undefined && !/^\d+$/.test(head.pr)) throw new Error(`pipeline: ${path}: malformed pr: line`);
  const kind = head.kind ?? null;
  const release = head.release || null;
  const pr = head.pr === undefined ? null : Number(head.pr);
  if (!kind || !Object.hasOwn(STAGES, kind)) throw new Error(`pipeline: ${path}: missing or unknown kind`);
  if (NEEDS_RELEASE.has(kind as Kind) && !release) throw new Error(`pipeline: ${path}: ${kind} ledger needs a release: line`);
  return { path, kind: kind as Kind, release, pr, stages, owner };
}

export function checkLedger(l: Ledger, ev: Evidence, through?: string): string[] {
  const order = STAGES[l.kind];
  const last = through === undefined ? order.length - 1 : order.indexOf(through);
  if (last < 0) throw new Error(`pipeline: ${l.path}: ${through} is not a ${l.kind} stage`);
  const out: string[] = [];
  const p = (msg: string) => out.push(`pipeline: ${l.path}: ${msg}`);
  for (const s of l.stages) if (!order.includes(s.id)) p(`unknown stage ${s.id}`);
  const ok = (id: string) => l.owner.some((o) => o.stage === id);
  for (const id of order.slice(0, last + 1)) {
    const found = l.stages.filter((s) => s.id === id);
    if (found.length === 0) { p(`${id} missing`); continue; }
    if (found.length > 1) { p(`${id} duplicated`); continue; }
    const s = found[0]!;
    if (s.mark === ' ') { p(`${id} not done`); continue; }
    if (s.mark === '-') {
      const appFree = id === 'device' && s.text === 'n/a' && l.pr !== null && !ev.prTouchesApp(l.pr);
      if (!appFree && !ok(`waive-${id}`)) { p(`${id} waived without owner-ok waive-${id}`); continue; }
    } else if (OWNER_STAGES.has(id) && !ok(id)) p(`${id} needs owner-ok`);
    if (id === 'review') checkReview(l, s, p, ev);
    if (s.mark !== 'x') continue;
    if (id === 'ci') {
      if (l.pr === null) p('ci needs pr');
      else if (!ev.prChecksGreen(l.pr)) p('ci checks not green');
    } else if (id === 'merge') {
      if (l.pr === null) { if (l.kind !== 'release') p('merge needs pr'); }
      else if (!ev.prMerged(l.pr)) p('merge PR not merged');
    }
  }
  return out;
}

function checkReview(l: Ledger, s: Stage, p: (m: string) => void, ev: Evidence) {
  let required: readonly string[] = SEATS;
  if (s.mark === '-') {
    const note = l.owner.findLast((o) => o.stage === 'waive-review')?.note ?? '';
    required = (note.match(/\bseats=([\w,]+)/)?.[1] ?? '').split(',').filter(Boolean);
    if (required.length === 0 || required.some((x) => !(SEATS as readonly string[]).includes(x))) {
      p('review waiver must name seats from the seat list (seats=a,b)');
      return;
    }
  }
  const recorded = new Map([...s.text.matchAll(/\b(\w+)=([0-9a-f]{64})\b/g)].map((m) => [m[1]!, m[2]!]));
  for (const seat of required) {
    const h = recorded.get(seat);
    if (!h) p(`review missing ${seat}`);
    else if (h !== ev.seatHash(l.path, seat)) p(`review ${seat} hash mismatch`);
  }
}

const throughMerge = (l: Ledger) => (STAGES[l.kind].includes('merge') ? 'merge' : undefined);

export function checkRelease(version: string, ledgers: Ledger[], ev: Evidence): string[] {
  const mine = ledgers.filter((l) => l.release === version);
  const rel = mine.filter((l) => l.kind === 'release');
  const out = mine.filter((l) => l.kind === 'feature' || l.kind === 'bugfix').flatMap((l) => checkLedger(l, ev, 'merge'));
  if (rel.length !== 1) out.push(`pipeline: release ${version} has ${rel.length === 0 ? 'no release ledger' : `${rel.length} release ledgers`}`);
  else out.push(...checkLedger(rel[0]!, ev, 'tag'));
  return out;
}

export function checkDeploy(prs: number[], ledgers: Ledger[], ev: Evidence): string[] {
  return prs.filter((n) => n > 117).flatMap((n) => {
    const ls = ledgers.filter((x) => x.pr === n);
    return ls.length ? ls.flatMap((l) => checkLedger(l, ev, throughMerge(l))) : [`pipeline: PR #${n} has no ledger`];
  });
}
