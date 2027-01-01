import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LEGACY_SEATS } from './pipeline.ts';

export type SeatUsage = { seat: string; input: number; output: number; cacheRead: number; cacheWrite: number; usd: number | null };
type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {});

export function claudeUsage(seat: string, json: string): SeatUsage {
  const j = obj(JSON.parse(json));
  const usd = typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null;
  // modelUsage has every model the run used (helper models too); usage only the main one
  const models = Object.values(obj(j.modelUsage)).map(obj);
  if (models.length) {
    const sum = (k: string) => models.reduce((a, m) => a + n(m[k]), 0);
    return { seat, input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens'), usd };
  }
  const u = obj(j.usage);
  return { seat, input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens), usd };
}

export function agyUsage(seat: string, json: string): SeatUsage {
  const u = obj(obj(JSON.parse(json)).usage);
  return { seat, input: n(u.input_tokens), output: n(u.output_tokens) + n(u.thinking_tokens), cacheRead: n(u.cache_read_tokens), cacheWrite: 0, usd: null };
}

export function codexUsage(seat: string, jsonl: string): SeatUsage {
  const last = new Map<string, Obj>();
  let thread = '';
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    const e = obj(JSON.parse(line));
    if (typeof e.thread_id === 'string' && e.type === 'thread.started') thread = e.thread_id;
    if (e.type === 'turn.completed') last.set(typeof e.thread_id === 'string' ? e.thread_id : thread, obj(e.usage));
  }
  if (!last.size) throw new Error('no turn.completed');
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of last.values()) {
    // codex input_tokens includes cached and cache-write parts; subtract so the columns don't double count
    t.input += Math.max(0, n(u.input_tokens) - n(u.cached_input_tokens) - n(u.cache_write_input_tokens));
    t.cacheWrite += n(u.cache_write_input_tokens);
    t.output += n(u.output_tokens);
    t.cacheRead += n(u.cached_input_tokens);
  }
  return { seat, ...t, usd: null };
}

export function price(u: SeatUsage, r?: Rates): SeatUsage {
  if (u.usd !== null || !r) return u;
  return { ...u, usd: (u.input * r.input + u.output * r.output + u.cacheRead * r.cacheRead + u.cacheWrite * r.cacheWrite) / 1e6 };
}

export function table(rows: SeatUsage[]): string {
  const usd = (v: number | null) => (v === null ? '?' : v.toFixed(2));
  const line = (c: (string | number)[]) => `| ${c.join(' | ')} |`;
  const sum = (k: 'input' | 'output' | 'cacheRead' | 'cacheWrite') => rows.reduce((a, r) => a + r[k], 0);
  const known = rows.filter((r) => r.usd !== null);
  const total = known.length ? usd(known.reduce((a, r) => a + (r.usd ?? 0), 0)) + (known.length < rows.length ? '+?' : '') : '?';
  return [
    line(['seat', 'input', 'output', 'cacheRead', 'cacheWrite', 'usd']),
    line(['---', '---', '---', '---', '---', '---']),
    ...rows.map((r) => line([r.seat, r.input, r.output, r.cacheRead, r.cacheWrite, usd(r.usd)])),
    line(['total', sum('input'), sum('output'), sum('cacheRead'), sum('cacheWrite'), total]),
  ].join('\n');
}

function main() {
  const dir = process.argv[2];
  if (!dir) {
    console.log('usage: review-tokens.ts <ledger dir> [prices.json]');
    process.exit(1);
  }
  const pricesFile = process.argv[3] ?? 'docs/agents/prices.json';
  const prices: Record<string, Rates> = {};
  if (existsSync(pricesFile)) {
    try {
      const all = obj(JSON.parse(readFileSync(pricesFile, 'utf8')));
      for (const seat of LEGACY_SEATS) {
        if (!(seat in all)) continue;
        const r = obj(all[seat]);
        if (![r.input, r.output, r.cacheRead, r.cacheWrite].every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('rates');
        prices[seat] = r as Rates;
      }
    } catch {
      console.log(`pipeline: ${pricesFile}: unreadable`);
      process.exit(1);
    }
  }
  const rows: SeatUsage[] = [];
  for (const seat of LEGACY_SEATS) {
    const found = ['.json', '.jsonl'].map((x) => join(dir, seat + x)).filter(existsSync);
    if (found.length > 1) {
      console.log(`pipeline: ${dir}: ${seat} has both .json and .jsonl`);
      process.exit(1);
    }
    const file = found[0];
    if (!file) continue;
    try {
      const text = readFileSync(file, 'utf8');
      const parse = seat === 'astra' ? codexUsage : seat === 'hydrogen' ? agyUsage : claudeUsage;
      rows.push(price(parse(seat, text), prices[seat]));
    } catch {
      console.log(`pipeline: ${file}: unreadable`);
      process.exit(1);
    }
  }
  console.log(table(rows));
}

if (import.meta.main) main();
