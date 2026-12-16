import type { FastifyInstance } from 'fastify';
import type { Bank } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { idempotentAsync } from '../idempotency.ts';
import { syncAll } from '../sync/run.ts';

export function listBanks(deps: Deps): Bank[] {
  return deps.db.prepare(`SELECT id AS itemId, institution_name AS institutionName, status, last_synced_at AS lastSyncedAt, last_error_code AS lastErrorCode
    FROM items WHERE removed_at IS NULL ORDER BY institution_name`).all() as Bank[];
}

export function syncRoutes(app: FastifyInstance, deps: Deps): void {
  app.post('/v1/sync', async (req, reply) => {
    const r = await idempotentAsync(deps, req, async () => {
      const items = await syncAll(deps);
      // a sync that found another one already running did nothing; a retry with the same key must run again
      return { status: 200, body: { items }, final: !items.some((i) => i.result === 'already_running') };
    });
    return reply.code(r.status).send(r.body);
  });
  app.get('/v1/sync/status', async () => listBanks(deps));
}
