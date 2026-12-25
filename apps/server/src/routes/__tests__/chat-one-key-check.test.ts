/**
 * A balance or top-up request looks its key up once. The chat router shares /api/chat and checks the key
 * of every path that reaches it, so the order of the two decides. Both routers are the real ones, mounted
 * by the function the server uses.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

/** The table of every query, in the order they were sent. */
const queries = vi.hoisted((): string[] => {
  process.env.SITE_ONLY = 'true'; // the settings load without keys
  return [];
});
const OWN_WALLET = 'So11111111111111111111111111111111111111112';
const OTHER_WALLET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const LOGIN = 'did:privy:somebody';

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/brain/auth/privy-wallet-resolver', () => ({ resolveWalletsForDid: async () => [OWN_WALLET] }));
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => ({
    from: (table: string) => {
      queries.push(table);
      let known = false;
      const answer = (): { data: unknown; error: { message: string } | null } => {
        if (table === 'chat_balances') return { data: { balance_usdc: '7' }, error: null };
        if (table !== 'agent_keys') return { data: null, error: null };
        return known
          ? { data: { id: 1, agent_id: 'a', owner_wallet: OWN_WALLET, privy_did: LOGIN }, error: null }
          : { data: null, error: { message: 'no rows' } };
      };
      const query: Record<string, unknown> = {
        eq: (_column: string, value: unknown) => {
          if (value === 'clk_good' || value === LOGIN) known = true;
          return query;
        },
        then: (resolve: (result: unknown) => void) => resolve(answer()),
      };
      for (const step of ['select', 'order', 'limit', 'range', 'single']) query[step] = () => query;
      return query;
    },
  }),
}));

import { mountChatRoutes } from '../index.js';
import { topupApiRoutes } from '../topup.routes.js';

/** Every billing route, read from the router itself, so that one added later is checked as well. */
const billingRoutes = topupApiRoutes().stack.map(({ route }) => `${route?.stack[0].method.toUpperCase()} ${route?.path}`);

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  // What optionalPrivyAuth does for a valid login
  if (req.headers.authorization === 'Bearer login') req.privyUser = { userId: LOGIN, appId: 'app', sessionId: 's' };
  next();
});
mountChatRoutes(app);
const server = http.createServer(app);

async function ask(route: string, token?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const [method, path] = route.split(' ');
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    ...(method === 'POST' && { body: '{}' }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeAll(() => new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); }));
afterAll(() => { server.close(); server.closeAllConnections(); });
beforeEach(() => { queries.length = 0; });

it('knows the billing routes', () => {
  expect(billingRoutes).toEqual(expect.arrayContaining([
    'GET /balance', 'GET /topup/history', 'GET /topup/status/:intentId', 'POST /topup/confirm', 'POST /topup/intent',
  ]));
});

describe.each(billingRoutes)('%s', (route) => {
  it('looks a good key up once', async () => {
    expect((await ask(route, 'clk_good')).status).not.toBe(401);
    expect(queries.filter((table) => table === 'agent_keys')).toHaveLength(1);
  });

  it('refuses a request without a key, and one with a wrong key', async () => {
    expect((await ask(route)).status).toBe(401);
    expect(queries).toEqual([]);
    expect((await ask(route, 'clk_wrong')).status).toBe(401);
    expect(queries).toEqual(['agent_keys']);
  });
});

describe('GET /balance with a login', () => {
  it('finds the account with one lookup', async () => {
    expect(await ask('GET /balance', 'login')).toMatchObject({ status: 200, body: { wallet: OWN_WALLET, balance_usdc: 7 } });
    expect(queries).toEqual(['agent_keys', 'chat_balances']);
  });

  it("shows the caller's own wallet and refuses somebody else's", async () => {
    expect((await ask(`GET /balance?wallet=${OWN_WALLET}`, 'login')).status).toBe(200);
    queries.length = 0;
    expect((await ask(`GET /balance?wallet=${OTHER_WALLET}`, 'login')).status).toBe(403);
    expect(queries).toEqual([]);
  });
});

describe('the chat routes behind the billing routes', () => {
  it.each([['GET /conversations', 'chat_conversations'], ['GET /usage/history', 'chat_usage']])('%s still needs a key', async (route, table) => {
    expect((await ask(route)).status).toBe(401);
    expect(queries).toEqual([]);
    expect((await ask(route, 'clk_good')).status).toBe(200);
    expect(queries).toEqual(['agent_keys', table]);
  });

  it.each(['GET /models', 'GET /guest/status'])('%s stays open', async (route) => {
    expect((await ask(route)).status).toBe(200);
    expect(queries).toEqual([]);
  });
});
