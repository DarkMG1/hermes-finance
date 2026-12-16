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

export function readFailure(error: unknown, source: 'receipt' | 'inbox'): never {
  if (error instanceof ApiError) throw error;
  console.error(`[hermes] ${source} read failed code=${error instanceof ReaderError ? error.code : 'UNKNOWN'}`);
  throw new ApiError(502, 'READ_FAILED', "couldn't read the receipt");
}

type ReadState = { active: Map<string, boolean>; cooldown: Map<string, number>; waiting: (() => void)[] };
const reads = new WeakMap<Deps['db'], ReadState>();
export const backgroundReadPending = (db: Deps['db'], id: string) => reads.get(db)?.active.get(`inbox:${id}`) === true;
const MAX_RUNNING = 2;
const MAX_WAITING = 20;
const MAX_PER_DAY = 200;

export async function readReceipt(deps: Deps, key: string, jpeg: Buffer, automatic = false): Promise<ReadResult> {
  if (!deps.receiptReader) throw new ApiError(503, 'READER_NOT_CONFIGURED', 'receipt reading is not set up');
  let state = reads.get(deps.db);
  if (!state) { state = { active: new Map(), cooldown: new Map(), waiting: [] }; reads.set(deps.db, state); }
  const now = deps.now().getTime();
  for (const [id, until] of state.cooldown) if (until <= now) state.cooldown.delete(id);
  if (state.active.has(key)) throw new ApiError(409, 'READ_IN_PROGRESS', 'this receipt is already being read');
  if (state.cooldown.has(key)) throw new ApiError(429, 'READ_COOLDOWN', 'wait 30 seconds before reading this receipt again');
  // every paid read in the last 24 hours counts (and the ones in flight), so new receipt ids or a restart can't add reads past the limit
  const day = deps.db.prepare("SELECT COUNT(*) FROM ai_usage WHERE feature = 'receipt' AND at > ?").pluck().get(new Date(now - 86_400_000).toISOString()) as number;
  if (day + state.active.size >= MAX_PER_DAY) throw new ApiError(429, 'READ_LIMIT', `at most ${MAX_PER_DAY} receipt reads a day; try again later`);
  const { active, waiting } = state;
  if (active.size >= MAX_RUNNING + MAX_WAITING) throw new ApiError(429, 'READ_BUSY', 'too many receipts are being read; try again shortly');
  active.set(key, automatic);
  if (active.size > MAX_RUNNING) await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await deps.receiptReader.read(jpeg);
  } catch (e) {
    if (e instanceof ReaderError && Object.hasOwn(AI_SPENT, e.code)) throw new ApiError(402, e.code, AI_SPENT[e.code]!);
    throw e;
  } finally {
    active.delete(key);
    waiting.shift()?.();
    if (!automatic) state.cooldown.set(key, deps.now().getTime() + 30_000);
  }
}
