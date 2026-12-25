/**
 * An export reads the memories page by page and puts the pages together. A database may return rows
 * that sort equal in another order for every page, so each export needs a unique last sort key.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

const writeMemoryPack = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true'; // config.ts must not ask for real settings at import
  return vi.fn();
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/utils/rate-limit', () => ({ checkRateLimit: async () => true }));
vi.mock('@clude/brain/features/agent-tier', () => ({
  authenticateAgent: async () => ({ id: 1, agent_id: 'agent-a', owner_wallet: 'owner-a' }),
  recordAgentInteraction: async () => undefined,
}));
vi.mock('@clude/brain/auth/privy-auth', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { optionalPrivyAuth: pass, requirePrivyAuth: pass };
});
vi.mock('@clude/brain/auth/require-ownership', () => ({
  requireOwnership: (req: Request, _res: Response, next: NextFunction) => {
    req.verifiedWallet = 'owner-a';
    next();
  },
}));
vi.mock('@clude/brain/memory', () => ({}));
vi.mock('@clude/brain/memory/clinamen', () => ({}));
vi.mock('@clude/brain/memory/owner-graph', () => ({}));
vi.mock('@clude/memorypack', () => ({ MEMORYPACK_VERSION: '0.2', readMemoryPack: vi.fn(), writeMemoryPack }));

type Row = Record<string, unknown> & { id: number };

/** 2,500 memories, two and a half pages. Every 25th is older and more important; the rest sort equal. */
const MEMORIES: Row[] = Array.from({ length: 2500 }, (_, i) => ({
  id: i + 1,
  hash_id: `clude-${i + 1}`,
  memory_type: 'episodic',
  content: `memory ${i + 1}.`,
  summary: `memory ${i + 1}.`,
  owner_wallet: 'owner-a',
  tags: [],
  source: 'import',
  related_user: null,
  related_wallet: null,
  importance: (i + 1) % 25 === 0 ? 0.9 : 0.5,
  created_at: (i + 1) % 25 === 0 ? '2026-01-01T00:00:00Z' : '2026-01-02T00:00:00Z',
}));

vi.mock('@clude/shared/core/database', () => ({
  getDb: () => ({
    from: (table: string) => {
      const sortKeys: Array<{ column: string; direction: number }> = [];
      let page: Row[] = [];
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        or: () => query,
        insert: () => query,
        order: (column: string, { ascending }: { ascending: boolean }) => {
          sortKeys.push({ column, direction: ascending ? 1 : -1 });
          return query;
        },
        range: (from: number, to: number) => {
          // Rows with equal sort keys come in reverse on every second page.
          const ties = (from / 1000) % 2 === 0 ? 1 : -1;
          const compare = (a: Row, b: Row): number => {
            const key = sortKeys.find(({ column }) => a[column] !== b[column]);
            return key ? key.direction * (a[key.column]! < b[key.column]! ? -1 : 1) : ties * (a.id - b.id);
          };
          page = [...MEMORIES].sort(compare).slice(from, to + 1);
          return query;
        },
        then: (resolve: (answer: unknown) => void) => resolve({ data: table === 'memories' ? page : [], error: null }),
      };
      return query;
    },
  }),
}));

import { cortexRoutes } from '../cortex.routes.js';
import { memoryPacksRoutes } from '../memory-packs.routes.js';
import { pmpArtifactsRoutes } from '../pmp-artifacts.routes.js';

const app = express();
app.use(express.json());
app.use('/api/cortex', cortexRoutes());
app.use('/api/memory-packs', memoryPacksRoutes());
app.use(pmpArtifactsRoutes());

const idsIn = (exported: unknown): number[] =>
  [...JSON.stringify(exported).matchAll(/memory (\d+)\./g)].map(([, id]) => Number(id));
const contents = (memories: Array<{ content: string }>): string[] => memories.map((m) => m.content);

describe('an export of more than one page', () => {
  beforeEach(() => {
    writeMemoryPack.mockReset();
    vi.stubEnv('OPENROUTER_API_KEY', 'dummy');
    vi.stubGlobal('fetch', async () => Response.json({ choices: [{ message: { content: 'brief' } }] }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // The last column is the first memory: a summary takes the newest of equal ones, a file the oldest.
  it.each<[string, object, (body: any) => unknown, number]>([
    ['/api/cortex/packs/export', {}, (body) => contents(body.memories), 25],
    ['/api/cortex/packs/smart-export', {}, (body) => body.content, 2500],
    ['/api/memory-packs/export', {}, (body) => contents(body.memories), 25],
    ['/api/memory-packs/smart-export', {}, (body) => body.content, 2500],
    [
      '/v1/pmp/export',
      { category: 'knowledge', encrypt: false, selection: { scope: 'all' } },
      () => contents(writeMemoryPack.mock.calls[0][1]),
      25,
    ],
  ])('%s contains every memory exactly once and keeps the sort order', async (path, body, read, first) => {
    const res = await request(app).post(path).set('Authorization', 'Bearer clk_test').send({ name: 'p', ...body });

    expect(res.status).toBeLessThan(300);
    const ids = idsIn(read(res.body));
    expect(ids).toHaveLength(2500);
    expect(new Set(ids).size).toBe(2500);
    expect(ids.slice(0, 100).every((id) => id % 25 === 0)).toBe(true);
    expect(ids[0]).toBe(first);
  });
});
