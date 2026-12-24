/**
 * The database rules, checked on a real database. Skipped unless both are set:
 *   MEMORY_TEST_SUPABASE_URL          a Supabase (or PostgREST) address with migration 050 applied
 *   MEMORY_TEST_SUPABASE_SERVICE_KEY  its service role key
 * Optional: MEMORY_TEST_SUPABASE_ANON_KEY, to prove that the public key opens nothing.
 * Uses two throw-away accounts and deletes them again.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { supabaseStore, type RpcClient } from '../supabase-store';
import { VECTOR_SIZE } from '../types';
import type { Metadata, Owner, WrittenChange } from '../types';

const url = process.env.MEMORY_TEST_SUPABASE_URL ?? '';
const serviceKey = process.env.MEMORY_TEST_SUPABASE_SERVICE_KEY ?? '';
const anonKey = process.env.MEMORY_TEST_SUPABASE_ANON_KEY ?? '';

async function rest(path: string, key: string, init: { method: string; body?: unknown }) {
  const response = await fetch(`${url}/rest/v1/${path}`, {
    method: init.method,
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', prefer: 'return=representation' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : null };
}
const client: RpcClient = {
  async rpc(fn, args) {
    const { ok, body } = await rest(`rpc/${fn}`, serviceKey, { method: 'POST', body: args });
    return ok ? { data: body, error: null } : { data: null, error: body };
  },
};

const Opened = z.array(z.object({ account_id: z.string(), plan: z.string(), allowed: z.boolean(), used: z.number(), monthly_limit: z.number().nullable(), period_start: z.string() }));
const store = supabaseStore(client);
const nobody: Owner = { userId: '', agentId: '', appId: '', runId: '' };
const owner = (names: Partial<Owner>): Owner => ({ ...nobody, ...names });
/** A vector that points mostly along one axis, so closeness is known in advance. */
const axis = (n: number, lean = 0): number[] => Array.from({ length: VECTOR_SIZE }, (_, i) => (i === n ? 1 : i === 0 ? lean : 0));
const add = (memory: string, more: { embedding?: number[] | null; metadata?: Metadata; eventDate?: string | null } = {}): WrittenChange => ({
  op: 'add', memory, eventDate: more.eventDate ?? null, metadata: more.metadata ?? {}, embedding: more.embedding ?? null,
});

describe.skipIf(!url || !serviceKey)('the store on a real database', () => {
  let ours = '';
  let theirs = '';

  beforeAll(async () => {
    const accounts = [0, 1].map(() => ({ login_id: `test-${randomUUID()}`, adds_per_month: 5, searches_per_month: 5, max_memories: 100 }));
    const { ok, body } = await rest('platform_accounts', serviceKey, { method: 'POST', body: accounts });
    expect(ok).toBe(true);
    [ours, theirs] = body.map((a: { id: string }) => a.id);
  });
  afterAll(async () => {
    if (ours) await rest(`platform_accounts?id=in.(${ours},${theirs})`, serviceKey, { method: 'DELETE' });
  });

  it('adds, repeats nothing, replaces with history, and refuses to overwrite blindly', async () => {
    const who = owner({ userId: 'replace' });
    const [first] = await store.apply(ours, who, [add('Lives in Berlin', { eventDate: '2021-03-01', metadata: { from: 'chat' } })]);
    expect(first).toMatchObject({ event: 'ADD', memory: 'Lives in Berlin', eventDate: '2021-03-01' });
    expect(await store.apply(ours, who, [add('Lives in Berlin')])).toMatchObject([{ event: 'NONE', id: first.id }]);

    const lisbon = { op: 'replace' as const, id: first.id, seen: 'Lives in Berlin', memory: 'Lives in Lisbon', eventDate: '2026-12-01', metadata: { turn: 2 }, embedding: null };
    expect(await store.apply(ours, who, [lisbon])).toMatchObject([{ event: 'UPDATE', id: first.id, previousMemory: 'Lives in Berlin' }]);
    expect(await store.get(ours, first.id)).toMatchObject({ memory: 'Lives in Lisbon', eventDate: '2026-12-01', metadata: { from: 'chat', turn: 2 }, userId: 'replace', agentId: null });
    expect(await store.history(ours, first.id)).toMatchObject([{ oldMemory: 'Lives in Berlin', newMemory: 'Lives in Lisbon' }]);

    // Someone else changed it first: the late decision is kept next to it, not on top of it.
    expect(await store.apply(ours, who, [{ ...lisbon, memory: 'Lives in Porto' }])).toMatchObject([{ event: 'ADD', memory: 'Lives in Porto' }]);
    // The new sentence is already there: only the outdated one goes.
    expect(await store.apply(ours, who, [{ ...lisbon, seen: 'Lives in Lisbon', memory: 'Lives in Porto' }])).toMatchObject([{ event: 'DELETE', previousMemory: 'Lives in Lisbon' }]);
    expect((await store.list(ours, { owner: who, metadata: null, limit: 10, before: null })).map((m) => m.memory)).toEqual(['Lives in Porto']);
  });

  it('never shows or changes one person\'s memory through another, or through nobody', async () => {
    const [secret] = await store.apply(ours, owner({ userId: 'alice', agentId: 'support' }), [add('Takes insulin', { embedding: axis(1) })]);
    const looks = { query: 'Takes insulin', embedding: axis(1), metadata: null, limit: 10, minScore: 0 };
    for (const other of [owner({ userId: 'bob' }), owner({ agentId: 'support' }), owner({ userId: 'alice', agentId: 'sales' }), owner({ userId: 'ALICE' })]) {
      expect(await store.search(ours, { ...looks, owner: other })).toEqual([]);
      expect(await store.list(ours, { owner: other, metadata: null, limit: 10, before: null })).toEqual([]);
      expect((await store.known(ours, other, 10)).memories).toEqual([]);
      expect(await store.deleteAll(ours, other)).toBe(0);
    }
    expect(await store.apply(ours, owner({ userId: 'bob' }), [{ op: 'forget', id: secret.id }])).toEqual([]);

    // Another customer, even one who knows the exact ids.
    expect(await store.search(theirs, { ...looks, owner: owner({ userId: 'alice' }) })).toEqual([]);
    expect(await store.get(theirs, secret.id)).toBeNull();
    expect(await store.history(theirs, secret.id)).toEqual([]);
    expect(await store.update(theirs, secret.id, { memory: 'x', embedding: null, metadata: null })).toBeNull();
    expect(await store.delete(theirs, secret.id)).toBe(false);

    // The person themself, with and without the agent named.
    expect(await store.search(ours, { ...looks, owner: owner({ userId: 'alice' }) })).toHaveLength(1);
    expect(await store.search(ours, { ...looks, owner: owner({ userId: 'alice', agentId: 'support' }) })).toHaveLength(1);
  });

  it('keeps what an add may look at and change apart, by run and by agent', async () => {
    const texts = async (names: Partial<Owner>) => (await store.known(ours, owner(names), 10)).memories.map((m) => m.memory).sort();
    const told = async (names: Partial<Owner>, memory: string) => (await store.apply(ours, owner(names), [add(memory, { embedding: axis(5) })]))[0].id;

    // Visitors without a name: nothing but the run tells them apart, so every name has to match.
    const first = await told({ agentId: 'shop', runId: 'r1' }, 'Lives in Berlin');
    await told({ agentId: 'shop' }, 'Answers in Spanish');
    expect(await texts({ agentId: 'shop', runId: 'r1' })).toEqual(['Lives in Berlin']);
    expect(await texts({ agentId: 'shop', runId: 'r2' })).toEqual([]);
    expect(await texts({ runId: 'r1' })).toEqual([]);
    expect(await texts({ agentId: 'shop' })).toEqual(['Answers in Spanish']);
    expect((await store.known(ours, owner({ agentId: 'shop', runId: 'r2' }), 10, [axis(5)])).memories).toEqual([]);
    const moved = { op: 'replace' as const, id: first, seen: 'Lives in Berlin', memory: 'Lives in Lisbon', eventDate: null, metadata: {}, embedding: null };
    for (const other of [{ agentId: 'shop', runId: 'r2' }, { agentId: 'shop' }, { userId: 'dora', agentId: 'shop', runId: 'r1' }]) {
      expect(await store.apply(ours, owner(other), [{ op: 'forget', id: first }])).toEqual([]);
      expect(await store.apply(ours, owner(other), [moved])).toMatchObject([{ event: 'ADD' }]);
    }
    expect(await store.get(ours, first)).toMatchObject({ memory: 'Lives in Berlin' });

    // One person: everything about them, narrowed down by the other names given.
    const support = await told({ userId: 'dora', agentId: 'support' }, 'Allergic to nuts');
    await told({ userId: 'dora', runId: 'r7' }, 'Has a cat');
    expect(await texts({ userId: 'dora' })).toEqual(['Allergic to nuts', 'Has a cat', 'Lives in Lisbon']);
    expect(await texts({ userId: 'dora', runId: 'r7' })).toEqual(['Has a cat']);
    expect(await store.apply(ours, owner({ userId: 'dora', runId: 'r7' }), [{ op: 'forget', id: support }])).toEqual([]);
    const nuts = { ...moved, id: support, seen: 'Allergic to nuts', memory: 'No longer allergic to nuts' };
    expect(await store.apply(ours, owner({ userId: 'dora' }), [nuts])).toMatchObject([{ event: 'UPDATE' }]);
    expect(await store.get(ours, support)).toMatchObject({ memory: 'No longer allergic to nuts', agentId: 'support' }); // stays where it was
    for (const names of [{ userId: 'dora' }, { agentId: 'shop' }]) await store.deleteAll(ours, owner(names));
  });

  it('ranks by meaning, and lifts the memory that holds the rare word of the question', async () => {
    const who = owner({ userId: 'ranking' });
    await store.apply(ours, who, [
      add('Prefers window seats', { embedding: axis(2, 0.4), metadata: { topic: 'travel' } }),
      add('Order 88412 was a blue chair', { embedding: axis(3, 0.3), metadata: { topic: 'shop' } }),
      add('The order book is green', { embedding: axis(4, 0.3) }),
    ]);
    const byMeaning = await store.search(ours, { owner: who, query: 'seat', embedding: axis(2), metadata: null, limit: 10, minScore: 0 });
    expect(byMeaning[0]).toMatchObject({ memory: 'Prefers window seats' });
    expect(byMeaning[0].score).toBeGreaterThan(0.9);
    const byWord = await store.search(ours, { owner: who, query: 'what about order 88412?', embedding: axis(0), metadata: null, limit: 2, minScore: 0 });
    expect(byWord[0]).toMatchObject({ memory: 'Order 88412 was a blue chair' });
    expect(byWord).toHaveLength(2);
    expect(await store.search(ours, { owner: who, query: 'seat', embedding: axis(2), metadata: { topic: 'shop' }, limit: 10, minScore: 0 })).toHaveLength(0);
    expect(await store.search(ours, { owner: who, query: 'seat', embedding: axis(2), metadata: null, limit: 10, minScore: 0.99 })).toHaveLength(0);
    const wordsOnly = await store.search(ours, { owner: who, query: "88412 & | ! ' : *", embedding: null, metadata: null, limit: 10, minScore: 0 });
    expect(wordsOnly.map((m) => m.memory)).toEqual(['Order 88412 was a blue chair']);
    for (const { score } of [...byMeaning, ...byWord, ...wordsOnly]) expect(score).toBeLessThanOrEqual(1);
  });

  it('finds what is known about each topic once there is too much to show all', async () => {
    const who = owner({ userId: 'many' });
    await store.apply(ours, who, Array.from({ length: 30 }, (_, i) => add(`Fact ${i}`, { embedding: axis(10 + i) })));
    expect(await store.known(ours, who, 30)).toMatchObject({ more: false });
    expect(await store.known(ours, who, 29)).toMatchObject({ more: true });
    const near = await store.known(ours, who, 10, [axis(15), axis(33)]);
    expect(near.more).toBe(true);
    expect(near.memories).toHaveLength(10);
    expect(near.memories.slice(0, 2).map((m) => m.memory).sort()).toEqual(['Fact 23', 'Fact 5']);
  });

  it('pages through everything exactly once, and lists people', async () => {
    const who = owner({ userId: 'many' });
    const seen: string[] = [];
    for (let before: { createdAt: string; id: string } | null = null; ; ) {
      const page = await store.list(ours, { owner: who, metadata: null, limit: 7, before });
      seen.push(...page.map((m) => m.memory));
      const last = page.at(-1);
      if (!last || page.length < 7) break;
      before = { createdAt: last.createdAt, id: last.id };
    }
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
    const people = await store.people(ours, '', 2);
    expect(people.map((p) => p.userId)).toEqual(['alice', 'many']);
    expect(people[1].memories).toBe(30);
    expect((await store.people(ours, 'many', 10)).map((p) => p.userId)).toEqual(['ranking', 'replace']);
  });

  it('changes and deletes by hand, and deleting takes the history with it', async () => {
    const who = owner({ userId: 'by-hand' });
    const [a, b] = await store.apply(ours, who, [add('One'), add('Two')]);
    expect(await store.update(ours, a.id, { memory: 'One, corrected', embedding: null, metadata: { ok: true } })).toMatchObject({ memory: 'One, corrected', metadata: { ok: true } });
    await expect(store.update(ours, a.id, { memory: 'Two', embedding: null, metadata: null })).rejects.toMatchObject({ code: 'duplicate' });
    expect(await store.history(ours, a.id)).toHaveLength(1);
    expect(await store.delete(ours, a.id)).toBe(true);
    expect(await store.delete(ours, a.id)).toBe(false);
    const left = await rest(`platform_memory_history?memory_id=eq.${a.id}`, serviceKey, { method: 'GET' });
    expect(left.body).toEqual([]);
    expect(await store.deleteAll(ours, who)).toBe(1);
    expect(await store.get(ours, b.id)).toBeNull();
    await expect(store.deleteAll(ours, nobody)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('stops at the storage limit and keeps an exact count', async () => {
    const who = owner({ userId: 'full' });
    const stored = async () => (await rest(`platform_accounts?id=eq.${ours}&select=memories_stored`, serviceKey, { method: 'GET' })).body[0].memories_stored;
    const before = await stored();
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.apply(ours, who, [add(`Many at once ${i}`), add('The same for all')])));
    expect(await stored()).toBe(before + 11);
    const room = 100 - (await stored());
    await expect(store.apply(ours, who, Array.from({ length: room + 1 }, (_, i) => add(`Too much ${i}`)))).rejects.toMatchObject({ code: 'storage_full' });
    expect(await stored()).toBe(before + 11);
    const all = await rest(`platform_memories?account_id=eq.${ours}&select=id`, serviceKey, { method: 'GET' });
    expect(all.body).toHaveLength(await stored());
  });

  it('counts calls against the monthly allowance, exactly, however many come at once', async () => {
    const key = 'c'.repeat(32) + randomUUID().replaceAll('-', '');
    await rest('platform_api_keys', serviceKey, { method: 'POST', body: { account_id: theirs, name: 'test', key_hash: key, hint: 'x' } });
    const open = async (kind: string | null) => Opened.parse((await client.rpc('platform_open', { p_key_hash: key, p_kind: kind })).data);

    const opened = (await Promise.all(Array.from({ length: 20 }, () => open('add')))).flat();
    expect(opened).toHaveLength(20);
    expect(opened.filter((o) => o.allowed)).toHaveLength(5);
    expect(Math.max(...opened.map((o) => o.used))).toBe(5);
    expect(await open(null)).toMatchObject([{ account_id: theirs, plan: 'free', allowed: true }]);

    // A call that failed on our side is given back, and searches are counted on their own.
    await client.rpc('platform_give_back', { p_account: theirs, p_period_start: opened[0].period_start, p_kind: 'add' });
    expect((await Promise.all([open('add'), open('add')])).flat().filter((o) => o.allowed)).toHaveLength(1);
    expect(await open('search')).toMatchObject([{ allowed: true, used: 1, monthly_limit: 5 }]);
    expect((await client.rpc('platform_standing', { p_account: theirs })).data).toMatchObject([{ adds_used: 5, searches_used: 1 }]);

    await rest(`platform_api_keys?key_hash=eq.${key}`, serviceKey, { method: 'PATCH', body: { revoked_at: new Date().toISOString() } });
    expect(await open('add')).toEqual([]);
    expect((await client.rpc('platform_open', { p_key_hash: 'f'.repeat(64) })).data).toEqual([]);
  });

  it.skipIf(!anonKey)('opens nothing to the public key', async () => {
    for (const table of ['platform_accounts', 'platform_api_keys', 'platform_usage', 'platform_memories', 'platform_memory_history']) {
      expect((await rest(table, anonKey, { method: 'GET' })).ok, table).toBe(false);
    }
    for (const [fn, body] of [
      ['platform_list', { p_account: ours, p_user: 'alice', p_agent: '', p_app: '', p_run: '', p_metadata: null, p_limit: 5 }],
      ['platform_people', { p_account: ours, p_after: '', p_limit: 5 }],
      ['platform_open', { p_key_hash: 'a'.repeat(64) }],
      ['platform_take', { p_account: ours, p_kind: 'add' }],
      ['platform_delete', { p_account: ours, p_user: 'alice' }],
    ] as const) {
      expect((await rest(`rpc/${fn}`, anonKey, { method: 'POST', body })).ok, fn).toBe(false);
    }
  });
});
