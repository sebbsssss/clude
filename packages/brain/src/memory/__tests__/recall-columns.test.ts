import Module from 'node:module';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';

/**
 * Recall names the columns it reads. Two ways to get that wrong are silent: a column the database does
 * not have makes recall answer with nothing, and a missing owner_wallet or provider_delegated breaks
 * the owner guard or the revoke filter. So the list is checked against the boot DDL, and recall runs
 * here against a database that returns only the columns it was asked for.
 */
vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
  process.env.EXP_BM25_SEARCH = 'true';
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/embeddings', () => ({
  isEmbeddingEnabled: () => true,
  generateEmbedding: async () => [1, 0],
  generateQueryEmbeddingForSpace: async () => [1, 0],
}));

type Row = Record<string, unknown> & { id: number };

const OWNER = 'owner-a';
const row = (id: number, over: Record<string, unknown> = {}): Row => ({
  id,
  hash_id: `clude-${id}`,
  memory_type: 'semantic',
  content: `content ${id}`,
  summary: `summary ${id}`,
  importance: 0.5,
  source: 'test',
  created_at: '2026-01-01T00:00:00Z',
  last_accessed: '2026-01-01T00:00:00Z',
  decay_factor: 1,
  provider_delegated: null,
  owner_wallet: OWNER,
  embedding: '[1,0]',
  content_tokens: "'content':1",
  ...over,
});

/** One memory for each way into a recall, plus two that must stay out. */
const ROWS = [
  row(1), // importance list
  row(2, { source: 'knowledge-seed' }),
  row(3), // keyword search
  row(4), // vector search
  row(5), // entity, and one that occurs together with it
  row(6), // linked
  row(7, { provider_delegated: false }), // revoked, named by the entity
  row(8, { owner_wallet: 'owner-b' }), // somebody else's, named by the entity
];
const RPC: Record<string, unknown[]> = {
  bm25_search_memories: [{ id: 3, rank: 0.5 }],
  match_memories: [{ id: 4, similarity: 0.9 }],
  match_entities: [{ id: 50 }],
  get_entity_cooccurrence: [{ related_entity_id: 51, cooccurrence_count: 3, avg_salience: 1 }],
  get_linked_memories: [{ memory_id: 6, link_type: 'supports', strength: 1 }],
};

let selects: Array<{ lane: string; columns: string }> = [];

function pick(source: Row, columns: string): Record<string, unknown> {
  if (columns.trim() === '*') return { ...source };
  return Object.fromEntries(columns.split(',').map((c) => c.trim()).map((c) => [c, source[c] ?? null]));
}

function query(table: string, columns: string) {
  let ids: number[] | null = null;
  let lane = 'importance';
  const result = () => {
    if (table === 'entities') return [{ id: 50, name: 'Alice' }];
    if (table === 'entity_mentions') {
      const wanted = /memories \(([^)]*)\)/.exec(columns)![1];
      selects.push({ lane: 'entity', columns: wanted });
      return [5, 7, 8].map((id) => ({ memory_id: id, memories: pick(ROWS[id - 1], wanted) }));
    }
    selects.push({ lane: ids ? `memory ${ids}` : lane, columns });
    return (ids ?? [lane === 'seeds' ? 2 : 1]).map((id) => pick(ROWS[id - 1], columns));
  };
  const chain: Record<string, unknown> = {
    eq: (column: string, value: unknown) => {
      if (column === 'source' && value === 'knowledge-seed') lane = 'seeds';
      return chain;
    },
    in: (column: string, values: number[]) => {
      if (column === 'id') ids = values;
      return chain;
    },
    then: (resolve: (r: unknown) => unknown) => Promise.resolve({ data: result(), error: null }).then(resolve),
  };
  for (const name of ['gte', 'not', 'is', 'order', 'limit', 'overlaps']) chain[name] = () => chain;
  return chain;
}

const mockDb = {
  from: (table: string) => ({ select: (columns: string) => query(table, columns) }),
  rpc: async (name: string) => ({ data: RPC[name] ?? [], error: null }),
};
vi.mock('@clude/shared/core/database', async (original) => ({
  ...(await original<typeof import('@clude/shared/core/database')>()),
  getDb: () => mockDb,
}));

import type { SupabaseClient } from '@supabase/supabase-js';
import { initDatabase } from '@clude/shared/core/database';
import { withOwnerWallet } from '@clude/shared/core/owner-context';
import * as memoryModule from '../memory';
import { getMemoriesByEntity } from '../graph';
import { RECALL_COLUMNS } from '../recall-columns';

const { recallMemories } = memoryModule;
const LANES = ['entity', 'entity', 'importance', 'memory 3', 'memory 4', 'memory 6', 'seeds'];
const recall = (opts: memoryModule.RecallOptions = {}) =>
  withOwnerWallet(OWNER, () =>
    recallMemories({ query: 'what about Alice', limit: 20, skipExpansion: true, trackAccess: false, ...opts }),
  );
const names = (columns: string) => columns.split(',').map((c) => c.trim());

// getMemoriesByEntity loads ./memory with require(), which does not find a .ts file under vitest.
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
beforeAll(() => {
  loader._load = (request, ...rest) => (request === './memory' ? memoryModule : load(request, ...rest));
});
afterAll(() => {
  loader._load = load;
});

beforeEach(() => {
  selects = [];
});

describe('the columns recall asks for', () => {
  it('are all created by the boot DDL that a self-hosted database starts from', async () => {
    let ddl = '';
    vi.stubEnv('INIT_DB_MODE', 'replay');
    await initDatabase({
      rpc: async (_name: string, args: { query: string }) => {
        ddl = args.query;
        return { error: null };
      },
    } as unknown as SupabaseClient);
    vi.unstubAllEnvs();

    const table = /CREATE TABLE IF NOT EXISTS memories \(([\s\S]*?)\n\s*\);/.exec(ddl)![1];
    const created = new Set([
      ...table.split('\n').map((line) => line.trim().split(' ')[0]),
      ...[...ddl.matchAll(/ALTER TABLE memories ADD COLUMN IF NOT EXISTS (\w+)/g)].map((m) => m[1]),
    ]);
    expect(names(RECALL_COLUMNS).filter((c) => !created.has(c))).toEqual([]);
  });

  it('are the same short list in every query; only the seeds are read whole, for their embedding', async () => {
    await recall();
    expect(selects.map((s) => s.lane).sort()).toEqual(LANES);
    for (const { lane, columns } of selects) {
      expect(columns, lane).toBe(lane === 'seeds' ? '*' : RECALL_COLUMNS);
    }
    expect(names(RECALL_COLUMNS).filter((c) => /embedding|content_tokens|content_hash|cnft|tokenization/.test(c))).toEqual([]);
  });

  it('include the on-chain proof in every query when the caller asks for it', async () => {
    await recall({ _includeAttestation: true });
    expect(selects.map((s) => s.lane).sort()).toEqual(LANES);
    for (const { lane, columns } of selects.filter((s) => s.lane !== 'seeds')) {
      expect(names(columns), lane).toEqual([
        ...names(RECALL_COLUMNS),
        'content_hash', 'cnft_address', 'cnft_tree', 'cnft_leaf_index', 'cnft_tx_sig', 'tokenization_status',
      ]);
    }
  });
});

describe('recall with the short list', () => {
  it('finds a memory in every way, and leaves out the revoked one and the one of somebody else', async () => {
    const found = await recall();
    expect(found.map((m) => m.id).sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await withOwnerWallet(OWNER, () => getMemoriesByEntity(50))).map((m) => m.id)).toEqual([5]);
  });
});
