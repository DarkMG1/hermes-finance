import type { ReceiptReadOutput } from '@hermes/shared';
import type { Deps } from './deps.ts';
import { ApiError } from './errors.ts';
import { AI_SPENT } from './chat/anthropic.ts';

export type ReadResult = ReceiptReadOutput & { model: string };
export interface ReceiptReader { read(jpeg: Buffer): Promise<ReadResult> }
export class ReaderError extends Error {
  code: string;
  constructor(code: string) { super(code); this.name = 'ReaderError'; this.code = code; }
}

type ReadState = { active: Set<string>; cooldown: Map<string, number>; running: number; waiting: (() => void)[] };
const reads = new WeakMap<Deps['db'], ReadState>();
const MAX_RUNNING = 2;
const MAX_WAITING = 20;
const MAX_PER_DAY = 200;

export async function readReceipt(deps: Deps, key: string, jpeg: Buffer, automatic = false): Promise<ReadResult> {
  if (!deps.receiptReader) throw new ApiError(503, 'READER_NOT_CONFIGURED', 'receipt reading is not set up');
  let state = reads.get(deps.db);
  if (!state) { state = { active: new Set(), cooldown: new Map(), running: 0, waiting: [] }; reads.set(deps.db, state); }
  const now = deps.now().getTime();
  for (const [id, until] of state.cooldown) if (until <= now) state.cooldown.delete(id);
  if (state.active.has(key)) throw new ApiError(409, 'READ_IN_PROGRESS', 'this receipt is already being read');
  if (state.cooldown.has(key)) throw new ApiError(429, 'READ_COOLDOWN', 'wait 30 seconds before reading this receipt again');
  // every paid read in the last 24 hours counts (and the ones in flight), so new receipt ids or a restart can't add reads past the limit
  const day = deps.db.prepare("SELECT COUNT(*) FROM ai_usage WHERE feature = 'receipt' AND at > ?").pluck().get(new Date(now - 86_400_000).toISOString()) as number;
  if (day + state.running + state.waiting.length >= MAX_PER_DAY) throw new ApiError(429, 'READ_LIMIT', `at most ${MAX_PER_DAY} receipt reads a day; try again later`);
  if (state.running >= MAX_RUNNING && state.waiting.length >= MAX_WAITING) throw new ApiError(429, 'READ_BUSY', 'too many receipts are being read; try again shortly');
  state.active.add(key);
  const s = state;
  try {
    if (s.running < MAX_RUNNING) s.running += 1; else await new Promise<void>((resolve) => s.waiting.push(resolve));
    try {
      return await deps.receiptReader.read(jpeg);
    } finally {
      // hands the slot straight to the next waiter, so no new caller slips in between
      const next = s.waiting.shift();
      if (next) next(); else s.running -= 1;
    }
  } catch (e) {
    if (e instanceof ReaderError && Object.hasOwn(AI_SPENT, e.code)) throw new ApiError(402, e.code, AI_SPENT[e.code]!);
    throw e;
  } finally {
    s.active.delete(key);
    if (!automatic) s.cooldown.set(key, deps.now().getTime() + 30_000);
  }
}
