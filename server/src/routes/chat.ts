import type { FastifyInstance } from 'fastify';
import { RenameChatBody, SendChatBody } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { ApiError } from '../errors.ts';
import { idempotentWrite } from '../idempotency.ts';
import { parseBody } from '../validate.ts';
import { answer, type ChatEvent } from '../chat/agent.ts';
import { usage } from '../chat/anthropic.ts';
import { addUserMessage, chatUsesProfile, createChat, deleteChat, dropFailedTail, findByClientId, getChat, listChats, renameChat, startAssistant } from '../chat/store.ts';

type Running = { ac: AbortController; done: Promise<unknown>; clientId: string; messageId: string };
type ChatParams = { Params: { id: string } };
type ProfileQuery = { Querystring: { profileUnlocked?: string } };
const busyChats = new WeakMap<Deps['db'], Map<string, Running>>();

export function chatRoutes(app: FastifyInstance, deps: Deps): void {
  const { db } = deps;
  const busy = busyChats.get(db) ?? new Map<string, Running>();
  // a restart mid-answer leaves rows no one will finish
  if (!busyChats.has(db)) db.prepare("UPDATE chat_messages SET status = 'failed', error_code = 'INTERRUPTED' WHERE status = 'streaming'").run();
  busyChats.set(db, busy);

  const exists = db.prepare('SELECT 1 FROM chat_conversations WHERE id = ?');
  const notFound = () => new ApiError(404, 'NOT_FOUND', 'chat not found');
  const chatBusy = () => new ApiError(409, 'CHAT_BUSY', 'an answer is still being written');

  app.get<ProfileQuery>('/v1/chats', async (req) => listChats(db, req.query.profileUnlocked !== '1'));

  app.post('/v1/chats', async (req, reply) => {
    const r = idempotentWrite(deps, req, () => ({ status: 201, body: createChat(db, deps.now().toISOString()) }));
    return reply.code(r.status).send(r.body);
  });

  app.get<ChatParams & ProfileQuery>('/v1/chats/:id', async (req) => {
    const chat = getChat(db, req.params.id, req.query.profileUnlocked !== '1');
    if (!chat) throw notFound();
    return chat;
  });

  // setting a title twice is the same title: no idempotency key
  app.patch<ChatParams>('/v1/chats/:id', async (req, reply) => {
    const { title } = parseBody(RenameChatBody, req.body);
    if (!renameChat(db, req.params.id, title)) throw notFound();
    return reply.code(204).send();
  });

  app.delete<ChatParams>('/v1/chats/:id', async (req, reply) => {
    if (busy.has(req.params.id)) throw chatBusy();
    if (!deleteChat(db, req.params.id)) throw notFound();
    return reply.code(204).send();
  });

  // the only way to cut an answer short: leaving the screen or losing the connection lets it finish and save
  app.post<ChatParams & { Querystring: { clientId?: string; messageId?: string } }>('/v1/chats/:id/stop', async (req, reply) => {
    if (!exists.get(req.params.id)) throw notFound();
    const running = busy.get(req.params.id);
    const { clientId, messageId } = req.query;
    if (running && (clientId === undefined || clientId === running.clientId) && (messageId === undefined || messageId === running.messageId)) {
      running.ac.abort();
      await running.done;
    }
    return reply.code(204).send();
  });

  app.post<ChatParams>('/v1/chats/:id/messages', async (req, reply) => {
    const body = parseBody(SendChatBody, req.body);
    const chatId = req.params.id;
    if (!exists.get(chatId)) throw notFound();
    if (!deps.claude) throw new ApiError(503, 'AI_NOT_CONFIGURED', 'AI is not configured');
    // the history holds profile data Claude could repeat, and a resend could replay it
    if (!body.profileUnlocked && chatUsesProfile(db, chatId, true)) throw new ApiError(403, 'PROFILE_LOCKED', 'unlock the financial profile to go on with this chat');
    if (busy.has(chatId)) throw chatBusy();
    const prior = findByClientId(db, body.clientId);
    if (prior && prior.chatId !== chatId) throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'clientId was used in another chat');
    if (prior?.status === 'streaming') throw chatBusy();
    // a resend after a dropped connection gets the stored answer, not a second one
    const stored = prior?.status === 'done' || prior?.status === 'stopped'
      ? getChat(db, chatId)!.messages.find((m) => m.id === prior.id) : undefined;
    // each answer can run many paid rounds: two at once across all chats
    if (!stored && busy.size >= 2) throw chatBusy();
    const assistantId = stored?.id ?? db.transaction(() => {
      const now = deps.now().toISOString();
      dropFailedTail(db, chatId);
      addUserMessage(db, chatId, body.clientId, body.text, now, !body.profileUnlocked);
      return startAssistant(db, chatId, now);
    })();

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no', connection: 'keep-alive' });
    raw.flushHeaders();
    // the answer goes on after the client leaves, writing nowhere
    const send = (s: string) => { if (!raw.destroyed) raw.write(s); };
    const write = (e: ChatEvent) => send(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    if (stored) {
      for (const t of stored.tools) write({ type: 'tool', name: t.name, label: t.label ?? t.name, input: t.input });
      if (stored.text) write({ type: 'text', text: stored.text });
      write({ type: 'done', messageId: assistantId, costCents: 0, status: stored.status as 'done' | 'stopped' });
      return raw.end();
    }
    const ac = new AbortController();
    const done = answer(deps, chatId, assistantId, write, ac.signal);
    busy.set(chatId, { ac, done: done.catch(() => {}), clientId: body.clientId, messageId: assistantId });
    const keepalive = setInterval(() => send(': keepalive\n\n'), 15_000);
    try {
      await done;
    } catch (e) {
      // answer() handles Claude errors itself; anything else must not leave the row streaming or reject after hijack
      console.error(`[hermes] chat route failed ${(e as Error).name}`);
      try {
        db.prepare("UPDATE chat_messages SET status = 'failed', error_code = 'INTERNAL' WHERE id = ? AND status = 'streaming'").run(assistantId);
      } catch { /* the stream still ends with the error */ }
      write({ type: 'error', code: 'INTERNAL' });
    } finally {
      clearInterval(keepalive);
      busy.delete(chatId);
      raw.end();
    }
  });

  app.get('/v1/ai/usage', async () => ({ ...usage(db, deps.now()), capCents: deps.config.aiMonthlyCapUsd * 100 }));
}
