import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryEngine } from '../engine';
import { VECTOR_SIZE } from '../types';
import type { Embed, FindFacts, KnownMemory, MemoryStore, Owner, ProposedChange } from '../types';

const alice: Owner = { userId: 'alice', agentId: '', appId: '', runId: '' };
const conversation = [{ role: 'user' as const, content: 'I moved to Lisbon.' }];
const learn = (owner: Owner = alice) => ({ owner, conversation, infer: true });
const nap = (ms: number) => new Promise((done) => setTimeout(done, ms));
const vector = (n: number): number[] => Array.from({ length: VECTOR_SIZE }, () => n);

function setUp(options: { known?: KnownMemory[]; more?: boolean; changes?: ProposedChange[]; embed?: Embed | null } = {}) {
  const known = options.known ?? [{ id: 'm1', memory: 'Lives in Berlin', eventDate: null }];
  const store = {
    known: vi.fn<MemoryStore['known']>(async () => ({ more: options.more ?? false, memories: known })),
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
  const findFacts = vi.fn<FindFacts>(async () => options.changes ?? []);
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
    await expect(engine.add('acct', { ...learn(), metadata: { from: 'chat' } })).resolves.toHaveLength(1);
    expect(embed).toHaveBeenCalledWith(['Lives in Lisbon', 'Has a cat']);
    expect(store.apply).toHaveBeenCalledWith('acct', alice, [
      { op: 'forget', id: 'm2' },
      { op: 'replace', id: 'm1', seen: 'Lives in Berlin', memory: 'Lives in Lisbon', eventDate: '2026-12-01', metadata: { from: 'chat' }, embedding: vector(1) },
      { op: 'add', memory: 'Has a cat', eventDate: null, metadata: { from: 'chat' }, embedding: vector(2) },
    ]);
  });

  it('writes nothing when nothing was learned', async () => {
    const { engine, store, embed } = setUp();
    await expect(engine.add('acct', learn())).resolves.toEqual([]);
    expect(embed).not.toHaveBeenCalled();
    expect(store.apply).not.toHaveBeenCalled();
  });

  it('looks up the closest facts only when there are too many to show all', async () => {
    const few = setUp({ more: false });
    await few.engine.add('acct', learn());
    expect(few.store.known).toHaveBeenCalledTimes(1);
    const many = setUp({ more: true });
    await many.engine.add('acct', learn());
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
      await expect(engine.add('acct', learn())).rejects.toMatchObject({ code: 'unavailable' });
      expect(store.apply).not.toHaveBeenCalled();
    }
  });

  it('works without a vector service', async () => {
    const { engine, store } = setUp({ embed: null, more: true, changes: [{ action: 'add', number: null, memory: 'One', date: null }] });
    await engine.add('acct', learn());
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
    await engine.add('acct', learn());
    await engine.add('acct', { owner: { ...alice, userId: '', agentId: 'support' }, conversation, infer: true });
    expect(findFacts.mock.calls.map(([r]) => r.about)).toEqual(['person', 'agent']);
  });

  it('reads quick messages about one person one after the other, whoever they were told to', async () => {
    const order = async (...owners: Owner[]) => {
      const { engine, store, findFacts } = setUp();
      const steps: string[] = [];
      store.known.mockImplementation(async () => { steps.push('look'); return { more: false, memories: [] }; });
      findFacts.mockImplementation(async () => { await nap(10); steps.push('read'); return []; });
      await Promise.all(owners.map((owner) => engine.add('acct', learn(owner))));
      return steps;
    };
    expect(await order(alice, { ...alice, agentId: 'sales', runId: 'r1' })).toEqual(['look', 'read', 'look', 'read']);
    // Two visitors without a name have nothing to do with each other.
    const visitor = (runId: string): Owner => ({ userId: '', agentId: 'support', appId: '', runId });
    expect(await order(visitor('r1'), visitor('r2'))).toEqual(['look', 'look', 'read', 'read']);
  });

  it('keeps what one question to the model can cost small, however long the known texts are', async () => {
    const known = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, memory: `${i} ${'long '.repeat(1_500)}`, eventDate: null }));
    const { engine, store, findFacts } = setUp({ known: [...known, { id: 'short', memory: 'Has a cat', eventDate: null }] });
    await engine.add('acct', learn());
    const shown = findFacts.mock.calls[0][0].known;
    expect(shown.reduce((sum, k) => sum + k.memory.length, 0)).toBeLessThanOrEqual(16_000);
    expect(shown.map((k) => k.id)).toEqual(['n0', 'n1', 'short']);
    // Not everything fits, so it is the closest that are shown.
    expect(store.known).toHaveBeenLastCalledWith('acct', alice, 40, [vector(1)]);
  });

  it('passes on what the model used, and gives it a time limit', async () => {
    const { engine, findFacts } = setUp();
    const onTokens = vi.fn();
    await engine.add('acct', { ...learn(), onTokens });
    expect(findFacts.mock.calls[0][0]).toMatchObject({ onTokens, signal: expect.any(AbortSignal) });
  });
});

describe('forgetting', () => {
  /** A person with `count` facts and a model that forgets everything it is shown. */
  function forgetful(count: number) {
    const kit = setUp();
    let left = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, memory: `Fact ${i}`, eventDate: null }));
    kit.store.known.mockImplementation(async (_account, _owner, max) => ({ memories: left.slice(0, max), more: left.length > max }));
    kit.store.apply.mockImplementation(async (_account, _owner, changes) => {
      const gone = new Set(changes.flatMap((c) => (c.op === 'forget' ? [c.id] : [])));
      left = left.filter((m) => !gone.has(m.id));
      return changes.map((c) => ({ event: c.op === 'forget' ? 'DELETE' : 'ADD', id: 'x', memory: null, previousMemory: null, eventDate: null }));
    });
    kit.findFacts.mockImplementation(async ({ known }) => [
      ...known.map((_, i): ProposedChange => ({ action: 'forget', number: i + 1, memory: '', date: null })),
      { action: 'add', number: null, memory: 'Wants to be forgotten', date: null },
    ]);
    return { ...kit, left: () => left.length };
  }

  it('goes on until nothing is left when there is more than the model can see at once', async () => {
    const { engine, findFacts, left } = forgetful(95);
    const changes = await engine.add('acct', learn());
    expect(left()).toBe(0);
    expect(findFacts).toHaveBeenCalledTimes(3);
    expect(changes.filter((c) => c.event === 'DELETE')).toHaveLength(95);
    expect(changes.filter((c) => c.event === 'ADD')).toHaveLength(1); // learned once, not in every round
  });

  it('says so when it cannot finish', async () => {
    const { engine, findFacts, left } = forgetful(1_000);
    await expect(engine.add('acct', learn())).rejects.toMatchObject({ code: 'too_long' });
    expect(findFacts).toHaveBeenCalledTimes(10);
    expect(left()).toBe(600);
  });

  it('does not ask a second time when nothing had to go', async () => {
    const { engine, findFacts } = setUp({ more: true, changes: [{ action: 'add', number: null, memory: 'One', date: null }] });
    await engine.add('acct', learn());
    expect(findFacts).toHaveBeenCalledTimes(1);
  });
});

describe('deleting a person while something about them is still being read', () => {
  const fact: ProposedChange = { action: 'add', number: null, memory: 'Lives in Lisbon', date: null };

  it('stores nothing more about them', async () => {
    for (const infer of [true, false]) {
      const { engine, store, findFacts, embed } = setUp({ changes: [fact] });
      findFacts.mockImplementation(async () => { await nap(20); return [fact]; });
      embed.mockImplementation(async (texts) => { await nap(20); return texts.map(() => vector(1)); });
      const adding = engine.add('acct', { ...learn({ ...alice, agentId: 'support' }), infer });
      await nap(5);
      await expect(engine.deleteAll('acct', alice)).resolves.toBe(3);
      await expect(adding).resolves.toEqual([]);
      expect(store.apply).not.toHaveBeenCalled();
    }
  });

  it('waits for what is being stored right now, so that it is deleted too', async () => {
    const { engine, store } = setUp({ changes: [fact] });
    const steps: string[] = [];
    store.apply.mockImplementation(async () => { steps.push('storing'); await nap(20); steps.push('stored'); return []; });
    store.deleteAll.mockImplementation(async () => { steps.push('deleted'); return 1; });
    const adding = engine.add('acct', learn());
    await vi.waitFor(() => expect(steps).toEqual(['storing']), { interval: 1 });
    await engine.deleteAll('acct', alice);
    expect(steps).toEqual(['storing', 'stored', 'deleted']);
    await adding;
  });

  it('leaves everybody else alone', async () => {
    const { engine, store, findFacts } = setUp();
    findFacts.mockImplementation(async () => { await nap(20); return [fact]; });
    const others = [
      engine.add('acct', learn({ ...alice, userId: 'bob' })),
      engine.add('acct', learn({ ...alice, userId: '', agentId: 'support' })),
      engine.add('another customer', learn()),
    ];
    await nap(5);
    await engine.deleteAll('acct', alice);
    await engine.deleteAll('acct', { ...alice, userId: 'bob', agentId: 'sales' });
    await Promise.all(others);
    expect(store.apply).toHaveBeenCalledTimes(3);
    // And whatever comes after the deletion counts again.
    await engine.add('acct', learn());
    expect(store.apply).toHaveBeenCalledTimes(4);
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

  it('makes a new vector only when the text of an existing memory changes', async () => {
    const { engine, store, embed } = setUp();
    await expect(engine.update('acct', 'unknown', { memory: 'New text' })).resolves.toBeNull();
    store.get.mockResolvedValue({ id: 'm1', memory: 'Old text', userId: 'alice', agentId: null, appId: null, runId: null, eventDate: null, metadata: {}, createdAt: 't0', updatedAt: 't0' });
    await engine.update('acct', 'm1', { metadata: { a: 1 } });
    expect(embed).not.toHaveBeenCalled();
    expect(store.update).toHaveBeenLastCalledWith('acct', 'm1', { memory: null, embedding: null, metadata: { a: 1 } });
    await engine.update('acct', 'm1', { memory: 'New text' });
    expect(store.update).toHaveBeenLastCalledWith('acct', 'm1', { memory: 'New text', embedding: vector(1), metadata: null });
  });
});
