/**
 * GET /api/chat/conversations/:id reads the conversation and its newest messages in one request.
 * The real database client talks to a small stand-in for PostgREST that obeys every parameter it is
 * sent and refuses the ones it does not know, so a filter that is missing or misplaced shows.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createClient } from '@supabase/supabase-js';

const { caller, logError } = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true'; // config.ts must not ask for real settings at import
  return { caller: { wallet: '' }, logError: vi.fn() };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: logError, debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/database', () => ({ getDb: () => db }));
vi.mock('@clude/brain/features/agent-tier', () => ({
  authenticateAgent: async () => ({ id: 1, agent_id: 'agent', owner_wallet: caller.wallet }),
}));

import { chatRoutes } from '../chat.routes.js';

const OWNER = 'owner-a';
const OTHER = 'owner-b';
const ODD_OWNER = 'a,b.(c)"d" &e=+%/#?*\\é';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const minute = (n: number) => new Date(Date.UTC(2026, 2, 1, 8, n)).toISOString();

const conversation = (n: number, owner: string) => ({
  id: uuid(n), owner_wallet: owner, title: `chat ${n}`, model: 'kimi-k2-thinking', message_count: n,
  created_at: minute(0), updated_at: minute(n),
});
const CONVERSATIONS = [
  conversation(0, OWNER), conversation(20, OWNER), conversation(21, OWNER), conversation(45, OWNER),
  conversation(7, OTHER), conversation(3, ODD_OWNER),
];
const image = { storage_path: 'x/a.png', mime: 'image/png', width: 1, height: 1, size_bytes: 10 };
const messagesOf = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: uuid(n * 1000 + i + 1), conversation_id: uuid(n), role: i % 2 ? 'assistant' : 'user',
  content: `text ${i + 1} of chat ${n}`, attachments: i % 10 === 4 ? [image] : null, created_at: minute(i + 1),
}));

let sent: URL[] = [];
let read: string[] = []; // conversations whose messages the database had to look at
let failure: Response | null = null;

const refuse = (status: number, code: string) => Response.json({ code, message: 'refused' }, { status });

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.pathname.startsWith('/storage/')) return Response.json({ signedURL: '/signed' });
  sent.push(url);
  if (failure) return failure;
  expect(url.pathname).toBe('/rest/v1/chat_conversations');
  const { select, id, owner_wallet, ...messages } = Object.fromEntries(url.searchParams);
  const { 'chat_messages.order': order, 'chat_messages.limit': limit, 'chat_messages.created_at': before, ...unknown } = messages;
  expect(unknown).toEqual({});
  expect(select).toBe('*,chat_messages(*)');
  expect(new Headers(init?.headers).get('accept')).toContain('pgrst.object');

  if (!/^eq\.[0-9a-f-]{36}$/.test(id)) return refuse(400, '22P02');
  if (before && Number.isNaN(Date.parse(before.replace(/^lt\./, '')))) return refuse(400, '22007');
  const rows = CONVERSATIONS.filter((c) => `eq.${c.id}` === id && (!owner_wallet || `eq.${c.owner_wallet}` === owner_wallet));
  if (rows.length !== 1) return refuse(406, 'PGRST116');

  read.push(rows[0].id);
  let found = messagesOf(rows[0].message_count);
  if (before) found = found.filter((m) => m.created_at < before.replace(/^lt\./, ''));
  if (order === 'created_at.desc') found.reverse();
  return Response.json({ ...rows[0], chat_messages: found.slice(0, limit ? Number(limit) : undefined) });
};
const db = createClient('http://db.test', 'key', { global: { fetch: fakeFetch } });

const app = express().use('/api/chat', chatRoutes());
const open = (id: string, before?: string) =>
  request(app).get(`/api/chat/conversations/${id}`).query(before ? { before } : {}).set('Authorization', 'Bearer clk_key');

const shown = (n: number, from: number, to: number) => messagesOf(n).slice(from - 1, to)
  .map((m) => ({ ...m, attachments: m.attachments?.map((a) => ({ ...a, url: 'http://db.test/storage/v1/signed' })) ?? null }));

describe('GET /api/chat/conversations/:id', () => {
  beforeEach(() => {
    caller.wallet = OWNER;
    sent = [];
    read = [];
    failure = null;
    logError.mockClear();
  });

  it.each([
    { n: 0, from: 1, to: 0, hasMore: false },
    { n: 20, from: 1, to: 20, hasMore: false },
    { n: 21, from: 2, to: 21, hasMore: true },
    { n: 45, from: 26, to: 45, hasMore: true },
  ])('answers a conversation of $n messages with the newest 20 in time order, in one request', async ({ n, from, to, hasMore }) => {
    const res = await open(uuid(n));

    expect(res.status).toBe(200);
    // Nothing else in the answer: no second copy of the messages under the name of their table.
    expect(res.body).toEqual({ ...conversation(n, OWNER), messages: shown(n, from, to), hasMore });
    expect(sent).toHaveLength(1);
  });

  it('pages back with ?before=, which limits the messages and not the conversation', async () => {
    const second = await open(uuid(45), minute(26));
    const last = await open(uuid(45), minute(6));

    expect(second.body).toEqual({ ...conversation(45, OWNER), messages: shown(45, 6, 25), hasMore: true });
    expect(last.body).toEqual({ ...conversation(45, OWNER), messages: shown(45, 1, 5), hasMore: false });
    expect(sent).toHaveLength(2);
  });

  it.each([OWNER, ODD_OWNER, `${OWNER},${OTHER}`, `neq.${OWNER}`, '*'])(
    'answers 404 to %j for a conversation of somebody else, without reading its messages', async (wallet) => {
      caller.wallet = wallet;
      const res = await open(uuid(7));

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Conversation not found' });
      expect(sent.map((url) => url.searchParams.getAll('owner_wallet'))).toEqual([[`eq.${wallet}`]]);
      expect(read).toEqual([]);
    });

  it('finds the conversation of an owner whose id has odd characters', async () => {
    caller.wallet = ODD_OWNER;
    const res = await open(uuid(3));

    expect(res.body).toEqual({ ...conversation(3, ODD_OWNER), messages: shown(3, 1, 3), hasMore: false });
  });

  it.each([uuid(999), 'does-not-exist'])('answers 404 when there is no conversation %s', async (id) => {
    const res = await open(id);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Conversation not found' });
    expect(logError).not.toHaveBeenCalled();
  });

  it('answers 500, not 404, when ?before= is no time or the database fails', async () => {
    const answers = [await open(uuid(45), 'yesterdayish')];
    failure = refuse(500, 'XX000');
    answers.push(await open(uuid(45)));

    for (const res of answers) {
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Failed to fetch messages' });
    }
    expect(logError).toHaveBeenCalledTimes(2);
  });
});
