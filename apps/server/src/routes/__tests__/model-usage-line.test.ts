/**
 * Every route that asks a model leaves one line per call with its token counts,
 * and that line says nothing about the user or the text.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { info, warn, chat } = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), chat: { llmTimeoutSec: 60, maxContextTokens: 80000 } }));

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info, warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/config', () => ({ config: { openrouter: { apiKey: 'dummy' }, privy: {}, features: {}, chat } }));
vi.mock('@clude/brain/memory', () => ({ recallMemories: async () => [], storeMemory: async () => null }));
vi.mock('@clude/brain/memory/clinamen', () => ({}));
vi.mock('@clude/brain/memory/owner-graph', () => ({}));
vi.mock('@clude/brain/features/agent-tier', () => ({
  authenticateAgent: async () => ({ agent_id: 'agent-a', owner_wallet: 'owner-a', id: 1 }),
  recordAgentInteraction: async () => {},
}));
vi.mock('@clude/brain/auth/account-owner', () => ({ ensureAccountOwner: async () => 'owner-a' }));
vi.mock('@clude/brain/auth/privy-wallet-resolver', () => ({}));
vi.mock('@clude/brain/experimental/temporal-bonds', () => ({ detectTemporalConstraints: () => null }));
vi.mock('@clude/brain/auth/privy-auth', () => {
  const pass = (_req: express.Request, _res: express.Response, next: express.NextFunction): void => next();
  return { optionalPrivyAuth: pass, requirePrivyAuth: pass };
});
vi.mock('@clude/brain/auth/require-ownership', () => ({
  requireOwnership: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.verifiedWallet = 'owner-a';
    next();
  },
}));
vi.mock('@clude/shared/core/embeddings', () => ({ isEmbeddingEnabled: () => false }));
vi.mock('@clude/shared/utils/rate-limit', () => ({ checkRateLimit: async () => true, getRateLimitCount: () => 1 }));
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => ({
    from: (table: string) => {
      let row = false;
      const query: Record<string, unknown> = {
        single: () => { row = true; return query; },
        then: (resolve: (answer: unknown) => void) => resolve(table === 'memories'
          ? { data: [{ memory_type: 'semantic', summary: 'a secret memory', importance: 1 }], count: 1, error: null }
          : { data: row ? { id: 'conversation-a', model: null, title: null } : [], error: null }),
      };
      for (const step of ['select', 'insert', 'update', 'eq', 'is', 'order', 'limit', 'range']) query[step] = () => query;
      return query;
    },
  }),
}));

import { initOpenRouter, OPENROUTER_MODELS } from '@clude/shared/core/openrouter-client';
import { chatRoutes } from '../chat.routes.js';
import { cortexRoutes } from '../cortex.routes.js';
import { exploreRoutes } from '../explore.routes.js';
import { lotrRoutes } from '../lotr.routes.js';
import { memoryPacksRoutes } from '../memory-packs.routes.js';

const USAGE = { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 };
const COUNTED = { promptTokens: 1200, completionTokens: 80, ms: expect.any(Number) };
const event = (body: object): string => `data: ${JSON.stringify({ id: 'x', model: 'm', ...body })}\n\n`;
const WORD = event({ choices: [{ index: 0, delta: { role: 'assistant', content: 'a secret answer' } }] });
const END = event({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + event({ choices: [], usage: USAGE }) + 'data: [DONE]\n\n';

/** Answers like the provider: as a stream if asked for one, with the token counts in its last message. */
function answer(init: RequestInit): Response {
  if (JSON.parse(String(init.body)).stream) return new Response(WORD + END, { headers: { 'Content-Type': 'text/event-stream' } });
  return Response.json({ choices: [{ message: { role: 'assistant', content: 'a secret answer' } }], usage: USAGE });
}

/** Writes one word and then nothing until the call is cut off. */
function hang(init: RequestInit): Response {
  return new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(WORD));
      init.signal!.addEventListener('abort', () => stream.error(init.signal!.reason));
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

let model: (init: RequestInit) => Response;

const app = express();
app.use(express.json());
app.use('/api/chat', chatRoutes());
app.use('/api/cortex', cortexRoutes());
app.use('/api/explore', exploreRoutes());
app.use('/api/lotr', lotrRoutes());
app.use('/api/memory-packs', memoryPacksRoutes());

const ask = (path: string) => request(app).post(path).set('Authorization', 'Bearer clk_dummy')
  .send({ content: 'a secret question', name: 'a secret name', conversationId: 'conversation-a' });
const lines = () => info.mock.calls.filter(([, message]) => message === 'Model call').map(([fields]) => fields);

beforeEach(() => {
  info.mockReset();
  warn.mockReset();
  chat.llmTimeoutSec = 60;
  model = answer;
  vi.stubEnv('OPENROUTER_API_KEY', 'dummy');
  vi.stubEnv('SUPABASE_URL', ''); // the running totals are not saved here
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => model(init));
  initOpenRouter({ apiKey: 'dummy' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('a finished call', () => {
  it.each([
    ['/api/chat/messages', [
      { fn: 'chat', model: OPENROUTER_MODELS['kimi-thinking'], ...COUNTED },
      { fn: 'chat_title', model: OPENROUTER_MODELS['venice-medium'], ...COUNTED },
    ]],
    ['/api/explore', [
      { fn: 'general', model: OPENROUTER_MODELS['claude-haiku-4.5'], ...COUNTED },
      { fn: 'explore', model: OPENROUTER_MODELS['llama-70b'], ...COUNTED },
    ]],
    ['/api/lotr/explore', [
      { fn: 'general', model: OPENROUTER_MODELS['claude-haiku-4.5'], ...COUNTED },
      { fn: 'lotr_explore', model: OPENROUTER_MODELS['llama-70b'], ...COUNTED },
    ]],
    ['/api/cortex/packs/smart-export', [{ fn: 'smart_export', model: OPENROUTER_MODELS['claude-sonnet-4.6'], ...COUNTED }]],
    ['/api/memory-packs/smart-export', [{ fn: 'smart_export', model: OPENROUTER_MODELS['claude-sonnet-4.6'], ...COUNTED }]],
  ])('%s', async (path, expected) => {
    expect((await ask(path)).status).toBe(200);
    await vi.waitFor(() => expect(lines()).toHaveLength(expected.length));
    expect(lines()).toEqual(expected);
    expect(JSON.stringify(lines())).not.toMatch(/secret|owner-a|agent-a|conversation-a/);
  });

  it('/api/chat/guest: the fastest model has token counts, the two others were stopped', async () => {
    expect((await ask('/api/chat/guest')).text).toContain('"done":true');
    const [first, second, third] = [OPENROUTER_MODELS['kimi-thinking'], OPENROUTER_MODELS['venice-medium'], OPENROUTER_MODELS['llama-70b']];
    expect(lines()).toHaveLength(3);
    expect(lines()).toEqual(expect.arrayContaining([
      { fn: 'guest_chat', model: first, ...COUNTED },
      { fn: 'guest_chat', model: second, stopped: true, ms: expect.any(Number) },
      { fn: 'guest_chat', model: third, stopped: true, ms: expect.any(Number) },
    ]));
  });
});

describe('a call that does not finish', () => {
  it.each(['/api/chat/messages', '/api/chat/guest', '/api/explore', '/api/lotr/explore'])('%s: a refused call leaves no line', async (path) => {
    vi.spyOn(console, 'error').mockImplementation(() => {}); // the AI SDK prints the refusal
    model = (init) => (JSON.parse(String(init.body)).stream ? new Response('no', { status: 400 }) : answer(init));
    await ask(path);
    expect(lines().filter((line) => line.fn !== 'general')).toEqual([]);
  });

  it.each(['/api/chat/messages', '/api/chat/guest', '/api/explore', '/api/lotr/explore'])('%s: an answer that turns into an error leaves no line, the error is logged', async (path) => {
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {}); // the AI SDK prints it, the others warn
    const broken = event({ error: { code: 502, message: 'a secret answer' }, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] });
    model = (init) => (JSON.parse(String(init.body)).stream ? new Response(WORD + broken, { headers: { 'Content-Type': 'text/event-stream' } }) : answer(init));
    await ask(path);
    expect(lines().filter((line) => !['general', 'chat_title'].includes(line.fn) && !line.stopped)).toEqual([]);
    const warned = warn.mock.calls.filter(([, message]) => message === 'Model answer broke off').map(([fields]) => fields);
    if (path === '/api/chat/messages') expect(printed).toHaveBeenCalledTimes(1);
    else expect(warned).toEqual([{ code: 502, model: expect.any(String) }]);
  });

  it.each(['/api/chat/messages', '/api/cortex/packs/smart-export', '/api/memory-packs/smart-export'])('%s: an error instead of an answer leaves no line', async (path) => {
    model = (init) => (JSON.parse(String(init.body)).stream ? answer(init) : Response.json({ error: { code: 502, message: 'no' } }));
    await ask(path);
    await new Promise((resolve) => setTimeout(resolve, 20)); // the title is asked for after the answer
    expect(lines().filter((line) => line.fn !== 'chat')).toEqual([]);
  });

  it('/api/chat/messages: a call that runs out of time is reported as stopped', async () => {
    chat.llmTimeoutSec = 0.05;
    model = hang;
    await ask('/api/chat/messages');
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()).toEqual([{ fn: 'chat', model: OPENROUTER_MODELS['kimi-thinking'], stopped: true, ms: expect.any(Number) }]);
  });
});
