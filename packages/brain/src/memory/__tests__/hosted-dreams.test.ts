import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The hosted dream job decides per agent whether there is enough to dream about:
 * at least 5 episodic memories in the last 7 days and at least 20 in total.
 * These tests pin who gets through, what the decision costs in queries, that every
 * query stays inside the owner's scope, and that skipped agents are still stamped.
 */
const { warn, model } = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
  return { warn: vi.fn(), model: vi.fn() };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/openrouter-client', () => ({
  isOpenRouterEnabled: () => true,
  generateOpenRouterResponse: model,
}));
vi.mock('@clude/shared/wiki-packs', () => ({
  autoCategorizeTags: (o: { existingTags?: string[] }) => o.existingTags ?? [],
  DEFAULT_PACK_ID: 'workspace',
  topicEmbedSources: () => [],
  semanticTagMatches: () => [],
}));
vi.mock('../graph', () => ({
  extractAndLinkEntities: vi.fn(async () => undefined),
  findSimilarEntities: vi.fn(async () => []),
  getMemoriesByEntity: vi.fn(async () => []),
  getEntityCooccurrences: vi.fn(async () => []),
}));

// ---- In-memory database that applies the filters and records every query ----
type Row = Record<string, any>;
interface Query { table: string; columns: string; eq: Row; patch?: Row; limit: number }

const NOW = new Date('2026-06-20T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
let agents: Row[] = [];
let memories: Row[] = [];
let queries: Query[] = [];
let failWhen: (q: Query) => boolean = () => false;

function from(table: string) {
  const q: Query = { table, columns: '', eq: {}, limit: 1000 };
  const tests: Array<(r: Row) => boolean> = [];
  let head = false;
  queries.push(q);
  const builder: any = {
    select(columns: string, opts?: { head?: boolean }) { q.columns = columns; head = !!opts?.head; return builder; },
    update(patch: Row) { q.patch = patch; return builder; },
    eq(col: string, v: unknown) { q.eq[col] = v; tests.push(r => r[col] === v); return builder; },
    in(col: string, vs: unknown[]) { tests.push(r => vs.includes(r[col])); return builder; },
    gte(col: string, v: string) { tests.push(r => r[col] >= v); return builder; },
    limit(n: number) { q.limit = n; return builder; },
    not() { return builder; },
    order() { return builder; },
    range() { return builder; },
    then(resolve: any, reject: any) {
      if (failWhen(q)) return Promise.resolve({ data: null, count: null, error: { message: 'boom' } }).then(resolve, reject);
      const rows = ({ agent_keys: agents, memories } as Record<string, Row[]>)[table] ?? [];
      const hit = rows.filter(r => tests.every(t => t(r)));
      if (q.patch) hit.forEach(r => Object.assign(r, q.patch));
      return Promise.resolve({ data: head ? null : hit.slice(0, q.limit), count: hit.length, error: null }).then(resolve, reject);
    },
  };
  return builder;
}
vi.mock('@clude/shared/core/database', () => ({ getDb: () => ({ from }) }));

import { getContextOwnerWallet } from '@clude/shared/core/owner-context';
import { runHostedDreams } from '../hosted-dreams';

function addMemories(owner: string, n: number, ageMs: number, type = 'episodic') {
  for (let i = 0; i < n; i++) {
    memories.push({
      id: memories.length + 1, owner_wallet: owner, memory_type: type, summary: 'something happened',
      created_at: new Date(NOW.getTime() - ageMs).toISOString(), importance: 0.5, decay_factor: 1,
    });
  }
}

function addAgent(name: string, recent: number, old: number) {
  agents.push({ agent_id: `id-${name}`, agent_name: name, owner_wallet: `owner-${name}`, is_active: true, metadata: { plan: name } });
  addMemories(`owner-${name}`, recent, DAY);
  addMemories(`owner-${name}`, old, 30 * DAY);
}

/** Runs the job without the pauses between agents; returns the owners that reached the model step. */
async function run(): Promise<string[]> {
  const reached = new Set<string>();
  model.mockImplementation(async () => { reached.add(String(getContextOwnerWallet())); return '[]'; });
  const job = runHostedDreams();
  await vi.runAllTimersAsync();
  await job;
  return [...reached];
}

const memoryQueries = () => queries.filter(q => q.table === 'memories');

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  agents = [];
  memories = [];
  queries = [];
  failWhen = () => false;
});
afterEach(() => { vi.useRealTimers(); });

describe('hosted dreams: who gets a dream', () => {
  it.each([
    { recent: 4, old: 100, dreams: false },
    { recent: 5, old: 15, dreams: true },
    { recent: 5, old: 14, dreams: false },
    { recent: 19, old: 0, dreams: false },
    { recent: 20, old: 0, dreams: true },
    { recent: 0, old: 0, dreams: false },
  ])('$recent recent and $old older episodic memories -> dreams: $dreams', async ({ recent, old, dreams }) => {
    addAgent('a', recent, old);
    expect(await run()).toEqual(dreams ? ['owner-a'] : []);
  });

  it('counts neither other memory types, nor other owners, nor what is just older than 7 days', async () => {
    addAgent('a', 4, 100);
    addMemories('owner-a', 50, DAY, 'semantic');
    addMemories('owner-b', 50, DAY);
    addMemories('owner-a', 1, 7 * DAY + 1000);
    expect(await run()).toEqual([]);
  });

  it('does not count other memory types towards the 20 in total', async () => {
    addAgent('a', 6, 10);
    addMemories('owner-a', 50, DAY, 'semantic');
    expect(await run()).toEqual([]);
  });
});

describe('hosted dreams: cost of the decision', () => {
  beforeEach(() => {
    for (let i = 0; i < 48; i++) addAgent(`idle-${i}`, i % 5, i % 2 ? 100 : 0);
    addAgent('new', 6, 0);
    addAgent('busy', 12, 100);
  });

  it('spends one small query on an agent without recent memories, two on one with too few in total', async () => {
    expect(await run()).toEqual(['owner-busy']);
    const perOwner = (name: string) => memoryQueries().filter(q => q.eq.owner_wallet === `owner-${name}`);
    for (let i = 0; i < 48; i++) expect(perOwner(`idle-${i}`).map(q => [q.columns, q.limit])).toEqual([['id', 5]]);
    expect(perOwner('new').map(q => [q.columns, q.limit])).toEqual([['id', 5], ['id', 20]]);
    expect(perOwner('busy').map(q => [q.columns, q.limit])).toEqual([['id', 5], ['id', 20], ['*', 50]]);
    // 1 agent list + 53 memory queries + 50 stamps
    expect(queries).toHaveLength(104);
  });

  it('scopes every memory query to one owner of the list', async () => {
    await run();
    const owners = new Set(agents.map(a => a.owner_wallet));
    expect(memoryQueries().length).toBeGreaterThanOrEqual(agents.length);
    expect(memoryQueries().filter(q => !owners.has(q.eq.owner_wallet))).toEqual([]);
  });

  it('still stamps skipped agents and keeps their other metadata', async () => {
    await run();
    expect(agents.filter(a => !a.metadata.lastHostedDream)).toEqual([]);
    expect(agents.map(a => a.metadata.plan)).toEqual(agents.map(a => a.agent_name));
  });
});

describe('hosted dreams: failed queries', () => {
  it.each([5, 20])('skips and stamps the agent with a warning when the check for %i memories fails', async (limit) => {
    addAgent('broken', 12, 100);
    addAgent('busy', 12, 100);
    failWhen = q => q.eq.owner_wallet === 'owner-broken' && q.limit === limit;
    expect(await run()).toEqual(['owner-busy']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ agentName: 'broken', error: 'boom' }, expect.any(String));
    expect(agents[0].metadata.lastHostedDream).toBeTruthy();
  });

  it('does not ask the model when loading the memories fails after both checks passed', async () => {
    addAgent('a', 12, 100);
    failWhen = q => q.table === 'memories' && q.columns === '*';
    expect(await run()).toEqual([]);
    expect(model).not.toHaveBeenCalled();
  });
});
