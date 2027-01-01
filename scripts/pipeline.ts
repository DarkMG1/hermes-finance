export type Kind = 'feature' | 'bugfix' | 'decision' | 'datafix' | 'release';
export const SEATS = ['astra', 'hydrogen'] as const;
export const LEGACY_SEATS = ['mythos', 'opus', 'fable', ...SEATS] as const;
export const STAGES: Record<Kind, readonly string[]> = {
  feature: ['design', 'plan', 'build', 'gates', 'review', 'fixes', 'pr', 'ci', 'device', 'merge', 'records'],
  bugfix: ['reproduce', 'rootcause', 'test', 'fix', 'gates', 'review', 'fixes', 'pr', 'ci', 'device', 'merge', 'records'],
  decision: ['recon', 'options', 'decide', 'ruling'],
  datafix: ['backup', 'dryrun', 'approve', 'apply', 'verify', 'records'],
  release: ['bump', 'merge', 'deploy', 'health', 'device', 'tag', 'notes', 'records'],
};

export type Stage = { id: string; mark: 'x' | ' ' | '-'; text: string };
export type Ledger = { path: string; kind: Kind; release: string | null; pr: number | null; stages: Stage[] };
export type Evidence = {
  seatHash(ledgerPath: string, seat: string): string | null;
  prMerged(pr: number): boolean;
  prChecksGreen(pr: number): boolean;
  prFiles(pr: number): string[];
  prHead(pr: number): string;
  prMergeCommit(pr: number): string;
};

const STAGE_LINE = /^- \[([x \-])\] ([\w-]+):[ \t]*(.*)$/;
const NEEDS_RELEASE = new Set<Kind>(['feature', 'bugfix', 'release']);
// a stage marked `[-] <id>: n/a` needs no waiver when none of the PRs touched these folders
// (deploy.sh also ships package.json, package-lock.json and .nvmrc)
const SHIPPED = ['server/', 'shared/', 'ops/', 'package.json', 'package-lock.json', '.nvmrc'];
const NA: Record<string, string[]> = { device: ['app-ios/'], deploy: SHIPPED, health: SHIPPED };
// folders (ending in /) by prefix, files exactly
const under = (f: string, d: string) => (d.endsWith('/') ? f.startsWith(d) : f === d);
const HEAD = /\bhead=(`|\*\*)?([0-9a-f]{40})\1(?!\w)/;

export function parseLedger(path: string, text: string): Ledger {
  const head: Record<string, string> = {};
  const stages: Stage[] = [];
  for (const line of text.split(/\r?\n/)) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(STAGE_LINE))) stages.push({ id: m[2]!, mark: m[1] as Stage['mark'], text: m[3]!.trim() });
    else if (!stages.length && (m = line.match(/^(kind|release|pr):(.*)$/))) {
      const key = m[1]!;
      if (key in head) throw new Error(`pipeline: ${path}: duplicate ${key}: line`);
      head[key] = m[2]!.trim();
    }
  }
  if (head.pr && !/^\d+$/.test(head.pr)) throw new Error(`pipeline: ${path}: malformed pr: line`);
  if (head.release && !/^\d+\.\d+\.\d+$/.test(head.release)) throw new Error(`pipeline: ${path}: malformed release: line (x.y.z only)`);
  const kind = head.kind ?? null;
  const release = head.release || null;
  const pr = head.pr ? Number(head.pr) : null;
  if (!kind || !Object.hasOwn(STAGES, kind)) throw new Error(`pipeline: ${path}: missing or unknown kind`);
  if (NEEDS_RELEASE.has(kind as Kind) && !release) throw new Error(`pipeline: ${path}: ${kind} ledger needs a release: line`);
  return { path, kind: kind as Kind, release, pr, stages };
}

// Markdown underscores are word characters, but can also surround ledger fields.
const stageHead = (text?: string) => text?.match(/(?:\b|_)head\s*=/gi)?.length === 1 ? text.match(HEAD)?.[2] : undefined;
const reviewedHead = (l: Ledger) => stageHead(l.stages.find((s) => s.id === 'fixes' && s.mark === 'x')?.text);

// releasePrs: the PRs merged in a release ledger's release, which may prove its deploy/health/device n/a (none: no proof).
export function checkLedger(l: Ledger, ev: Evidence, through?: string, releasePrs?: () => number[] | undefined): string[] {
  const order = STAGES[l.kind];
  const last = through === undefined ? order.length - 1 : order.indexOf(through);
  if (last < 0) throw new Error(`pipeline: ${l.path}: ${through} is not a ${l.kind} stage`);
  const out: string[] = [];
  const p = (msg: string) => out.push(`pipeline: ${l.path}: ${msg}`);
  for (const s of l.stages) if (!order.includes(s.id)) p(`unknown stage ${s.id}`);
  const bound = order.includes('fixes');
  const reviewed = reviewedHead(l);
  for (const id of order.slice(0, last + 1)) {
    const found = l.stages.filter((s) => s.id === id);
    if (found.length === 0) { p(`${id} missing`); continue; }
    if (found.length > 1) { p(`${id} duplicated`); continue; }
    const s = found[0]!;
    if (s.mark === ' ') { p(`${id} not done`); continue; }
    if (id === 'review') checkReview(l, s, p, ev);
    if (s.mark === '-') {
      if (id === 'review') continue;
      const na = NA[id] && (l.kind === 'release' || id === 'device') && s.text === 'n/a';
      const prs = na ? (l.kind === 'release' ? releasePrs?.() : l.pr === null ? undefined : [l.pr]) : undefined;
      const proven = prs?.length &&
        // the release's own version bump PR edits app-ios/project.yml, which is no app change for the release device check
        !prs.some((n) => ev.prFiles(n).some((f) => NA[id]!.some((d) => under(f, d)) && !(l.kind === 'release' && id === 'device' && n === l.pr && f === 'app-ios/project.yml')));
      if (!proven && (id === 'fixes' || id === 'merge' || !/^waived:\s+\S/.test(s.text))) p(`${id} needs a valid exemption or waiver`);
      continue;
    }
    if (id === 'device') {
      if (/(?:\b|_)n\/a(?:\b|_)/i.test(s.text)) p('device n/a requires the file-verified exemption');
      else if (bound && (!reviewed || stageHead(s.text) !== reviewed)) p('device needs the reviewed head');
    }
    if (bound && id === 'fixes' && !reviewed) p('fixes needs head=<sha>');
    const open = [...s.text.matchAll(/\bopen\s*=\s*(\S*?)[,.;:!)\]"'`*_]*(?=\s|$)/gi)];
    if (id === 'fixes' && !(open.length && open.every((m) => /^0+$/.test(m[1]!)))) p('fixes needs open=0');
    if (id === 'ci') {
      if (l.pr === null) p('ci needs pr');
      else if (!ev.prChecksGreen(l.pr)) p('ci checks not green');
    } else if (id === 'merge') {
      if (l.pr === null) { if (l.kind !== 'release') p('merge needs pr'); }
      else if (!ev.prMerged(l.pr)) p('merge PR not merged');
    }
    if (bound && (id === 'ci' || id === 'merge') && l.pr !== null && reviewed && ev.prHead(l.pr) !== reviewed) p(`${id} PR head is not the reviewed head`);
  }
  return out;
}

function checkReview(l: Ledger, s: Stage, p: (m: string) => void, ev: Evidence) {
  // Keep the original evidence and waiver rules when rechecking earlier PRs for release or deploy.
  const panel: readonly string[] = l.pr !== null && l.pr > 0 && l.pr <= 132 ? LEGACY_SEATS : SEATS;
  let required = panel;
  if (s.mark === '-') {
    const seats = s.text.match(/^seats=([^|]+)\|/)?.[1]?.trim();
    required = seats?.split(/\s*,\s*/) ?? [];
    if (s.text.match(/(?:\b|_)seats\s*=/gi)?.length !== 1 || !required.length || required.some((x) => !panel.includes(x))) {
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
const coded = (l: Ledger) => l.kind === 'feature' || l.kind === 'bugfix';

// prs: every PR merged since the previous release tag, each held to the deploy rule as well
export function checkRelease(version: string, ledgers: Ledger[], ev: Evidence, prs: number[]): string[] {
  const mine = ledgers.filter((l) => l.release === version);
  const rel = mine.filter((l) => l.kind === 'release');
  const out = mine.filter(coded).flatMap((l) => checkLedger(l, ev, 'merge'));
  if (rel.length !== 1) out.push(`pipeline: release ${version} has ${rel.length === 0 ? 'no release ledger' : `${rel.length} release ledgers`}`);
  else {
    out.push(...checkLedger(rel[0]!, ev, 'tag', () => prs));
    // prs is newest first; the release device check covers only what merged up to the release PR
    const r = rel[0]!.pr;
    if (r === null) out.push('pipeline: release ledger needs pr: (the release-closing PR)');
    else if (prs.includes(r) && prs[0] !== r) out.push(`pipeline: PR #${prs[0]} merged after the release PR; bump and device-check again`);
  }
  // an empty range would prove every n/a; a tag on a stale main leaves the release's own PRs out
  if (!prs.length) out.push(`pipeline: release ${version} has no PRs since the previous release tag`);
  for (const l of mine) if (l.pr !== null && !prs.includes(l.pr)) out.push(`pipeline: PR #${l.pr} of release ${version} is not in the tagged range`);
  // a later release's PR in this range would be checked only through merge, without its own release's device check
  for (const n of prs.filter((n) => n > 117)) {
    const other = ledgers.filter((l) => l.pr === n && coded(l));
    if (other.length && other.every((l) => l.release !== version)) out.push(`pipeline: PR #${n} is in the tagged range but its ledger names release ${other[0]!.release} (move its release: line)`);
  }
  return [...new Set([...out, ...checkDeploy(prs, ledgers, ev)])];
}

export function checkDeploy(prs: number[], ledgers: Ledger[], ev: Evidence): string[] {
  return prs.filter((n) => n > 117).flatMap((n) => {
    const ls = ledgers.filter((x) => x.pr === n);
    if (!ls.length) return [`pipeline: PR #${n} has no ledger`];
    const out = ls.flatMap((l) => checkLedger(l, ev, throughMerge(l)));
    if (!ls.some(coded)) out.push(`pipeline: PR #${n} has no feature/bugfix ledger`);
    return out;
  });
}

// The merge wrapper pins the live PR head even when CI was explicitly waived.
export function checkMerge(pr: number, ledgers: Ledger[], ev: Evidence): string[] {
  const ls = ledgers.filter((l) => l.pr === pr && coded(l));
  if (!ls.length) return [`pipeline: PR #${pr} has no feature/bugfix ledger`];
  return ls.flatMap((l) => {
    const out = checkLedger(l, ev, 'device');
    if (ev.prHead(pr) !== reviewedHead(l)) out.push(`pipeline: ${l.path}: PR head is not the reviewed head`);
    return out;
  });
}
