import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryEngine } from '../engine';
import { VECTOR_SIZE } from '../types';
import type { Embed, FindFacts, KnownMemory, MemoryStore, Owner, ProposedChange } from '../types';

const alice: Owner = { userId: 'alice', agentId: '', appId: '', runId: '' };
const conversation = [{ role: 'user' as const, content: 'I moved to Lisbon.' }];
const vector = (n: number): number[] => Array.from({ length: VECTOR_SIZE }, () => n);

function setUp(options: { known?: KnownMemory[]; total?: number; changes?: ProposedChange[]; embed?: Embed | null } = {}) {
  const known = options.known ?? [{ id: 'm1', memory: 'Lives in Berlin', eventDate: null }];
  const store = {
    known: vi.fn<MemoryStore['known']>(async () => ({ total: options.total ?? known.length, memories: known })),
    apply: vi.fn<MemoryStore['apply']>(async () => [{ event: 'ADD', id: 'n1', memory: 'x', previousMemory: null, eventDate: null }]),
    search: vi.fn<MemoryStore['search']>(async () => []),
    list: vi.fn<MemoryStore['list']>(async () => []),
    get: vi.fn<MemoryStore['get']>(async () => null),
    history: vi.fn<MemoryStore['history']>(async () => []),
    update: vi.fn<MemoryStore['update']>(async () => null),
    delete: vi.fn<MemoryStore['delete']>(async () => true),
    deleteAll: vi.fn<MemoryStore['deleteAll']>(async () => 3),
    people: vi.fn<MemoryStore['people']>(async () => []),
  };
  const findFacts = vi.fn<FindFacts>(async () => ({ changes: options.changes ?? [], usage: { inputTokens: 7, outputTokens: 2 } }));
  const embed = vi.fn<Embed>(async (texts) => texts.map((_, i) => vector(i + 1)));
  const engine = new MemoryEngine({ store, findFacts, embed: options.embed === undefined ? embed : options.embed });
  return { engine, store, findFacts, embed };
}

beforeEach(() => vi.restoreAllMocks());

describe('add', () => {
  it('gives every changed text its own vector and names what a replace was based on', async () => {
    const { engine, store, embed } = setUp({
      changes: [
        { action: 'forget', number: 2, memory: '', date: null },
        { action: 'replace', number: 1, memory: 'Lives in Lisbon', date: '2026-12-01' },
        { action: 'add', number: null, memory: 'Has a cat', date: null },
      ],
      known: [{ id: 'm1', memory: 'Lives in Berlin', eventDate: null }, { id: 'm2', memory: 'Old phone number', eventDate: null }],
    });
    const result = await engine.add('acct', { owner: alice, conversation, infer: true, metadata: { from: 'chat' } });
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 2 });
    expect(embed).toHaveBeenCalledWith(['Lives in Lisbon', 'Has a cat']);
    expect(store.apply).toHaveBeenCalledWith('acct', alice, [
      { op: 'forget', id: 'm2' },
      { op: 'replace', id: 'm1', seen: 'Lives in Berlin', memory: 'Lives in Lisbon', eventDate: '2026-12-01', metadata: { from: 'chat' }, embedding: vector(1) },
      { op: 'add', memory: 'Has a cat', eventDate: null, metadata: { from: 'chat' }, embedding: vector(2) },
    ]);
  });

  it('writes nothing when nothing was learned', async () => {
    const { engine, store, embed } = setUp();
    await expect(engine.add('acct', { owner: alice, conversation, infer: true })).resolves.toMatchObject({ changes: [] });
    expect(embed).not.toHaveBeenCalled();
    expect(store.apply).not.toHaveBeenCalled();
  });

  it('looks up the closest facts only when there are too many to show all', async () => {
    const few = setUp({ total: 40 });
    await few.engine.add('acct', { owner: alice, conversation, infer: true });
    expect(few.store.known).toHaveBeenCalledTimes(1);
    const many = setUp({ total: 41 });
    await many.engine.add('acct', { owner: alice, conversation, infer: true });
    expect(many.embed).toHaveBeenCalledWith(['I moved to Lisbon.']);
    expect(many.store.known).toHaveBeenLastCalledWith('acct', alice, 40, [vector(1)]);
  });

  it('stores nothing at all when one vector is missing, failed or has the wrong size', async () => {
    const changes: ProposedChange[] = [
      { action: 'add', number: null, memory: 'One', date: null },
      { action: 'add', number: null, memory: 'Two', date: null },
    ];
    const broken: Embed[] = [
      async (texts) => texts.map((_, i) => (i === 1 ? null : vector(1))),
      async () => [vector(1)],
      async () => { throw new Error('down'); },
      async (texts) => texts.map(() => [1, 2, 3]),
    ];
    for (const embed of broken) {
      const { engine, store } = setUp({ changes, embed });
      await expect(engine.add('acct', { owner: alice, conversation, infer: true })).rejects.toMatchObject({ code: 'unavailable' });
      expect(store.apply).not.toHaveBeenCalled();
    }
  });

  it('works without a vector service', async () => {
    const { engine, store } = setUp({ embed: null, total: 500, changes: [{ action: 'add', number: null, memory: 'One', date: null }] });
    await engine.add('acct', { owner: alice, conversation, infer: true });
    expect(store.known).toHaveBeenCalledTimes(1);
    expect(store.apply.mock.calls[0][2]).toMatchObject([{ op: 'add', memory: 'One', embedding: null }]);
  });

  it('stores messages word for word without asking a model when infer is off', async () => {
    const { engine, store, findFacts } = setUp();
    await engine.add('acct', { owner: alice, infer: false, conversation: [{ role: 'user', content: ' Keep\nthis ' }, { role: 'assistant', content: '  ' }] });
    expect(findFacts).not.toHaveBeenCalled();
    expect(store.apply.mock.calls[0][2]).toEqual([{ op: 'add', memory: 'Keep\nthis', eventDate: null, metadata: {}, embedding: vector(1) }]);
  });

  it('tells the model whether the memory is about a person or an agent', async () => {
    const { engine, findFacts } = setUp();
    await engine.add('acct', { owner: alice, conversation, infer: true });
    await engine.add('acct', { owner: { ...alice, userId: '', agentId: 'support' }, conversation, infer: true });
    expect(findFacts.mock.calls.map(([r]) => r.about)).toEqual(['person', 'agent']);
  });

  it('reads two quick messages of one person one after the other', async () => {
    const { engine, store, findFacts } = setUp();
    const steps: string[] = [];
    store.known.mockImplementation(async () => { steps.push('look'); return { total: 0, memories: [] }; });
    findFacts.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 10)); steps.push('read'); return { changes: [], usage: { inputTokens: 0, outputTokens: 0 } }; });
    await Promise.all([1, 2].map(() => engine.add('acct', { owner: alice, conversation, infer: true })));
    expect(steps).toEqual(['look', 'read', 'look', 'read']);
  });
});

describe('the rest', () => {
  it('shows the first version of a memory as its beginning', async () => {
    const { engine, store } = setUp();
    const memory = { id: 'm1', memory: 'Lives in Porto', userId: 'alice', agentId: null, appId: null, runId: null, eventDate: null, metadata: {}, createdAt: 't0', updatedAt: 't2' };
    store.get.mockResolvedValue(memory);
    store.history.mockResolvedValue([
      { oldMemory: 'Lives in Berlin', newMemory: 'Lives in Lisbon', changedAt: 't1' },
      { oldMemory: 'Lives in Lisbon', newMemory: 'Lives in Porto', changedAt: 't2' },
    ]);
    await expect(engine.history('acct', 'm1')).resolves.toEqual([
      { event: 'ADD', memory: 'Lives in Berlin', previousMemory: null, at: 't0' },
      { event: 'UPDATE', memory: 'Lives in Lisbon', previousMemory: 'Lives in Berlin', at: 't1' },
      { event: 'UPDATE', memory: 'Lives in Porto', previousMemory: 'Lives in Lisbon', at: 't2' },
    ]);
    store.get.mockResolvedValue(null);
    await expect(engine.history('acct', 'gone')).resolves.toBeNull();
  });

  it('does not search on words alone when the vector service is down', async () => {
    const { engine, store } = setUp({ embed: async () => [null] });
    await expect(engine.search('acct', { owner: alice, query: 'home?', limit: 5, minScore: 0 })).rejects.toMatchObject({ code: 'unavailable' });
    expect(store.search).not.toHaveBeenCalled();
  });

  it('makes a new vector only when the text changes', async () => {
    const { engine, store, embed } = setUp();
    await engine.update('acct', 'm1', { metadata: { a: 1 } });
    expect(embed).not.toHaveBeenCalled();
    expect(store.update).toHaveBeenLastCalledWith('acct', 'm1', { memory: null, embedding: null, metadata: { a: 1 } });
    await engine.update('acct', 'm1', { memory: 'New text' });
    expect(store.update).toHaveBeenLastCalledWith('acct', 'm1', { memory: 'New text', embedding: vector(1), metadata: null });
  });
});
