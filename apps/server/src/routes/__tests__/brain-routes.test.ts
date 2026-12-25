// The brain views load only what they show: /user/brain and the two /brain routes no longer collect
// the full memory statistics, /brain/consciousness reads the self model once. Every query is limited to the owner.
import express from 'express';
import request from 'supertest';
import { createClient } from '@supabase/supabase-js';
import type { Request, Response, NextFunction } from 'express';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { OWNER, OTHER } = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true'; // config.ts must not ask for real settings at import
  return { OWNER: 'A'.repeat(43), OTHER: 'B'.repeat(43) };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/database', () => ({ getDb: () => db }));
vi.mock('@clude/shared/utils/rate-limit', () => ({ checkRateLimit: async () => true }));
vi.mock('@clude/brain/auth/privy-auth', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction) => next();
  return { requirePrivyAuth: pass, optionalPrivyAuth: pass };
});
vi.mock('@clude/brain/auth/require-ownership', () => ({
  // ?wallet= names the verified account, OWNER if it is missing and nobody if it is empty.
  requireOwnership: (req: Request, _res: Response, next: NextFunction) => {
    req.verifiedWallet = String(req.query.wallet ?? OWNER) || undefined;
    next();
  },
}));
vi.mock('@clude/brain/features/agent-tier', () => ({
  registerAgent: vi.fn(),
  authenticateAgent: async () => ({ id: 1, agent_id: 'agent', owner_wallet: OWNER }),
  recordAgentInteraction: async () => undefined,
}));

import { cortexRoutes } from '../cortex.routes.js';
import { memoryRoutes } from '../memory.routes.js';

// ── Rows: number `n` is n hours old; every third self_model row is a reflection, every third emergence. ──
const NOW = Date.now();
const hoursAgo = (n: number) => new Date(NOW - n * 3_600_000).toISOString();
let nextId = 1;
const makeRow = (owner: string, type: string, n: number) => ({
  id: nextId++, owner_wallet: owner, memory_type: type, encrypted: false,
  content: `content of ${owner[0]} ${type} ${n}`, summary: `${owner[0]} ${type} ${n}`,
  tags: n % 2 ? ['odd'] : null, concepts: null, importance: 0.5, decay_factor: n % 2 ? 1 : 0.5,
  emotional_valence: 0, access_count: n, evidence_ids: null, related_user: null, solana_signature: null,
  source: ['mcp', 'reflection', 'emergence'][n % 3], embedding: null,
  created_at: hoursAgo(n), last_accessed: hoursAgo(n),
});
const series = (owner: string, type: string, count: number) =>
  Array.from({ length: count }, (_, i) => makeRow(owner, type, i + 1));

const MEMORIES = [
  ...series(OWNER, 'self_model', 25),
  ...series(OWNER, 'procedural', 12),
  ...series(OWNER, 'episodic', 7),
  makeRow(OWNER, 'semantic', 9000), // older than the year the views show, but still counted
  ...series(OTHER, 'self_model', 5),
  ...series(OTHER, 'episodic', 5),
];
const TOTAL = 45;
type Row = (typeof MEMORIES)[number];
const newest = (hours: number, limit: number, type?: string) => MEMORIES
  .filter((m) => m.owner_wallet === OWNER && (!type || m.memory_type === type) && m.created_at >= hoursAgo(hours))
  .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
  .slice(0, limit);

// ── Fake database: the real client on a fake fetch that understands the filters used here. ──
let dreams: { created_at: string; session_type: string; owner_wallet: string }[] = [];
let requests: { table: string; method: string; query: URLSearchParams }[] = [];
let steps = 0; // times a request started while no other was running
let running = 0;
let countFails: 'http' | 'network' | null = null;
let dreamFails = false;
let refused = 0; // times a single row was demanded and there was none
let waitForDreamReads = 0; // answer nothing before this many requests have asked for a last dream

const dreamRow = (owner: string, n: number, type: string) => ({ created_at: hoursAgo(n), session_type: type, owner_wallet: owner });
const dreamReads = () => requests.filter((r) => r.method === 'GET' && r.table === 'dream_logs');

function matches(row: object, query: URLSearchParams): boolean {
  return [...query].every(([column, filter]) => {
    if (['select', 'order', 'limit', 'offset'].includes(column)) return true;
    const value = (row as Record<string, unknown>)[column];
    if (filter === 'not.is.null') return value !== null;
    if (filter.startsWith('eq.')) return value === filter.slice(3);
    if (filter.startsWith('gte.')) return String(value) >= filter.slice(4);
    if (filter.startsWith('in.(')) return filter.slice(4, -1).split(',').includes(String(value));
    throw new Error(`Unknown filter ${column}=${filter}`);
  });
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const table = url.pathname.split('/').pop()!;
  const method = init?.method ?? 'GET';
  requests.push({ table, method, query: url.searchParams });
  if (running++ === 0) steps++;
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (waitForDreamReads) await vi.waitUntil(() => dreamReads().length >= waitForDreamReads, { interval: 5 });
  running--;

  if (countFails && method === 'HEAD' && table === 'memories') {
    if (countFails === 'network') throw new TypeError('fetch failed');
    return new Response(null, { status: 500 });
  }
  if (dreamFails && method === 'GET' && table === 'dream_logs') return Response.json({ message: 'boom' }, { status: 500 });
  const all: { created_at: string }[] = table === 'memories' ? MEMORIES : dreams;
  const rows = all.filter((row) => matches(row, url.searchParams));
  if (method === 'HEAD') return new Response(null, { headers: { 'content-range': `*/${rows.length}` } });
  rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  const page = rows.slice(0, Number(url.searchParams.get('limit') ?? 1000));
  if (!new Headers(init?.headers).get('accept')?.includes('pgrst.object')) return Response.json(page);
  if (page.length) return Response.json(page[0]);
  refused++;
  return Response.json({ message: 'no rows' }, { status: 406 });
};
const db = createClient('http://db.test', 'key', { global: { fetch: fakeFetch } });

const app = express().use('/api/cortex', cortexRoutes()).use('/api', memoryRoutes());
const get = (path: string) => request(app).get(path).set('Authorization', 'Bearer key');
const sent = () => requests.map((r) => `${r.method} ${r.table}`).sort();

/** One memory the way the brain views show it. */
const shown = (m: Row) => ({
  id: m.id, type: m.memory_type, summary: m.summary, tags: m.tags ?? [], importance: m.importance,
  decay: m.decay_factor, valence: m.emotional_valence, accessCount: m.access_count, source: m.source,
  evidenceIds: [], createdAt: m.created_at, lastAccessed: m.last_accessed,
});
const nodes = (limit: number) => newest(8760, limit).map((m) => ({ ...shown(m), content: m.content }));
const timestamp = expect.any(String);

describe('brain views', () => {
  beforeEach(() => {
    vi.stubEnv('OWNER_SCOPE_FAILCLOSED', 'true'); // as bootstrap.ts sets it for the server
    dreams = [1, 2, 3].map((n) => dreamRow(OWNER, n, `type-${n}`));
    requests = [];
    steps = 0;
    countFails = null;
    dreamFails = false;
    refused = 0;
    waitForDreamReads = 0;
  });
  afterEach(() => vi.unstubAllEnvs());

  it('GET /user/brain asks for the memories and nothing else', async () => {
    const res = await get(`/api/user/brain?limit=30&wallet=${OWNER}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ nodes: nodes(30), total: 30, wallet: OWNER, timestamp });
    expect(sent()).toEqual(['GET memories']);
  });

  it.each([
    ['/api/brain', () => ({ memories: newest(8760, 30).map((m) => ({ ...shown(m), solanaSignature: null })) })],
    ['/api/cortex/brain', () => ({ nodes: nodes(30) })],
  ])('GET %s asks for the memories and one count, together', async (path, list) => {
    const res = await get(`${path}?limit=30`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...list(), total: TOTAL, timestamp });
    expect(sent()).toEqual(['GET memories', 'HEAD memories']);
    expect(steps).toBe(1);
  });

  it.each(['/api/brain', '/api/cortex/brain'])('GET %s still answers, with total 0, when the count fails', async (path) => {
    for (const failure of ['http', 'network'] as const) {
      countFails = failure;
      const res = await get(`${path}?limit=30`);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(0);
      expect(res.body.nodes ?? res.body.memories).toHaveLength(30);
    }
  });

  it('GET /brain/consciousness reads the self model once and asks for everything together', async () => {
    const res = await get('/api/brain/consciousness');

    const thought = (m: Row) => ({ id: m.id, summary: m.summary, importance: m.importance, createdAt: m.created_at, tags: m.tags });
    const selfModel = newest(8760, 20, 'self_model');
    const emergence = selfModel.filter((m) => m.source === 'emergence').slice(0, 5);
    const reflections = selfModel.slice(0, 10).filter((m) => m.source === 'reflection');
    expect([emergence.length, reflections.length]).toEqual([5, 4]); // a fifth reflection is the 13th row
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      emergence: emergence.map(thought),
      selfModel: reflections.map(thought),
      procedural: newest(8760, 10, 'procedural').map(thought),
      recentActivity: newest(24, 5, 'episodic').map((m) => ({
        id: m.id, summary: m.summary, source: m.source, createdAt: m.created_at,
      })),
      stats: {
        total: TOTAL,
        byType: { episodic: 7, semantic: 1, procedural: 12, self_model: 25, introspective: 0 },
        avgDecay: expect.closeTo((MEMORIES.slice(0, TOTAL).reduce((sum, m) => sum + m.decay_factor, 0)) / TOTAL, 10),
        dreamSessions: 3,
        lastDream: dreams[0].created_at,
        lastDreamType: 'type-1',
      },
      timestamp,
    });
    const selfModelReads = requests.filter((r) => r.method === 'GET' && r.query.get('memory_type') === 'in.(self_model)');
    expect(selfModelReads.map((r) => r.query.get('limit'))).toEqual(['20']);
    expect(steps).toBe(1);
  });

  it("GET /brain/consciousness shows the account's own last dream", async () => {
    dreams = [dreamRow(OTHER, 1, 'other'), dreamRow(OWNER, 2, 'own-newest'), dreamRow(OWNER, 3, 'own-older')];
    const res = await get('/api/brain/consciousness');
    expect(res.status).toBe(200);
    expect(res.body.stats).toMatchObject({ dreamSessions: 2, lastDream: hoursAgo(2), lastDreamType: 'own-newest' });
  });

  it('GET /brain/consciousness shows no last dream for an account without dreams', async () => {
    dreams = [dreamRow(OTHER, 1, 'other')];
    const res = await get('/api/brain/consciousness');
    expect(res.status).toBe(200);
    expect(res.body.stats).toMatchObject({ total: TOTAL, dreamSessions: 0, lastDream: null, lastDreamType: null });
    expect(refused).toBe(0); // having no dreams is not an error
  });

  it('GET /brain/consciousness still answers, without a last dream, when reading it fails', async () => {
    dreamFails = true;
    const res = await get('/api/brain/consciousness');
    expect(res.status).toBe(200);
    expect(res.body.stats).toMatchObject({ total: TOTAL, dreamSessions: 3, lastDream: null, lastDreamType: null });
  });

  it('GET /brain/consciousness gives two accounts asking at the same time each their own last dream', async () => {
    dreams = [dreamRow(OTHER, 1, 'other'), dreamRow(OWNER, 2, 'own')];
    waitForDreamReads = 2;
    const [own, other] = await Promise.all([OWNER, OTHER].map((w) => get(`/api/brain/consciousness?wallet=${w}`)));
    expect([own.body.stats.lastDreamType, other.body.stats.lastDreamType]).toEqual(['own', 'other']);
  });

  it('GET /brain/consciousness asks nothing without a verified owner', async () => {
    const res = await get('/api/brain/consciousness?wallet=');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ selfModel: [], recentDreams: [], stats: { total: 0 } });
    expect(requests).toEqual([]);
  });

  it.each(['/api/user/brain', '/api/brain', '/api/cortex/brain', '/api/brain/consciousness'])(
    'GET %s filters every query by the owner',
    async (path) => {
      expect((await get(`${path}?wallet=${OWNER}`)).status).toBe(200);
      const owners = requests.map((r) => r.query.get('owner_wallet'));
      expect(owners.length).toBeGreaterThan(0);
      expect(new Set(owners)).toEqual(new Set([`eq.${OWNER}`]));
    },
  );
});
