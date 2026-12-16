import type { Deps } from './deps.ts';
import { syncPrices } from './prices.ts';
import { syncAll } from './sync/run.ts';

// Returns stop(): clears the timers and resolves once any in-flight scheduled sync has finished.
export function startScheduler(deps: Deps): () => Promise<void> {
  let inFlight = Promise.resolve();
  const tick = () => {
    const sync = syncAll(deps).then(() => syncPrices(deps)).catch((e: unknown) => console.error(`[hermes] scheduled sync crashed ${(e as Error).name}`));
    inFlight = inFlight.then(() => sync);
  };
  const timer = setInterval(tick, deps.config.syncIntervalMs).unref();
  const first = setTimeout(tick, 5_000).unref();
  return () => { clearInterval(timer); clearTimeout(first); return inFlight; };
}
