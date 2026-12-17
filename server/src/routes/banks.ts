import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { CreateLinkSessionBody } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { ApiError } from '../errors.ts';
import { parseBody } from '../validate.ts';
import { idempotentAsync } from '../idempotency.ts';
import { decryptToken, encryptToken } from '../crypto.ts';
import { syncItem } from '../sync/run.ts';
import { PlaidError, type LinkTokenOpts } from '../plaid/port.ts';
import { listBanks } from './sync.ts';

const SESSION_TTL_MS = 30 * 60 * 1000;
const GONE = new Set(['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN']);
// Plaid's lifetime limit counts removed Items too
const itemsUsed = (deps: Deps) => deps.db.prepare('SELECT COUNT(*) FROM items').pluck().get() as number;

const itemLimitReached = (deps: Deps) =>
  new ApiError(409, 'ITEM_LIMIT_REACHED', `all ${deps.config.plaidItemLimit} Plaid bank links are used`);

function bankById(deps: Deps, itemId: string) {
  const b = listBanks(deps).find((x) => x.itemId === itemId);
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'bank not found');
  return b;
}

export function bankRoutes(app: FastifyInstance, deps: Deps): void {
  const { db } = deps;
  const completing = new Map<string, ReturnType<typeof idempotentAsync>>();

  app.get('/v1/banks', async () => listBanks(deps));
  app.get('/v1/plaid/items', async () => ({ used: itemsUsed(deps), limit: deps.config.plaidItemLimit }));

  app.delete<{ Params: { id: string } }>('/v1/banks/:id', async (req, reply) => {
    const r = await idempotentAsync(deps, req, async () => {
      const item = db.prepare('SELECT access_token_enc, removed_at FROM items WHERE id = ?').get(req.params.id) as { access_token_enc: string; removed_at: string | null } | undefined;
      if (!item) throw new ApiError(404, 'NOT_FOUND', 'bank not found');
      if (!item.removed_at) {
        // already gone at Plaid: mark it removed here too
        await deps.plaid.itemRemove(decryptToken(item.access_token_enc, deps.config.tokenKey))
          .catch((e) => { if (!(e instanceof PlaidError && GONE.has(e.code))) throw e; });
        db.transaction(() => {
          if (!db.prepare('UPDATE items SET removed_at = ? WHERE id = ? AND access_token_enc = ? AND removed_at IS NULL')
            .run(deps.now().toISOString(), req.params.id, item.access_token_enc).changes) return;
          db.prepare('UPDATE accounts SET hidden = 1, hidden_by_removal = 1 WHERE item_id = ? AND hidden = 0').run(req.params.id);
          // its bills end now, as a stream Plaid stopped does, instead of lingering until they miss two charges
          db.prepare('UPDATE recurring_streams SET is_active = 0 WHERE item_id = ?').run(req.params.id);
        })();
      }
      return { status: 200, body: { ok: true } };
    });
    return reply.code(r.status).send(r.body);
  });

  app.post('/v1/plaid/link-sessions', async (req, reply) => {
    const body = parseBody(CreateLinkSessionBody, req.body);
    const r = await idempotentAsync(deps, req, async () => {
      let opts: LinkTokenOpts = { mode: 'create' };
      if (body.mode === 'create' && itemsUsed(deps) >= deps.config.plaidItemLimit) throw itemLimitReached(deps);
      if (body.mode === 'update') {
        const item = db.prepare('SELECT access_token_enc, investments_status FROM items WHERE id = ? AND removed_at IS NULL').get(body.itemId) as
          { access_token_enc: string; investments_status: string | null } | undefined;
        if (!item) throw new ApiError(404, 'NOT_FOUND', 'bank not found');
        opts = {
          mode: 'update', accessToken: decryptToken(item.access_token_enc, deps.config.tokenKey),
          addInvestments: item.investments_status === 'consent_required',
        };
      }
      const link = await deps.plaid.createLinkToken(opts);
      const id = randomUUID();
      const expiresAt = new Date(Math.min(Date.parse(link.expiration) || Infinity, deps.now().getTime() + SESSION_TTL_MS)).toISOString();
      db.prepare('INSERT INTO link_sessions (id, link_token, mode, item_id, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, link.linkToken, body.mode, body.mode === 'update' ? body.itemId : null, expiresAt);
      return { status: 201, body: { sessionId: id, url: link.hostedLinkUrl, expiresAt } };
    });
    return reply.code(r.status).send(r.body);
  });

  app.post<{ Params: { id: string } }>('/v1/plaid/link-sessions/:id/complete', async (req, reply) => {
    const s = db.prepare('SELECT * FROM link_sessions WHERE id = ?').get(req.params.id) as
      { id: string; link_token: string; mode: 'create' | 'update'; item_id: string | null; expires_at: string; completed_at: string | null } | undefined;
    if (!s) throw new ApiError(404, 'NOT_FOUND', 'link session not found');
    const expired = Date.parse(s.expires_at) < deps.now().getTime();

    const complete = async () => {
      if (s.completed_at && s.item_id) return { status: 200, body: bankById(deps, s.item_id) };
      const result = await deps.plaid.getLinkResult(s.link_token);
      if (expired && result.status !== 'complete') throw new ApiError(410, 'LINK_SESSION_EXPIRED', 'link session expired; start again');
      if (result.status === 'pending') return { status: 202, body: { code: 'LINK_PENDING', message: 'bank linking not finished yet' } };
      if (result.status === 'exited') throw new ApiError(409, 'LINK_EXITED', 'bank linking was cancelled');

      let itemId = s.item_id;
      if (s.mode === 'create') {
        if (!result.publicToken) throw new ApiError(502, 'LINK_NO_TOKEN', 'Plaid returned no token');
        const ex = await deps.plaid.exchangePublicToken(result.publicToken);
        const enc = encryptToken(ex.accessToken, deps.config.tokenKey);
        itemId = db.transaction(() => {
          const existing = db.prepare('SELECT id FROM items WHERE plaid_item_id = ?').get(ex.itemId) as { id: string } | undefined;
          // checked again here, atomically: two links started below the limit can't both add an Item
          if (!existing && itemsUsed(deps) >= deps.config.plaidItemLimit) return null;
          const id = existing?.id ?? randomUUID();
          if (existing) {
            db.prepare("UPDATE items SET access_token_enc = ?, status = 'ok', last_error_code = NULL, removed_at = NULL WHERE id = ?").run(enc, id);
            db.prepare('UPDATE accounts SET hidden = 0, hidden_by_removal = 0 WHERE item_id = ? AND hidden_by_removal = 1').run(id);
          }
          else db.prepare('INSERT INTO items (id, plaid_item_id, institution_name, access_token_enc) VALUES (?, ?, ?, ?)').run(id, ex.itemId, result.institutionName ?? 'Bank', enc);
          db.prepare('UPDATE link_sessions SET item_id = ?, completed_at = ? WHERE id = ?').run(id, deps.now().toISOString(), s.id);
          return id;
        })();
        if (!itemId) {
          await deps.plaid.itemRemove(ex.accessToken).catch(() => console.error(`[hermes] removing Plaid item ${ex.itemId} over the limit failed: remove it by hand`));
          throw itemLimitReached(deps);
        }
      } else {
        if (!itemId) throw new Error('update session without item');
        db.transaction(() => {
          const live = db.prepare(`UPDATE items SET status = 'ok', last_error_code = NULL,
            investments_status = NULLIF(investments_status, 'consent_required') WHERE id = ? AND removed_at IS NULL`).run(itemId).changes;
          if (!live) throw new ApiError(404, 'NOT_FOUND', 'bank not found');
          db.prepare('UPDATE link_sessions SET completed_at = ? WHERE id = ?').run(deps.now().toISOString(), s.id);
        })();
      }
      await syncItem(deps, itemId);
      return { status: 200, body: bankById(deps, itemId) };
    };
    const r = await idempotentAsync(deps, req, () => {
      // Plaid's public token is single-use even when callers supply different keys.
      const pending = completing.get(s.id);
      if (pending) return pending;
      const promise = complete().finally(() => completing.delete(s.id));
      completing.set(s.id, promise);
      return promise;
    });
    return reply.code(r.status).send(r.body);
  });
}
