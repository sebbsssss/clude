import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Recall sends its entity lookups side by side. What it returns must be what one lookup after the other
 * returned: the same memories in the same order, with the same score and link_path. Nothing is linked
 * here, so recall returns the merge order as it is. The first two tests also pass on the sequential code.
 */
vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/embeddings', () => ({ isEmbeddingEnabled: () => false }));

function query() {
  let seeds = false;
  const chain: Record<string, unknown> = {
    eq: (column: string) => {
      if (column === 'source') seeds = true;
      return chain;
    },
    then: (resolve: (r: unknown) => unknown) =>
      Promise.resolve({ data: seeds ? [] : [1, 2].map(memory), error: null }).then(resolve),
  };
  for (const name of ['select', 'gte', 'not', 'order', 'limit']) chain[name] = () => chain;
  return chain;
}
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => ({ from: query, rpc: async () => ({ data: [], error: null }) }),
}));

/** Entity -> its memories. 50 to 52 match the query, 60 to 62 occur together with them. */
const MENTIONS: Record<number, number[]> = {
  50: [10, 11],
  51: [11, 1, 12], // 11 is also behind 50, 1 is in the result already
  52: [13],
  60: [20, 11, 21],
  61: [21, 22],
  62: [23, 2],
};
const COOCCURRENCES: Record<number, Array<[id: number, count: number]>> = {
  50: [[60, 2], [61, 10]],
  51: [[61, 3]], // 61 again, weaker: the first one counts
  52: [[62, 4]],
};

let waiting: Array<() => void> = [];
let waves: number[] = [];
let failing: number[] = [];
let scopes: unknown[] = [];

/** Answers only when no further lookup is coming without an answer, the latest question first. */
async function databaseAnswer(): Promise<void> {
  if (waiting.length === 0) {
    setImmediate(() => {
      const asked = waiting;
      waiting = [];
      waves.push(asked.length);
      for (const answer of asked.reverse()) answer();
    });
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}

vi.mock('../graph', () => ({
  extractAndLinkEntities: vi.fn(),
  findSimilarEntities: async () => [50, 51, 52].map((id) => ({ id, name: `entity ${id}` })),
  getMemoriesByEntity: async (id: number, opts: { limit: number }) => {
    await databaseAnswer();
    scopes.push(getContextOwnerWallet());
    if (failing.includes(id)) throw new Error('lookup failed');
    return MENTIONS[id].slice(0, opts.limit).map(memory);
  },
  getEntityCooccurrences: async (id: number) => {
    await databaseAnswer();
    return COOCCURRENCES[id].map(([related_entity_id, cooccurrence_count]) => ({ related_entity_id, cooccurrence_count, avg_salience: 1 }));
  },
}));

import { getContextOwnerWallet, withOwnerWallet } from '@clude/shared/core/owner-context';
import { RETRIEVAL_WEIGHT_COOCCURRENCE, RETRIEVAL_WEIGHT_GRAPH } from '@clude/shared/utils/constants';
import { recallMemories, scoreMemory, type Memory } from '../memory';

const OWNER = 'owner-a';
const QUERY = 'what about Alice';

function memory(id: number): Memory {
  return {
    id,
    memory_type: 'semantic',
    content: `content ${id}`,
    summary: id % 2 ? 'about Alice' : 'something else',
    importance: 1 / id,
    decay_factor: 1,
    source: 'test',
    last_accessed: '2026-01-01T00:00:00Z',
    owner_wallet: OWNER,
  } as unknown as Memory;
}

/** [id, what the entity adds to the score, whether link_path names the entity] */
type Found = [id: number, boost: number, viaEntity: boolean];
const DIRECT = RETRIEVAL_WEIGHT_GRAPH * 0.6;
const together = (count: number) => RETRIEVAL_WEIGHT_GRAPH * RETRIEVAL_WEIGHT_COOCCURRENCE * Math.min(count / 5, 1);

async function expectRecall(limit: number, expected: Found[]) {
  const found = (await withOwnerWallet(OWNER, () =>
    recallMemories({ query: QUERY, limit, skipExpansion: true, trackAccess: false }),
  )) as Array<Memory & { _score: number }>;
  expect(found.map((m) => ({ id: m.id, score: m._score, link_path: m.link_path }))).toEqual(
    expected.map(([id, boost, viaEntity]) => ({
      id,
      score: scoreMemory(memory(id), { query: QUERY }) + boost,
      link_path: viaEntity ? ['entity'] : undefined,
    })),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-02T00:00:00Z') });
  waves = [];
  failing = [];
  scopes = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('entity lookups of a recall', () => {
  it('are merged entity by entity, and a memory found twice counts once', async () => {
    await expectRecall(5, [
      [1, 0, true], [2, 0, true],
      [10, DIRECT, true], [11, DIRECT, true], [12, DIRECT, true], [13, DIRECT, true],
      [20, together(2), true], [21, together(2), true], [22, together(10), true], [23, together(4), true],
    ]);
  });

  it('add no more memories than the limit, and leave no trace of those behind it', async () => {
    await expectRecall(3, [
      [1, 0, true], [2, 0, false], // 62 names memory 2, but the limit is reached before
      [10, DIRECT, true], [11, DIRECT, true], [13, DIRECT, true],
      [20, together(2), true], [21, together(2), true], [22, together(10), true],
    ]);
  });

  it.each([
    [12, [6, 4]],
    [2, [6, 1]], // the first of the four co-occurring lookups reaches the limit
    [3, [6, 1, 3]], // here it does not, so the others follow
  ])('go out together, those that may not be needed last: limit %i', async (limit, expected) => {
    await withOwnerWallet(OWNER, () => recallMemories({ query: QUERY, limit, skipExpansion: true, trackAccess: false }));
    expect(waves).toEqual(expected);
    expect(scopes.length).toBe(expected.reduce((a, b) => a + b) - 3); // all but the co-occurrence calls
    expect(new Set(scopes)).toEqual(new Set([OWNER]));
  });

  it('do not cost each other their result when one fails', async () => {
    failing = [51, 60];
    await expectRecall(5, [
      [1, 0, false], [2, 0, true],
      [10, DIRECT, true], [11, DIRECT, true], [13, DIRECT, true],
      [21, together(10), true], [22, together(10), true], [23, together(4), true],
    ]);
  });
});
