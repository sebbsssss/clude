import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Recall asks a model to rephrase the question and searches the vectors with every phrasing. Nothing else
 * uses the phrasings, so without embeddings recall must not ask for them. With embeddings it still must,
 * unless the caller skips it.
 */
vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
});

let embeddings = false;
/** What recall asked for, in order */
let asked: string[] = [];

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/openrouter-client', () => ({
  isOpenRouterEnabled: () => true,
  generateOpenRouterResponse: async () => {
    asked.push('model');
    await new Promise((resolve) => setImmediate(resolve));
    asked.push('model answered');
    return 'second phrasing\nthird phrasing\nfourth phrasing';
  },
}));
vi.mock('@clude/shared/core/embeddings', () => ({
  isEmbeddingEnabled: () => embeddings,
  getCachedEmbedding: () => null,
  setCachedEmbedding: vi.fn(),
  generateQueryEmbeddingForSpace: async (_space: string, text: string) => [PHRASINGS.indexOf(text)],
}));
vi.mock('../graph', () => ({ extractAndLinkEntities: vi.fn(), findSimilarEntities: async () => [] }));

/** The phrasing at index n finds memory 10 + n by its summary and 20 + n by a fragment. */
function rpc(name: string, args: { query_embedding: string }) {
  if (name === 'get_linked_memories') return Promise.resolve({ data: [], error: null });
  const [n] = JSON.parse(args.query_embedding) as number[];
  asked.push(`${name} ${n}`);
  const data = name === 'match_memories'
    ? [{ id: 10 + n, similarity: 0.5 + n / 10 }]
    : [{ memory_id: 20 + n, max_similarity: 0.45 + n / 10 }];
  return Promise.resolve({ data, error: null });
}

function from(table: string) {
  let ids = [1, 2];
  const chain: Record<string, unknown> = {
    eq: (column: string) => {
      if (column === 'source') ids = [];
      return chain;
    },
    in: (_column: string, wanted: number[]) => {
      ids = wanted;
      return chain;
    },
    then: (resolve: (r: unknown) => unknown) => {
      asked.push(table);
      return Promise.resolve({ data: ids.map(memory), error: null }).then(resolve);
    },
  };
  for (const name of ['select', 'gte', 'not', 'order', 'limit']) chain[name] = () => chain;
  return chain;
}
vi.mock('@clude/shared/core/database', () => ({ getDb: () => ({ from, rpc }) }));

import { withOwnerWallet } from '@clude/shared/core/owner-context';
import { recallMemories, type Memory, type RecallOptions } from '../memory';

const OWNER = 'owner-a';
const PHRASINGS = ['first phrasing', 'second phrasing', 'third phrasing', 'fourth phrasing'];

function memory(id: number): Memory {
  return {
    id,
    memory_type: 'semantic',
    content: `content ${id}`,
    summary: `summary ${id}`,
    importance: 0.5 - id / 1000,
    decay_factor: 1,
    source: 'test',
    last_accessed: '2026-01-01T00:00:00Z',
    owner_wallet: OWNER,
  } as unknown as Memory;
}

async function recall(opts: RecallOptions = {}) {
  asked = [];
  const found = await withOwnerWallet(OWNER, () =>
    recallMemories({ query: PHRASINGS[0], limit: 10, trackAccess: false, ...opts }),
  );
  return found.map((m) => ({ id: m.id, score: (m as Memory & { _score: number })._score }));
}
const vectorSearches = () => asked.filter((a) => a.startsWith('match_')).sort();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-02T00:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('rephrasing the question of a recall', () => {
  it('is left out without embeddings, and the result is the same', async () => {
    embeddings = false;
    const found = await recall();
    expect(asked).toEqual(['memories', 'memories']);
    expect(found.map((m) => m.id)).toEqual([1, 2]);
    expect(found).toEqual(await recall({ skipExpansion: true }));
  });

  it('happens once with embeddings, and every phrasing is searched', async () => {
    embeddings = true;
    const found = await recall();
    expect(asked.slice(0, 2)).toEqual(['model', 'model answered']);
    expect(asked.filter((a) => a === 'model')).toHaveLength(1);
    expect(vectorSearches()).toEqual([
      ...[0, 1, 2, 3].map((n) => `match_memories ${n}`),
      ...[0, 1, 2, 3].map((n) => `match_memory_fragments ${n}`),
    ].sort());
    expect(found.map((m) => m.id)).toEqual([13, 23, 12, 22, 11, 21, 10, 20, 1, 2]);
  });

  it('is left out with embeddings when the caller skips it', async () => {
    embeddings = true;
    await recall({ skipExpansion: true });
    expect(asked).not.toContain('model');
    expect(vectorSearches()).toEqual(['match_memories 0']);
  });
});
