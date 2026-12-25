import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * extractAndLinkEntities looks every entity up once per memory. Each lookup of a known entity also
 * raises its mention_count, so a second one costs two requests and counts the mention twice.
 * Relations pause for an hour when the database does not have upsert_entity_relation yet.
 */
const { warn } = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
  return { warn: vi.fn() };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/embeddings', () => ({
  isEmbeddingEnabled: () => false,
  generateEmbedding: vi.fn(),
}));

interface EntityRow {
  id: number;
  name: string;
  normalized_name: string;
  mention_count: number;
}

let entities: EntityRow[] = [];
/** Names whose next insert fails. */
let failInsertOnce = new Set<string>();
/** Every request in order, as "<verb> <subject>". */
let requests: string[] = [];
/** What the database answers to upsert_entity_relation. */
let relationError: { code: string; message: string } | null = null;

const mockDb = {
  from: (table: string) => ({
    select: () => ({
      eq: (_column: string, name: string) => ({
        limit: () => ({
          maybeSingle: async () => {
            requests.push(`lookup ${name}`);
            return { data: entities.find((e) => e.normalized_name === name) ?? null, error: null };
          },
        }),
      }),
      contains: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
    update: (patch: Partial<EntityRow>) => ({
      eq: async (_column: string, id: number) => {
        requests.push(`raise ${id}`);
        entities = entities.map((e) => (e.id === id ? { ...e, ...patch } : e));
        return { error: null };
      },
    }),
    insert: (row: Omit<EntityRow, 'id'>) => ({
      select: () => ({
        single: async () => {
          requests.push(`create ${row.normalized_name}`);
          if (failInsertOnce.delete(row.normalized_name)) return { data: null, error: { message: 'duplicate key' } };
          const created = { ...row, id: 100 + entities.length };
          entities.push(created);
          return { data: created, error: null };
        },
      }),
    }),
    upsert: async (row: { entity_id: number; memory_id: number }) => {
      requests.push(`${table} ${row.entity_id} in ${row.memory_id}`);
      return { error: null };
    },
  }),
  rpc: async (name: string, args: { p_src: number; p_tgt: number; p_type: string; p_evidence: number }) => {
    requests.push(`${name} ${args.p_src}-${args.p_tgt} ${args.p_type} ${args.p_evidence}`);
    return { error: relationError };
  },
};
let db: typeof mockDb;
vi.mock('@clude/shared/core/database', () => ({ getDb: () => db }));

import { extractAndLinkEntities } from '../graph';

const known = (id: number, name: string, mention_count: number): EntityRow => ({
  id, name, normalized_name: name.toLowerCase(), mention_count,
});
const count = (verb: string) => requests.filter((r) => r.startsWith(`${verb} `)).length;
const counts = () => Object.fromEntries(entities.map((e) => [e.normalized_name, e.mention_count]));

beforeEach(() => {
  entities = [];
  failInsertOnce = new Set();
  requests = [];
  relationError = null;
  warn.mockClear();
  db = { ...mockDb }; // a pause belongs to one client, so every test starts without one
});

describe('extractAndLinkEntities', () => {
  it('looks up and raises each known entity once, then relates them in order', async () => {
    entities = [known(1, 'alice', 5), known(2, 'bob', 1), known(3, 'SOL', 9)];

    await extractAndLinkEntities(7, '@alice paid @bob in $SOL', 'a payment');

    expect(requests).toEqual([
      'lookup alice', 'raise 1', 'entity_mentions 1 in 7',
      'lookup bob', 'raise 2', 'entity_mentions 2 in 7',
      'lookup sol', 'raise 3', 'entity_mentions 3 in 7',
      'upsert_entity_relation 1-2 co_mentioned 7',
      'upsert_entity_relation 1-3 co_mentioned 7',
      'upsert_entity_relation 2-3 co_mentioned 7',
    ]);
    expect(counts()).toEqual({ alice: 6, bob: 2, sol: 10 });
  });

  it('starts a new entity at one mention', async () => {
    await extractAndLinkEntities(7, 'hello @alice', 'a greeting', 'bob');

    expect(counts()).toEqual({ alice: 1, bob: 1 });
    expect(count('raise')).toBe(0);
    expect(requests.at(-1)).toBe('upsert_entity_relation 100-101 co_mentioned 7');
  });

  it('leaves an entity it could not resolve out of both the mentions and the relations', async () => {
    entities = [known(1, 'alice', 1), known(3, 'SOL', 1)];
    failInsertOnce.add('bob');

    await extractAndLinkEntities(7, '@alice paid @bob in $SOL', 'a payment');

    expect(count('lookup')).toBe(3);
    expect(requests.filter((r) => r.startsWith('entity_mentions'))).toEqual(['entity_mentions 1 in 7', 'entity_mentions 3 in 7']);
    expect(requests.filter((r) => r.startsWith('upsert_entity_relation'))).toEqual(['upsert_entity_relation 1-3 co_mentioned 7']);
  });
});

describe('extractAndLinkEntities when the database has no upsert_entity_relation yet', () => {
  const MISSING = { code: 'PGRST202', message: 'Could not find the function public.upsert_entity_relation in the schema cache' };
  const MINUTE = 60 * 1000;
  const store = (memoryId: number) => extractAndLinkEntities(memoryId, '@alice and @bob met @carol and @dave', 'a meeting');

  beforeEach(() => {
    vi.useFakeTimers();
    entities = [known(1, 'alice', 1), known(2, 'bob', 1), known(3, 'carol', 1), known(4, 'dave', 1)];
    relationError = MISSING;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks and warns once instead of once per pair, and still writes every mention', async () => {
    await store(7);
    await store(8);

    expect(count('upsert_entity_relation')).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(count('entity_mentions')).toBe(8);
  });

  it('warns once for two memories stored at the same time', async () => {
    await Promise.all([store(7), store(8)]);

    expect(count('upsert_entity_relation')).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('asks again after an hour and writes the relations if the function is there by then', async () => {
    await store(7);
    relationError = null;
    requests = [];

    vi.advanceTimersByTime(59 * MINUTE);
    await store(8);
    expect(count('upsert_entity_relation')).toBe(0);

    vi.advanceTimersByTime(MINUTE);
    await store(9);
    await store(10);
    expect(count('upsert_entity_relation')).toBe(12);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { code: '57014', message: 'canceling statement due to statement timeout' },
    { code: 'PGRST002', message: 'Could not query the database for the schema cache. Retrying.' },
    { code: '', message: 'TypeError: fetch failed' },
  ])('keeps asking for every pair after another error: $message', async (error) => {
    relationError = error;
    await store(7);

    expect(count('upsert_entity_relation')).toBe(6);
    expect(warn).toHaveBeenCalledTimes(6);
  });

  it('does not pause another database in the same process', async () => {
    await store(7);
    db = { ...mockDb };
    relationError = null;
    requests = [];

    await store(8);
    expect(count('upsert_entity_relation')).toBe(6);
  });
});
