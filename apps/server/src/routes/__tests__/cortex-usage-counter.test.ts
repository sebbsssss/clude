import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setTimeout as sleep } from 'timers/promises';

const mockCount = vi.fn();
const mockWarn = vi.hoisted(() => vi.fn());
const memory = vi.hoisted(() => ({
  storeMemory: vi.fn(),
  recallMemories: vi.fn(),
  recallMemorySummaries: vi.fn(),
  hydrateMemories: vi.fn(),
  getMemoryStats: vi.fn(),
  getRecentMemories: vi.fn(),
  getSelfModel: vi.fn(),
  createMemoryLink: vi.fn(),
}));

vi.mock('@clude/brain/features/agent-tier', () => ({
  registerAgent: vi.fn(),
  authenticateAgent: async (apiKey: string) => ({ id: 1, agent_id: `agent of ${apiKey}`, owner_wallet: 'owner-a' }),
  recordAgentInteraction: (agentId: string) => mockCount(agentId),
}));
vi.mock('@clude/brain/memory', () => ({ ...memory, scopeToOwner: <T>(query: T) => query }));
vi.mock('@clude/brain/memory/clinamen', () => ({ findClinamen: async () => [] }));
vi.mock('@clude/brain/memory/owner-graph', () => ({ getOwnerEntity: vi.fn(), listOwnerEntities: vi.fn() }));
vi.mock('@clude/shared/utils/rate-limit', () => ({ checkRateLimit: async () => true }));
vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: mockWarn, error: vi.fn(), debug: vi.fn() }),
}));

/** Every query finds the same two rows. */
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => {
    const query: Record<string, unknown> = {
      then: (resolve: (answer: unknown) => void) => resolve({ data: [{ id: 1 }, { id: 2 }], error: null }),
    };
    for (const step of ['from', 'rpc', 'select', 'eq', 'in', 'order', 'range']) query[step] = () => query;
    return query;
  },
}));

import { cortexRoutes } from '../cortex.routes.js';

const app = express();
app.use(express.json());
app.use('/api/cortex', cortexRoutes());

function call(method: 'get' | 'post', path: string, body?: object, apiKey = 'test-key') {
  return request(app)[method](`/api/cortex${path}`).set('Authorization', `Bearer ${apiKey}`).send(body);
}

const COUNTED: Array<['get' | 'post', string, object?]> = [
  ['post', '/store', { content: 'c', summary: 's' }],
  ['post', '/recall', { query: 'q' }],
  ['post', '/recall/summaries', { query: 'q' }],
  ['post', '/hydrate', { ids: [1] }],
  ['get', '/stats'],
  ['get', '/recent'],
  ['get', '/brain'],
  ['get', '/brain/graph'],
  ['get', '/self-model'],
  ['post', '/link', { source_id: 1, target_id: 2, link_type: 'supports' }],
  ['post', '/clinamen', { context: 'c' }],
  ['post', '/packs/export', { name: 'p', memory_ids: [1] }],
  ['post', '/packs/import', { pack: { name: 'p', memories: [] } }],
  ['post', '/packs/smart-export', { name: 'p' }],
  ['get', '/agents'],
];

describe('usage counter on /api/cortex', () => {
  beforeEach(() => {
    mockCount.mockReset().mockResolvedValue(undefined);
    mockWarn.mockReset();
    for (const fn of Object.values(memory)) fn.mockReset().mockResolvedValue([]);
    memory.storeMemory.mockResolvedValue(42);
    memory.getMemoryStats.mockResolvedValue({ total: 0 });
    vi.stubEnv('OPENROUTER_API_KEY', 'dummy');
    vi.stubGlobal('fetch', async () => Response.json({ choices: [{ message: { content: 'brief' } }] }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(COUNTED)('%s %s answers without waiting for the counter and counts once', async (method, path, body) => {
    mockCount.mockReturnValue(new Promise(() => {})); // never finishes

    const res = await call(method, path, body, path);

    expect(res.status).toBe(200);
    expect(mockCount.mock.calls).toEqual([[`agent of ${path}`]]);
  }, 2000);

  it('loses no count when requests of one key overlap', async () => {
    let total = 0;
    mockCount.mockImplementation(async () => {
      const read = total;
      await sleep(10);
      total = read + 1;
    });

    await Promise.all(Array.from({ length: 5 }, () => call('get', '/recent')));

    await vi.waitFor(() => expect(total).toBe(5));
  });

  it('still answers when the counter fails, logs it, and counts the next request', async () => {
    const err = new Error('database is down');
    mockCount.mockRejectedValueOnce(err);

    const res = await call('post', '/store', { content: 'c', summary: 's' });
    await call('get', '/recent');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ stored: true, memory_id: 42 });
    expect(mockWarn.mock.calls).toEqual([[{ err }, 'recordAgentInteraction failed']]);
    expect(mockCount).toHaveBeenCalledTimes(2);
  });

  it('does not count a request that failed or was refused', async () => {
    memory.getRecentMemories.mockRejectedValue(new Error('database is down'));

    expect((await call('get', '/recent')).status).toBe(500);
    expect((await call('post', '/store', {})).status).toBe(400);
    expect(mockCount).not.toHaveBeenCalled();
  });
});
