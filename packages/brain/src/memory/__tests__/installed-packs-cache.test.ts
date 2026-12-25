import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// When storeMemory waits for the owner's list of wiki packs, and which list it uses.
// The list shows in the tags: CONTENT matches two topics of the sales pack and none of the default pack.
const h = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
  return {
    lookups: [] as Array<{ owner: string; answer: (result: unknown) => void }>,
    /** What the pack table answers at once; null keeps every lookup open until the test answers it. */
    reply: null as null | (() => unknown),
    tags: [] as string[][],
  };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/database', () => {
  const packTable = {
    select: () => packTable,
    eq: (_column: string, owner: string) => new Promise((resolve) => {
      h.lookups.push({ owner, answer: resolve });
      if (h.reply) resolve(h.reply());
    }),
  };
  const from = (table: string) => {
    if (table === 'wiki_pack_installations') return packTable;
    const builder: any = {
      insert: (row: any) => { if (table === 'memories') h.tags.push(row.tags); return builder; },
      select: () => builder,
      eq: () => builder,
      single: async () => ({ data: { id: 42, hash_id: 'clude-test' }, error: null }),
      then: (resolve: any, reject: any) => Promise.resolve({ data: [], error: null }).then(resolve, reject),
    };
    return builder;
  };
  return { getDb: () => ({ from, rpc: async () => ({ data: null, error: null }) }) };
});
vi.mock('@clude/shared/core/embeddings', () => ({ isEmbeddingEnabled: () => false }));
vi.mock('@clude/shared/core/solana-client', () => ({ isRegistryEnabled: () => false, writeMemo: vi.fn() }));
vi.mock('../graph', () => ({ extractAndLinkEntities: vi.fn(async () => undefined) }));

import { withOwnerWallet } from '@clude/shared/core/owner-context';
import { invalidateInstalledPacksCache, storeMemory } from '../memory';

const CONTENT = 'the deal has a champion';
const SALES_TAGS = ['pipeline', 'champions'];
const list = (...packs: string[]) => ({ data: packs.map((pack_id) => ({ pack_id })), error: null });
const SECOND = 1000;
const HOUR = 3600 * SECOND;

/** Starts a store and lets everything run that does not wait for an open lookup. */
async function store(owner = 'owner-a') {
  const result = { waits: true };
  void withOwnerWallet(owner, () =>
    storeMemory({ type: 'semantic', content: CONTENT, summary: 's', source: 'demo', concepts: [], importance: 0.5 }),
  ).then(() => { result.waits = false; });
  await settle();
  return result;
}
const settle = () => vi.advanceTimersByTimeAsync(0);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
async function answer(index: number, result: unknown) {
  h.lookups[index].answer(result);
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  invalidateInstalledPacksCache();
  h.lookups.length = 0;
  h.tags.length = 0;
  h.reply = () => list('sales');
});
afterEach(() => { vi.useRealTimers(); });

describe('storeMemory: installed packs', () => {
  it('asks once in the first 60 seconds', async () => {
    await store();
    later(59 * SECOND);
    expect((await store()).waits).toBe(false);
    expect(h.lookups).toHaveLength(1);
  });

  it('after 61 seconds stores at once with the known list, while one refresh runs', async () => {
    await store();
    later(61 * SECOND);
    h.reply = null;
    expect((await store()).waits).toBe(false);
    expect((await store()).waits).toBe(false);
    expect(h.lookups.map((lookup) => lookup.owner)).toEqual(['owner-a', 'owner-a']);

    await answer(1, list());
    expect((await store()).waits).toBe(false);
    expect(h.tags).toEqual([SALES_TAGS, SALES_TAGS, SALES_TAGS, []]);
    expect(h.lookups).toHaveLength(2);
  });

  it('waits for the database again when the list is older than 24 hours', async () => {
    await store();
    h.reply = null;
    later(24 * HOUR - SECOND);
    expect((await store()).waits).toBe(false);
    await answer(1, { data: null, error: { message: 'timeout' } });

    later(2 * SECOND);
    const stored = await store();
    expect(stored.waits).toBe(true);
    await answer(2, list());
    expect(stored.waits).toBe(false);
    expect(h.tags).toEqual([SALES_TAGS, SALES_TAGS, []]);
  });

  it.each([
    ['returns an error', () => ({ data: null, error: { message: 'timeout' } })],
    ['rejects', () => Promise.reject(new Error('network'))],
  ])('keeps the list when a refresh %s, and asks again on the next store', async (_name, failure) => {
    await store();
    later(61 * SECOND);
    h.reply = failure;
    await store();
    await store();
    expect(h.lookups).toHaveLength(3);
    h.reply = () => list();
    await store();
    await store();
    expect(h.lookups).toHaveLength(4);
    expect(h.tags).toEqual([SALES_TAGS, SALES_TAGS, SALES_TAGS, SALES_TAGS, []]);
  });

  it('uses the default pack for 60 seconds, not longer, when the first lookup fails', async () => {
    h.reply = () => ({ data: null, error: { message: 'timeout' } });
    await store();
    later(59 * SECOND);
    await store();
    expect(h.lookups).toHaveLength(1);

    h.reply = null;
    later(2 * SECOND);
    const stored = await store();
    expect(stored.waits).toBe(true);
    await answer(1, list('sales'));
    expect(h.tags).toEqual([[], [], SALES_TAGS]);
  });

  it.each([
    ['a refresh', true],
    ['the first lookup', false],
  ])('an install during %s wins over its old answer', async (_name, known) => {
    h.reply = () => list();
    if (known) { await store(); later(61 * SECOND); }
    h.reply = null;
    await store();
    const running = h.lookups.length - 1;
    invalidateInstalledPacksCache('owner-a');
    await answer(running, list());

    const stored = await store();
    expect(stored.waits).toBe(true);
    await answer(running + 1, list('sales'));
    expect(h.tags.at(-1)).toEqual(SALES_TAGS);
  });

  it('an install of another owner only postpones a running refresh', async () => {
    await store();
    later(61 * SECOND);
    h.reply = null;
    await store();
    invalidateInstalledPacksCache('owner-b');
    await answer(1, list());
    expect((await store()).waits).toBe(false);
    expect(h.lookups).toHaveLength(3);
  });

  it('remembers 200 owners and forgets the one with the oldest list first', async () => {
    for (let i = 0; i < 200; i++) await store(`owner-${i}`);
    later(61 * SECOND);
    await store('owner-0'); // refreshed: owner-1 now has the oldest list
    for (let i = 200; i < 250; i++) await store(`owner-${i}`);

    later(5 * 60 * SECOND);
    h.reply = null;
    const waiting: number[] = [];
    for (let i = 0; i < 250; i++) if ((await store(`owner-${i}`)).waits) waiting.push(i);
    expect(waiting).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});
