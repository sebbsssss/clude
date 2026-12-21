// Regression tests for GET /api/ansem/growth — the memory-count stats under the Ansem page.
//
// A failed COUNT used to read as 0, and the result was cached for the full 30-minute TTL.
// A failed total put "0 memories" in place of good cached stats; a failed offset count (say
// the 7-day one) made "added this week" the size of the whole corpus. These tests pin the
// fix: a failed count rejects the refresh, and a rejected refresh never changes what
// /growth returns.
import express from 'express';
import request from 'supertest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// No feed timer and no kill switch: only the /growth handler runs here.
process.env.ANSEM_FEED_TIMER = 'false';
delete process.env.ANSEM_GROWTH;

const DAY = 86_400_000;
const MINUTE = 60_000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');

/** What supabase-js resolves a `{ count: 'exact', head: true }` query with. */
interface CountResponse {
  data: null;
  count: number | null;
  error: { message: string; details?: string; hint?: string; code?: string } | null;
  status: number;
  statusText: string;
}

const H = vi.hoisted(() => {
  const DAY_MS = 86_400_000;
  const db = {
    /** Rows in the corpus "now". It grows by 500 a day, so the count before
     *  (now − d days) is `total − 500·d`. */
    total: 143_000,
    /** Counts that fail, keyed by how many days back their cutoff is (0 = the total). */
    failures: new Map<number, CountResponse>(),
    /** COUNT queries answered so far. */
    queries: 0,
    /** Every `owner_wallet` the counts were scoped to. */
    wallets: new Set<string>(),
    answer(cutoffMs: number | null): CountResponse {
      db.queries += 1;
      const daysBack = cutoffMs === null ? 0 : Math.round((Date.now() - cutoffMs) / DAY_MS);
      return (
        db.failures.get(daysBack) ?? {
          data: null,
          count: db.total - 500 * daysBack,
          error: null,
          status: 200,
          statusText: 'OK',
        }
      );
    },
  };
  return { db, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
});

// The one query shape /growth issues:
//   from('memories').select('id', { count: 'exact', head: true }).eq(..).in(..)[.lt('created_at', iso)]
vi.mock('@clude/shared/core/database', () => {
  class CountQuery {
    private cutoffMs: number | null = null;
    select() { return this; }
    eq(column: string, value: string) {
      if (column === 'owner_wallet') H.db.wallets.add(value);
      return this;
    }
    in() { return this; }
    lt(_column: string, iso: string) {
      this.cutoffMs = Date.parse(iso);
      return this;
    }
    then<A, B>(onFulfilled: (r: CountResponse) => A, onRejected?: (e: unknown) => B) {
      return Promise.resolve(H.db.answer(this.cutoffMs)).then(onFulfilled, onRejected);
    }
  }
  return { getDb: () => ({ from: () => new CountQuery() }) };
});

vi.mock('@clude/shared/core/logger', () => ({ createChildLogger: () => H.log }));
vi.mock('@clude/shared/utils/rate-limit', () => ({ checkRateLimit: vi.fn(async () => true) }));

// ── Remaining module-load imports stubbed so ansem.routes imports cleanly. ──
vi.mock('@clude/shared/config', () => ({
  config: {
    x: { searchBearer: '', ansemFeedIntervalMs: 90_000, ansemFeedMinLikes: 3, ansemFeedDailyReadCap: 40_000 },
    higgsfield: {},
    elevenlabs: {},
    openrouter: {},
  },
}));
vi.mock('@clude/shared/core/owner-context', () => ({
  withOwnerWallet: (_w: string | null, fn: () => unknown) => fn(),
}));
vi.mock('@clude/shared/core/solana-client', () => ({ writeMemo: vi.fn(), getBotWallet: vi.fn() }));
vi.mock('@clude/brain/memory', () => ({ recallMemories: vi.fn(async () => []) }));
vi.mock('@clude/shared/core/openrouter-client', () => ({
  generateOpenRouterResponse: vi.fn(),
  OPENROUTER_MODELS: {},
}));

/** The stats for the corpus above, as computed at T0. */
const GOOD = {
  total: 143_000,
  added24h: 500,
  added7d: 3_500,
  perDay: 500,
  pct7d: 2.5, // 3_500 / 139_500
  series: [
    { t: '2026-06-01', v: 136_000 },
    { t: '2026-06-03', v: 137_000 },
    { t: '2026-06-05', v: 138_000 },
    { t: '2026-06-07', v: 139_000 },
    { t: '2026-06-09', v: 140_000 },
    { t: '2026-06-11', v: 141_000 },
    { t: '2026-06-13', v: 142_000 },
    { t: '2026-06-15', v: 143_000 },
  ],
};
const EMPTY = { total: 0, added24h: 0, added7d: 0, perDay: 0, pct7d: 0, series: [] };

// How a failed head-count reaches the caller. supabase-js does not throw (the client is
// created without throwOnError): it resolves, and there is no usable `count`. The first
// four shapes below are what supabase-js 2.99 returned from a stub PostgREST server.
//
// An HTTP error from PostgREST, e.g. a statement timeout. A HEAD response carries no body,
// so `error` is just `{ message: '' }` — truthy, with nothing in it.
const HTTP_ERROR: CountResponse = {
  data: null, count: null, error: { message: '' }, status: 500, statusText: 'Internal Server Error',
};
// The request never completed (connection reset, DNS, refused).
const NETWORK_ERROR: CountResponse = {
  data: null,
  count: null,
  error: { message: 'TypeError: fetch failed', details: '', hint: '', code: '' },
  status: 0,
  statusText: '',
};
// A 2xx with no Content-Range to read the count from: no error, and no count either.
const NO_COUNT: CountResponse = { data: null, count: null, error: null, status: 200, statusText: 'OK' };
// A 2xx whose Content-Range has no total (`0-0/*`): the client parses that to NaN.
const NAN_COUNT: CountResponse = { data: null, count: NaN, error: null, status: 200, statusText: 'OK' };
// An error next to a count. The client did not produce this one (an error always came with
// a null count); it is here because a count that arrives with an error is not to be used.
const ERROR_WITH_COUNT: CountResponse = {
  data: null,
  count: 143_000,
  error: { message: 'canceling statement due to statement timeout', code: '57014' },
  status: 500,
  statusText: 'Internal Server Error',
};

/** A fresh copy of the route module, so every test starts with a cold growth cache. */
async function coldApp() {
  vi.resetModules();
  const { ansemRoutes } = await import('../ansem.routes.js');
  const app = express();
  app.use('/api/ansem', ansemRoutes());
  return app;
}

const getGrowth = (app: express.Express) => request(app).get('/api/ansem/growth');

/** Let a background refresh finish. The mocked database answers in microtasks, so one turn
 *  of the event loop is enough. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Everything handed to the logger, as one string (Error text included). */
function loggedText(): string {
  const calls = Object.values(H.log).flatMap((spy) => spy.mock.calls);
  return JSON.stringify(calls, (_key, value: unknown) =>
    value instanceof Error ? { message: value.message, stack: value.stack } : value,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  // Only the clock is faked; real timers keep the HTTP round-trip working.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  H.db.total = 143_000;
  H.db.failures.clear();
  H.db.queries = 0;
  H.db.wallets.clear();
  for (const spy of Object.values(H.log)) spy.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/ansem/growth', () => {
  it('computes the stats and the 14-day series when every count succeeds', async () => {
    const app = await coldApp();

    const res = await getGrowth(app);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(GOOD);

    // Inside the TTL the answer comes from the cache: no further counts.
    const queries = H.db.queries;
    H.db.total = 150_000;
    vi.setSystemTime(T0 + 29 * MINUTE);
    expect((await getGrowth(app)).body).toEqual(GOOD);
    expect(H.db.queries).toBe(queries);
  });

  it('keeps serving the last good stats when a count fails during a refresh', async () => {
    const app = await coldApp();
    expect((await getGrowth(app)).body).toEqual(GOOD);

    // Past the 30-minute TTL the next request refreshes in the background — and this time
    // the 7-day count fails.
    vi.setSystemTime(T0 + 31 * MINUTE);
    H.db.failures.set(7, HTTP_ERROR);

    const stale = await getGrowth(app);
    expect(stale.status).toBe(200);
    expect(stale.body).toEqual(GOOD);
    await settle();

    // The failed refresh must not have replaced the cache. Before the fix this answered
    // `added7d: 143_000` — the whole corpus — for the next 30 minutes.
    const after = await getGrowth(app);
    expect(after.status).toBe(200);
    expect(after.body).toEqual(GOOD);

    // The refresh rejected, and the handler logged it rather than passing zeros along.
    expect(H.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Ansem growth background refresh failed',
    );
  });

  it.each([
    ['fails with an HTTP error', HTTP_ERROR],
    ['fails with a network error', NETWORK_ERROR],
    ['comes back without a count', NO_COUNT],
    ['comes back with a count that is not a number', NAN_COUNT],
    ['reports an error next to a count', ERROR_WITH_COUNT],
  ])('returns the empty payload on a cold cache when a count query %s, and does not cache it', async (_label, failure) => {
    const app = await coldApp();
    H.db.failures.set(0, failure); // the total

    const res = await getGrowth(app);

    // Before the fix this answered `total: 0` with a populated series, and cached it.
    expect(res.status).toBe(200);
    expect(res.body).toEqual(EMPTY);

    // Not cached: once the retry cooldown is over and the database answers again, so does
    // the endpoint, on the first request. A cached failure would be served once more here,
    // by the stale-while-revalidate branch.
    H.db.failures.clear();
    vi.setSystemTime(T0 + 31 * MINUTE);
    const recovered = await getGrowth(app);
    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual(GOOD);
  });

  it('logs a failed count through the module logger, without the wallet address', async () => {
    const app = await coldApp();
    H.db.failures.set(7, HTTP_ERROR);

    await getGrowth(app);

    expect(H.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ status: 500, before: new Date(T0 - 7 * DAY).toISOString() }),
      'Ansem growth count failed',
    );
    const [wallet] = [...H.db.wallets];
    expect(wallet).toEqual(expect.any(String));
    expect(loggedText()).not.toContain(wallet);
  });

  // A failed refresh is not cached, so the TTL alone no longer spaces out the retries.
  // Without a cooldown every request would start another ten counts against a failing
  // database. With it, a failed refresh waits as long as a successful one: 30 minutes.
  describe('after a failed refresh', () => {
    it('leaves the database alone until the retry cooldown has passed, serving the stale stats', async () => {
      const app = await coldApp();
      expect((await getGrowth(app)).body).toEqual(GOOD);

      const failedAt = T0 + 31 * MINUTE;
      vi.setSystemTime(failedAt);
      H.db.failures.set(7, HTTP_ERROR);
      expect((await getGrowth(app)).body).toEqual(GOOD);
      await settle();

      // The database is healthy again, but inside the 30-minute cooldown nobody asks it.
      H.db.failures.clear();
      H.db.total = 150_000;
      const queries = H.db.queries;
      vi.setSystemTime(failedAt + 29 * MINUTE);
      expect((await getGrowth(app)).body).toEqual(GOOD);
      await settle();
      expect(H.db.queries).toBe(queries);

      // Once it has passed, the next request refreshes in the background as usual...
      vi.setSystemTime(failedAt + 31 * MINUTE);
      expect((await getGrowth(app)).body).toEqual(GOOD);
      await settle();
      expect(H.db.queries).toBeGreaterThan(queries);
      // ...and the one after that gets the new numbers.
      expect((await getGrowth(app)).body).toMatchObject({ total: 150_000, added7d: 3_500 });
    });

    it('answers a cold cache with the empty payload, without waiting on the database, until the cooldown has passed', async () => {
      const app = await coldApp();
      H.db.failures.set(0, HTTP_ERROR);
      expect((await getGrowth(app)).body).toEqual(EMPTY);

      H.db.failures.clear();
      const queries = H.db.queries;
      vi.setSystemTime(T0 + 29 * MINUTE);
      expect((await getGrowth(app)).body).toEqual(EMPTY);
      expect(H.db.queries).toBe(queries);

      vi.setSystemTime(T0 + 31 * MINUTE);
      expect((await getGrowth(app)).body).toEqual(GOOD);
    });
  });
});
