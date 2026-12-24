import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

// --- Mocks ---
const mockRegisterAgent = vi.fn();
const mockCheckRateLimit = vi.fn();
/** Answers "does this email or wallet already have an account?" */
const mockAccountLookup = vi.fn();

vi.mock('@clude/brain/features/agent-tier', () => ({
  registerAgent: (...args: unknown[]) => mockRegisterAgent(...args),
  authenticateAgent: vi.fn(),
  recordAgentInteraction: vi.fn(),
}));

vi.mock('@clude/shared/utils/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}));

vi.mock('@clude/shared/core/database', () => ({
  getDb: vi.fn(() => {
    const filters: Record<string, unknown> = {};
    const query = {
      from: () => query,
      select: () => query,
      eq: (column: string, value: unknown) => { filters[column] = value; return query; },
      limit: async () => mockAccountLookup(filters),
    };
    return query;
  }),
}));

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
  }),
}));

const WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

async function request(
  server: http.Server,
  method: 'GET' | 'POST',
  path: string,
  opts: { body?: Record<string, any>; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}${path}`;
  const init: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json', ...opts.headers },
  };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const res = await fetch(url, init);
  let body: any;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

describe('POST /api/cortex/register', () => {
  let server: http.Server;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    const { cortexRoutes } = await import('../cortex.routes.js');
    app.use('/api/cortex', cortexRoutes());
    server = app.listen(0);
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    mockRegisterAgent.mockReset().mockResolvedValue({ agentId: 'agent_new', apiKey: 'clk_new' });
    mockCheckRateLimit.mockReset().mockResolvedValue(true);
    mockAccountLookup.mockReset().mockResolvedValue({ data: [], error: null });
  });

  const register = (body: Record<string, unknown>) => request(server, 'POST', '/api/cortex/register', { body });

  it('gives a new email a fresh key and only notes the address', async () => {
    const res = await register({ name: 'cli-test', email: ' Alice@Example.com ' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ apiKey: 'clk_new', agentId: 'agent_new', wallet: null });
    expect(mockRegisterAgent).toHaveBeenCalledWith('cli-test', 'AGENT_VERIFIED', { signup_email: 'alice@example.com' });
  });

  it('gives a new wallet a fresh key and only notes the address', async () => {
    const res = await register({ name: 'cli-test', wallet: WALLET });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ apiKey: 'clk_new', wallet: null });
    expect(mockRegisterAgent).toHaveBeenCalledWith('cli-test', 'AGENT_VERIFIED', { signup_wallet: WALLET });
  });

  it.each([
    ['email', { email: 'alice@example.com' }],
    ['owner_wallet', { wallet: WALLET }],
  ])('asks people who already have an account (%s) to sign in', async (column, claim) => {
    mockAccountLookup.mockImplementation((filters) => ({ data: column in filters ? [{ id: 1 }] : [], error: null }));

    const res = await register({ name: 'cli-test', ...claim });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already registered\. Sign in/);
    expect(res.body.apiKey).toBeUndefined();
    expect(mockRegisterAgent).not.toHaveBeenCalled();
  });

  it.each([
    [{ name: 'old-installer', wallet: 'pending' }],
    [{ name: 'old-installer', wallet: '', email: '' }],
    [{ name: 'old-installer', email: null }],
  ])('still accepts what older installers send: %o', async (body) => {
    expect((await register(body)).status).toBe(200);
    expect(mockRegisterAgent).toHaveBeenCalledWith('old-installer', 'AGENT_VERIFIED', {});
  });

  it.each([
    [{ name: 'cli-test', email: 'not-an-email' }, /email/i],
    [{ name: 'a' }, /name/i],
    [{ name: 'a'.repeat(201) }, /name/i],
    [{}, /name/i],
  ])('rejects bad input: %o', async (body, message) => {
    const res = await register(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(mockRegisterAgent).not.toHaveBeenCalled();
  });

  it('returns 429 when rate limited, before looking anything up', async () => {
    mockCheckRateLimit.mockResolvedValue(false);

    const res = await register({ name: 'spammer', email: 'spam@example.com' });

    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/Too many/i);
    expect(mockAccountLookup).not.toHaveBeenCalled();
  });

  it('creates nothing when it cannot tell whether the account exists', async () => {
    mockAccountLookup.mockResolvedValue({ data: null, error: { message: 'database is down' } });

    const res = await register({ name: 'cli-test', email: 'carol@example.com' });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Registration failed');
    expect(mockRegisterAgent).not.toHaveBeenCalled();
  });
});
