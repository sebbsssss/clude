// GET /api/inference-stats and /api/venice-stats show two memory counts. They are loaded with two
// count queries, remembered for five minutes, and must stay the numbers getMemoryStats reports.
import express from 'express';
import request from 'supertest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SITE_ONLY = 'true'; // config.ts must not ask for real settings at import
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
const INFERENCE = { totalInferenceCalls: 7, totalTokensProcessed: 70, callsByFunction: {}, lastCallAt: null };
vi.mock('@clude/shared/core/openrouter-client', async (importActual) => ({
  ...(await importActual<typeof import('@clude/shared/core/openrouter-client')>()),
  getOpenRouterStats: vi.fn(async () => INFERENCE),
}));

// ── Fake database: records every query as the list of calls that built it. ──
type CountResult = { count: number | null; error: { message: string } | null };
let queries: string[] = [];
let answer: (query: string) => CountResult;

function fakeQuery(table: string) {
  const steps = [table];
  const builder: unknown = new Proxy({}, {
    get: (_target, method: string) => {
      if (method !== 'then') {
        return (...args: unknown[]) => {
          steps.push(`${method}(${JSON.stringify(args)})`);
          return builder;
        };
      }
      return (resolve: (value: unknown) => void) => {
        const query = steps.join('.');
        queries.push(query);
        setTimeout(() => resolve({ data: [], ...answer(query) }), 5);
      };
    },
  });
  return builder;
}
vi.mock('@clude/shared/core/database', () => ({ getDb: () => ({ from: fakeQuery }) }));

import { getMemoryStats } from '@clude/brain/memory';
import { memoryRoutes } from '../memory.routes.js';

const counts = (total: number, embedded: number) => (query: string): CountResult =>
  ({ count: query.includes('embedding') ? embedded : total, error: null });
const FIVE_MINUTES = 5 * 60 * 1000;

let app: express.Express;
const get = (path = '/api/venice-stats') => request(app).get(path);

describe('inference stats — memory counts', () => {
  beforeEach(() => {
    vi.stubEnv('OWNER_SCOPE_FAILCLOSED', 'true'); // as bootstrap.ts sets it for the server
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
    queries = [];
    answer = counts(12, 9);
    app = express().use('/api', memoryRoutes());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('answers with the same shape on both paths', async () => {
    for (const path of ['/api/inference-stats', '/api/venice-stats']) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        inference: INFERENCE,
        webSearch: { provider: null },
        decentralization: {
          inference: 'OpenRouter (unified routing)',
          memory: 'Solana (on-chain, verifiable)',
          embeddings: 'Voyage AI (private indexing)',
          totalMemoriesOnChain: 12,
          embeddedCount: 9,
        },
      });
    }
  });

  it('loads the counts with two queries that getMemoryStats uses too', async () => {
    await getMemoryStats();
    const usedByMemoryStats = queries;

    queries = [];
    await get();
    const [total, embedded] = queries;
    expect(queries).toHaveLength(2);
    expect(total).toContain('is(["owner_wallet",null])');
    expect(embedded).toContain('is(["owner_wallet",null])');
    expect(embedded).toContain('not(["embedding","is",null])');
    expect(usedByMemoryStats).toEqual(expect.arrayContaining([total, embedded]));
  });

  it('remembers them for five minutes, for both paths', async () => {
    await get('/api/venice-stats');
    queries = [];
    answer = counts(13, 10);

    vi.setSystemTime(Date.now() + FIVE_MINUTES - 1);
    const early = await get('/api/inference-stats');
    expect(queries).toHaveLength(0);
    expect(early.body.decentralization.totalMemoriesOnChain).toBe(12);

    vi.setSystemTime(Date.now() + 1);
    const later = await get('/api/inference-stats');
    expect(queries).toHaveLength(2);
    expect(later.body.decentralization).toMatchObject({ totalMemoriesOnChain: 13, embeddedCount: 10 });
  });

  it('shares one load between callers that arrive together', async () => {
    const answers = await Promise.all([get(), get('/api/inference-stats'), get(), get()]);
    expect(answers.map((res) => res.body.decentralization.totalMemoriesOnChain)).toEqual([12, 12, 12, 12]);
    expect(queries).toHaveLength(2);
  });

  it.each<[string, CountResult]>([
    ['an error', { count: null, error: { message: 'down' } }],
    ['no count', { count: null, error: null }],
  ])('answers 500 when a count comes back with %s, and tries again on the next request', async (_name, failed) => {
    answer = (query) => (query.includes('embedding') ? failed : { count: 12, error: null });
    const res = await get();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to fetch inference stats' });

    answer = counts(12, 9);
    const retry = await get();
    expect(retry.status).toBe(200);
    expect(retry.body.decentralization).toMatchObject({ totalMemoriesOnChain: 12, embeddedCount: 9 });
  });

  it('keeps showing the last good numbers when a later count fails, and tries again on the next request', async () => {
    await get();
    vi.setSystemTime(Date.now() + FIVE_MINUTES);
    answer = () => ({ count: null, error: { message: 'down' } });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.decentralization).toMatchObject({ totalMemoriesOnChain: 12, embeddedCount: 9 });

    answer = counts(13, 10);
    const retry = await get();
    expect(retry.body.decentralization).toMatchObject({ totalMemoriesOnChain: 13, embeddedCount: 10 });
  });
});
