/**
 * POST /api/chat/messages — the token count of earlier answers (footer + stored savings)
 * is loaded next to the history, not in a round trip of its own before the model call.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { warn, streamText, db } = vi.hoisted(() => ({
  warn: vi.fn(),
  streamText: vi.fn(),
  db: { run: vi.fn() },
}));

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info() {}, warn, error() {}, debug() {} }),
}));
vi.mock('ai', () => ({
  streamText: (...args: unknown[]) => {
    streamText(...args);
    return {
      // Answers with the metadata of the finish event, which is what the footer shows.
      pipeUIMessageStreamToResponse: (res: any, opts: any) => {
        res.json(opts.messageMetadata({ part: { type: 'finish', totalUsage: { inputTokens: 50, outputTokens: 7 } } }));
      },
      text: Promise.resolve('fine'),
      usage: Promise.resolve({ inputTokens: 50, outputTokens: 7 }),
    };
  },
  smoothStream: () => undefined,
}));

interface Query { table: string; op: string; filters: Record<string, unknown>; values?: any }
type Answer = { data?: unknown; error?: unknown; count?: number };

vi.mock('@clude/shared/core/database', () => ({
  getDb: () => ({
    from: (table: string) => {
      const q: Query = { table, op: 'select', filters: {} };
      const chain: any = {};
      for (const m of ['select', 'order', 'limit', 'single', 'is', 'in']) chain[m] = () => chain;
      chain.eq = (column: string, value: unknown) => { q.filters[column] = value; return chain; };
      chain.insert = (values: unknown) => { q.op = 'insert'; q.values = values; return chain; };
      chain.update = (values: unknown) => { q.op = 'update'; q.values = values; return chain; };
      // Like the real client: the request goes out when the query is awaited.
      chain.then = (ok: any, bad: any) => Promise.resolve().then(() => db.run(q)).then(ok, bad);
      return chain;
    },
  }),
}));
vi.mock('@clude/shared/utils/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => true),
  getRateLimitCount: vi.fn(() => 0),
}));
vi.mock('@clude/shared/core/guardrails', () => ({ checkInputContent: () => ({ allowed: true }) }));
vi.mock('@clude/shared/core/embeddings', () => ({
  generateQueryEmbedding: vi.fn(async () => null),
  isEmbeddingEnabled: () => false,
}));
vi.mock('@clude/shared/core/owner-context', () => ({ withOwnerWallet: (_w: string, fn: any) => fn() }));
vi.mock('@clude/shared/config', () => ({
  config: { openrouter: { apiKey: 'x' }, chat: { llmTimeoutSec: 60, maxContextTokens: 80000 } },
}));
vi.mock('@clude/brain/memory', () => ({
  recallMemories: vi.fn(async () => []),
  storeMemory: vi.fn(async () => null),
}));
vi.mock('@clude/brain/experimental/temporal-bonds', () => ({
  detectTemporalConstraints: () => null,
  matchMemoriesTemporal: vi.fn(async () => []),
}));
vi.mock('@clude/brain/auth/privy-auth', () => ({ requirePrivyAuth: (_q: any, _s: any, next: any) => next() }));
vi.mock('@clude/brain/features/agent-tier', () => ({
  authenticateAgent: vi.fn(async () => ({ agent_id: 'test', owner_wallet: 'WALLET', id: 1 })),
  authenticateAgentByDid: vi.fn(),
  findOrCreateAgentForWallet: vi.fn(),
  findOrCreateAgentForDid: vi.fn(),
}));
vi.mock('@openrouter/ai-sdk-provider', () => ({ createOpenRouter: () => ({ chat: () => ({}) }) }));

import { CHAT_MODELS, chatRoutes } from '../chat.routes';

const CONV = '11111111-1111-4111-8111-111111111111';
const EARLIER_ANSWERS = [
  { tokens_prompt: 100, tokens_completion: 20 },
  { tokens_prompt: 300, tokens_completion: null },
  { tokens_prompt: null, tokens_completion: 5 },
]; // = 425

/** Names the three chat_messages queries that run before the model call. */
function nameOf(q: Query): string {
  if (q.table !== 'chat_messages') return `${q.op} ${q.table}`;
  if (q.op === 'insert') return `store ${q.values.role} message`;
  return q.filters.role === 'assistant' ? 'earlier tokens' : 'history';
}

let log: string[];
let queries: Query[];
let earlierTokens: () => Promise<Answer>;

/** Every query is answered a little later than it is sent, so the log shows what overlaps. */
async function run(q: Query): Promise<Answer> {
  const name = nameOf(q);
  queries.push(q);
  log.push(`${name}: sent`);
  await new Promise(resolve => setTimeout(resolve, 5));
  log.push(`${name}: answered`);
  switch (name) {
    case 'select chat_conversations': return { data: { id: CONV, model: null, title: 'set' }, error: null };
    case 'select chat_balances': return { data: { balance_usdc: '10', total_spent: '1' }, error: null };
    case 'store user message': return { data: { id: 'u1' }, error: null };
    case 'history': return { data: [{ role: 'user', content: 'hello again' }], error: null };
    case 'earlier tokens': return earlierTokens();
    default: return { data: null, error: null, count: 0 };
  }
}

/** Without a model the route takes its default, which is free. */
async function send(model?: string) {
  const app = express();
  app.use(express.json());
  app.use('/api/chat', chatRoutes());
  const res = await request(app)
    .post('/api/chat/messages')
    .set('Authorization', 'Bearer clk_testtoken')
    .send({ conversationId: CONV, content: 'hi', model });
  // The answer is stored after the response went out.
  const stored = await vi.waitFor(() => {
    const q = queries.find(x => nameOf(x) === 'store assistant message');
    if (!q) throw new Error('assistant message not stored yet');
    return q.values;
  });
  return { res, stored };
}

beforeEach(() => {
  vi.clearAllMocks();
  log = [];
  queries = [];
  earlierTokens = async () => ({ data: EARLIER_ANSWERS, error: null });
  db.run.mockImplementation(run);
  streamText.mockImplementation(() => { log.push('model called'); });
});

describe('POST /api/chat/messages: tokens of earlier answers', () => {
  it('are loaded in the same round trip as the history, after the user message is stored', async () => {
    await send();
    const at = (event: string) => {
      expect(log).toContain(event);
      return log.indexOf(event);
    };

    expect(at('earlier tokens: sent')).toBeLessThan(at('history: answered'));
    expect(at('earlier tokens: sent')).toBeGreaterThan(at('store user message: answered'));
    expect(at('earlier tokens: answered')).toBeLessThan(at('model called'));
    expect(log.filter(e => e === 'earlier tokens: sent')).toHaveLength(1);
  });

  it('give the same footer and stored savings, also when they arrive after everything else', async () => {
    earlierTokens = async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return { data: EARLIER_ANSWERS, error: null };
    };
    const { res, stored } = await send();

    expect(res.body.frontier_tokens).toBe(475);
    expect(stored).toMatchObject({ frontier_tokens: 475, tokens_saved: 425, tokens_prompt: 50, tokens_completion: 7 });
    expect(queries.find(q => nameOf(q) === 'earlier tokens')?.filters)
      .toEqual({ conversation_id: CONV, role: 'assistant' });
  });

  it.each([
    ['returns an error', async (): Promise<Answer> => ({ data: null, error: { message: 'down' } })],
    ['throws', async (): Promise<Answer> => { throw new Error('down'); }],
  ])('count as 0 and are logged when the query %s; the answer still goes out', async (_name, answer) => {
    earlierTokens = answer;
    const { res, stored } = await send();

    expect(res.status).toBe(200);
    expect(res.body.frontier_tokens).toBe(50);
    expect(stored).toMatchObject({ content: 'fine', frontier_tokens: 50, tokens_saved: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toContain('priorTurnsTokens query failed');
  });

  it('never change what a message costs', async () => {
    const paid = CHAT_MODELS.find(m => m.tier === 'pro')!;
    const charge = async () => {
      queries = [];
      const { res } = await send(paid.id);
      return {
        cost: res.body.cost,
        balance: queries.find(q => nameOf(q) === 'update chat_balances')?.values.balance_usdc,
        usage: queries.find(q => nameOf(q) === 'insert chat_usage')?.values.cost_usdc,
      };
    };
    const known = await charge();
    earlierTokens = async () => ({ data: null, error: { message: 'down' } });
    const unknown = await charge();

    expect(known.usage).toBeCloseTo((50 * paid.cost.input + 7 * paid.cost.output) / 1_000_000, 12);
    expect(known.balance).toBeCloseTo(10 - known.usage, 12);
    expect(unknown).toEqual(known);
  });
});
