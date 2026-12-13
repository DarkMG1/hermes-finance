import { appendFileSync, readFileSync } from 'node:fs';
import { STAGES, parseLedger } from './pipeline.ts';

export function ownerOkLine(stage: string, note: string, now: Date = new Date()): string {
  return `owner-ok ${stage} ${now.toISOString()} "${note}"`;
}

export function appendOwnerOk(path: string, stage: string, note: string, now?: Date): string {
  if (note.includes('"') || /[\r\n]/.test(note)) throw new Error('pipeline: note must be one line without double quotes');
  const l = parseLedger(path, readFileSync(path, 'utf8'));
  if (!STAGES[l.kind].includes(stage.replace(/^waive-/, ''))) throw new Error(`pipeline: ${stage} is not a ${l.kind} stage`);
  const line = ownerOkLine(stage, note, now);
  appendFileSync(path, `${readFileSync(path, 'utf8').endsWith('\n') ? '' : '\n'}${line}\n`);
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
