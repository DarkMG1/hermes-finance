import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { STAGES, parseLedger } from './pipeline.ts';

// the ledger's file name binds the stamp to it, so a ledger copied as a template carries no valid stamps;
// a device or merge stamp also records the commit the owner checked
export function ownerOkLine(stage: string, ledger: string, note: string, now: Date = new Date(), head?: string): string {
  return `owner-ok ${stage} ${now.toISOString()} ${basename(ledger)}${head ? ` head=${head}` : ''} "${note}"`;
}

const gitHead = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

export function appendOwnerOk(path: string, stage: string, note: string, now?: Date, head: () => string = gitHead): string {
  if (note.includes('"') || /[\r\n]/.test(note)) throw new Error('pipeline: note must be one line without double quotes');
  if (/\s/.test(basename(path))) throw new Error('pipeline: ledger file name must have no spaces');
  const text = readFileSync(path, 'utf8');
  const l = parseLedger(path, text);
  if (!STAGES[l.kind].includes(stage.replace(/^waive-/, ''))) throw new Error(`pipeline: ${stage} is not a ${l.kind} stage`);
  const line = ownerOkLine(stage, path, note, now, stage === 'device' || stage === 'merge' ? head() : undefined);
  appendFileSync(path, `${text.endsWith('\n') ? '' : '\n'}${line}\n`);
  return line;
}

function main() {
  const [path, stage, note] = process.argv.slice(2);
  if (!path || !stage || note === undefined) {
    console.error('usage: node scripts/owner-ok.ts <ledger> <stage|waive-stage> "<note>"');
    process.exit(2);
  }
  try {
    console.log(appendOwnerOk(path, stage, note));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

if (import.meta.main) main();
