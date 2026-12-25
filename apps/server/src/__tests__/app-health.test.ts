/** GET /health: how often it asks the database, and what it says in between. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

vi.mock('../routes', () => ({ mountApiRoutes: vi.fn() }));
vi.mock('../routes/static.routes', () => ({
  staticRoutes: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../routes/marketplace-payments.routes', () => ({
  packMarketplaceStripeWebhookRoutes: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@clude/brain/auth/privy-auth', () => ({ optionalPrivyAuth: vi.fn() }));

type Answer = { error: { message: string } | null };
const OK: Answer = { error: null };
const DOWN: Answer = { error: { message: 'down' } };

const { getDb, query } = vi.hoisted(() => ({ getDb: vi.fn(), query: vi.fn() }));
vi.mock('@clude/shared/core/database', () => ({ getDb }));

/** Stands in for the query builder: awaiting it sends the query, as with the real client. */
function builder() {
  let signal: AbortSignal | undefined;
  const self = {
    from: () => self,
    select: () => self,
    limit: () => self,
    abortSignal: (s: AbortSignal) => {
      signal = s;
      return self;
    },
    then: (resolve: (a: Answer) => void, reject: (e: unknown) => void) =>
      Promise.resolve(query(signal)).then(resolve, reject),
  };
  return { from: self.from };
}

let server: Server;

async function health(): Promise<{ code: number; body: Record<string, string> }> {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`);
  return { code: res.status, body: (await res.json()) as Record<string, string> };
}

const START = Date.parse('2026-01-01T00:00:00.000Z');
const at = (seconds: number) => vi.setSystemTime(START + seconds * 1000);

beforeEach(async () => {
  vi.stubEnv('NODE_ENV', 'production'); // no dev proxy
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  query.mockReset().mockResolvedValue(OK);
  getDb.mockReset().mockImplementation(builder);
  vi.resetModules(); // a fresh process: nothing remembered yet
  const { createServer } = await import('../app');
  server = createServer().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('GET /health', () => {
  it('asks the database once for 20 calls within 5 minutes and says when it asked', async () => {
    for (let i = 0; i < 20; i++) {
      at(i * 15);
      const { code, body } = await health();
      expect(code).toBe(200);
      expect(body).toEqual({
        status: 'ok',
        timestamp: new Date(START + i * 15_000).toISOString(),
        database: 'connected',
        databaseCheckedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('asks again after 5 minutes and then reports an outage', async () => {
    await health();
    query.mockResolvedValue(DOWN);
    at(299);
    expect((await health()).body.database).toBe('connected');
    at(300);
    const { code, body } = await health();
    expect(code).toBe(200);
    expect(body).toMatchObject({
      status: 'degraded',
      database: 'unreachable',
      databaseCheckedAt: '2026-01-01T00:05:00.000Z',
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed check for 15 seconds only', async () => {
    query.mockResolvedValue(DOWN);
    expect((await health()).body.status).toBe('degraded');
    query.mockResolvedValue(OK);
    at(14);
    expect((await health()).body.status).toBe('degraded');
    expect(query).toHaveBeenCalledTimes(1);
    at(15);
    expect((await health()).body).toMatchObject({ status: 'ok', database: 'connected' });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('shares one running check between simultaneous calls', async () => {
    query.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(OK), 100)));
    const answers = await Promise.all(Array.from({ length: 20 }, health));
    expect(answers.every((a) => a.code === 200 && a.body.database === 'connected')).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('ends a check that hangs, so that it cannot hold up later calls', async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    let sent = () => {};
    const isSent = new Promise<void>((resolve) => (sent = resolve));
    query.mockImplementation((signal?: AbortSignal) => {
      sent();
      return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(DOWN)));
    });
    const hanging = health();
    await isSent;
    expect(timeout).toHaveBeenCalledWith(15_000);
    limit.abort();
    expect((await hanging).body.database).toBe('unreachable');
    query.mockResolvedValue(OK);
    at(15);
    expect((await health()).body.database).toBe('connected');
  });

  it("answers 'starting' while there is no database client and does not remember it", async () => {
    getDb.mockImplementation(() => {
      throw new Error('no client');
    });
    const { code, body } = await health();
    expect(code).toBe(200);
    expect(body).toEqual({
      status: 'starting',
      timestamp: '2026-01-01T00:00:00.000Z',
      database: 'not initialized',
    });
    getDb.mockImplementation(builder);
    expect((await health()).body.database).toBe('connected');
  });
});
