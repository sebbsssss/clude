import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createClient } from '@supabase/supabase-js';

/**
 * getMemoryStats sends its counts and the first page of rows together and reads
 * further pages in small batches. The result must be what reading everything one
 * after another gives. The real Supabase client runs here on a fake fetch, so a
 * failed request reaches the code the way the client really reports it.
 */
const { logWarn } = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true'; // skips config env validation at import
  return { logWarn: vi.fn() };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/database', () => ({ getDb: () => db }));
vi.mock('../graph', () => ({
  extractAndLinkEntities: vi.fn(async () => undefined),
  findSimilarEntities: vi.fn(async () => []),
  getMemoriesByEntity: vi.fn(async () => []),
  getEntityCooccurrences: vi.fn(async () => []),
}));

import { withOwnerWallet } from '@clude/shared/core/owner-context';
import { getMemoryStats, SCOPE_BOT_OWN } from '../memory';

const PAGE = 1000;
const TYPES = ['episodic', 'semantic', 'procedural', 'self_model', 'introspective'];

const typeOf = (i: number) => TYPES[i % 4]; // no introspective ones
const isEmbedded = (i: number) => i % 3 === 0;
// Every full page has a tag and a concept of its own, all equally frequent: which
// one ranks first depends only on the order in which the pages are put together.
const makeRow = (i: number) => ({
  importance: (i % 97) / 97,
  decay_factor: (i % 89) / 89,
  created_at: new Date(1_700_000_000_000 + i * 60_000).toISOString(),
  related_user: i % 2 ? `user-${i % 40}` : null,
  owner_wallet: 'OwnerA',
  tags: [`tag-${Math.floor(i / PAGE)}`],
  concepts: i % 5 ? [`concept-${Math.floor(i / PAGE)}`] : null,
});

type Failure = 'http' | 'network';
let rowCount = 0;
let reportedTotal: number | null = null; // set: the total count answers this instead
let failures: Record<string, Failure> = {}; // request name -> how it fails
let requests: { name: string; owner: string | null }[] = [];
let steps = 0; // times a request started while no other was running
let running = 0;
let pagesRunning = 0;
let mostPagesAtOnce = 0;

function nameOf(url: URL, isCount: boolean): string {
  if (url.pathname.endsWith('/dream_logs')) return 'dreams';
  if (!isCount) return `page-${Number(url.searchParams.get('offset')) / PAGE}`;
  const type = url.searchParams.get('memory_type');
  if (type) return type.replace('eq.', '');
  return url.searchParams.get('embedding') === 'not.is.null' ? 'embedded' : 'total';
}

function countFor(name: string): number {
  if (name === 'dreams') return 7;
  if (name === 'total') return reportedTotal ?? rowCount;
  const matches = name === 'embedded' ? isEmbedded : (i: number) => typeOf(i) === name;
  return Array.from({ length: rowCount }, (_, i) => i).filter(matches).length;
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const isCount = init?.method === 'HEAD';
  const name = nameOf(url, isCount);
  requests.push({ name, owner: url.searchParams.get('owner_wallet') });
  if (running++ === 0) steps++;
  if (!isCount) mostPagesAtOnce = Math.max(mostPagesAtOnce, ++pagesRunning);
  // Later pages answer sooner, so order of arrival is never page order.
  const offset = Number(url.searchParams.get('offset'));
  await new Promise((resolve) => setTimeout(resolve, isCount ? 1 : 25 - offset / PAGE));
  running--;
  if (!isCount) pagesRunning--;

  if (failures[name] === 'network') throw new TypeError('fetch failed');
  if (failures[name] === 'http') {
    return new Response(isCount ? null : '{"message":"failed"}', { status: 500 });
  }
  if (isCount) {
    return new Response(null, { headers: { 'content-range': `*/${countFor(name)}` } });
  }
  const length = Math.max(0, Math.min(PAGE, rowCount - offset));
  return new Response(JSON.stringify(Array.from({ length }, (_, i) => makeRow(offset + i))));
};

const db = createClient('http://db.invalid', 'key', { global: { fetch: fakeFetch } });

/** What the stats must be when the counts answer and the first `read` rows are aggregated. */
function expectedStats(read: number) {
  const rows = Array.from({ length: read }, (_, i) => makeRow(i));
  const pages = Array.from({ length: Math.min(10, Math.ceil(read / PAGE)) }, (_, p) => p);
  const inPage = (p: number) => rows.slice(p * PAGE, (p + 1) * PAGE);
  const average = (pick: (r: (typeof rows)[number]) => number) =>
    read ? rows.reduce((sum, r) => sum + pick(r), 0) / read : 0;
  return {
    total: countFor('total'),
    byType: Object.fromEntries(TYPES.map((t) => [t, countFor(t)])),
    avgImportance: average((r) => r.importance),
    avgDecay: average((r) => r.decay_factor),
    oldestMemory: rows[0]?.created_at ?? null,
    newestMemory: rows.at(-1)?.created_at ?? null,
    totalDreamSessions: 7,
    uniqueUsers: read ? 21 : 0, // 20 odd user numbers and the owner
    topTags: pages.map((p) => ({ tag: `tag-${p}`, count: inPage(p).length })),
    topConcepts: pages
      .map((p) => ({ concept: `concept-${p}`, count: inPage(p).filter((r) => r.concepts).length }))
      .filter((c) => c.count > 0),
    embeddedCount: countFor('embedded'),
  };
}

const statsForOwner = () => withOwnerWallet('OwnerA', () => getMemoryStats());

beforeEach(() => {
  rowCount = 0;
  reportedTotal = null;
  failures = {};
  requests = [];
  steps = 0;
  mostPagesAtOnce = 0;
  logWarn.mockClear();
});

describe('getMemoryStats: result', () => {
  it.each([0, 999, 1000, 1001, 6500])('covers all of %i rows, ties in page order', async (n) => {
    rowCount = n;
    expect(await statsForOwner()).toEqual(expectedStats(n));
  });

  it('aggregates the first 20 pages of a larger store and requests no more', async () => {
    rowCount = 25_000;
    expect(await statsForOwner()).toEqual(expectedStats(20_000));
    expect(requests.filter((r) => r.name.startsWith('page-'))).toHaveLength(20);
  });
});

describe('getMemoryStats: waiting', () => {
  it('needs a single step while the rows fit on one page', async () => {
    rowCount = 999;
    await statsForOwner();
    expect(steps).toBe(1);
    expect(requests).toHaveLength(9);
  });

  it('reads further pages together, never more than five at once', async () => {
    rowCount = 6500;
    await statsForOwner();
    expect(steps).toBe(3); // counts and page 0, pages 1-5, page 6
    expect(mostPagesAtOnce).toBe(5);
    expect(requests).toHaveLength(15);
  });
});

describe('getMemoryStats: failed requests', () => {
  it.each<Failure>(['http', 'network'])('reads every row when the total fails (%s)', async (how) => {
    rowCount = 3500;
    failures = { total: how };
    expect(await statsForOwner()).toEqual({ ...expectedStats(3500), total: 0 });
  });

  it('reads every row when the total is lower than what is stored by now', async () => {
    rowCount = 2500;
    reportedTotal = 1000;
    expect(await statsForOwner()).toEqual(expectedStats(2500));
  });

  it.each([0, 1, 3, 6])('stops at page %i when that one fails, and keeps the counts', async (page) => {
    rowCount = 8500;
    failures = { [`page-${page}`]: 'http' };
    expect(await statsForOwner()).toEqual(expectedStats(page * PAGE));
  });

  it('reports zero for a failed count, leaves the rest alone and warns about the dream log', async () => {
    rowCount = 1500;
    failures = { embedded: 'http', semantic: 'network', dreams: 'network' };
    const expected = expectedStats(1500);
    expect(await statsForOwner()).toEqual({
      ...expected,
      embeddedCount: 0,
      byType: { ...expected.byType, semantic: 0 },
      totalDreamSessions: 0,
    });
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(expect.anything(), 'Failed to count dream logs');
  });
});

describe('getMemoryStats: owner scope', () => {
  it.each([
    ['OwnerA', 'eq.OwnerA'],
    [SCOPE_BOT_OWN, 'is.null'],
  ])('puts the filter for %s on every request', async (wallet, filter) => {
    rowCount = 6500;
    await withOwnerWallet(wallet, () => getMemoryStats());
    expect(requests).toHaveLength(15);
    expect(requests.map((r) => r.owner)).toEqual(requests.map(() => filter));
  });
});
