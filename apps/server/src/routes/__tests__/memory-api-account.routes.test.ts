import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { accounts, billing, missingSettings } = vi.hoisted(() => ({
  missingSettings: vi.fn(),
  accounts: {
    accountOf: vi.fn(), createKey: vi.fn(), listKeys: vi.fn(), openWithLogin: vi.fn(), revokeKey: vi.fn(), standingOf: vi.fn(),
    openWithKey: vi.fn(), giveBack: vi.fn(), countTokens: vi.fn(),
  },
  billing: { checkoutUrl: vi.fn(), copySubscription: vi.fn(), paymentsReady: vi.fn(), portalUrl: vi.fn() },
}));
vi.mock('@clude/shared/config', () => ({ config: { memoryApi: { supportEmail: '' } } }));
vi.mock('@clude/shared/core/logger', () => ({ createChildLogger: () => ({ info: vi.fn(), error: vi.fn() }) }));
vi.mock('@clude/brain/auth/privy-auth', () => ({
  requirePrivyAuth: (req: Request, res: Response, next: NextFunction) => {
    if (req.get('authorization') !== 'Bearer login') return void res.status(401).json({ error: 'Sign in first' });
    req.privyUser = { userId: 'did:privy:mia' } as Request['privyUser'];
    next();
  },
}));
vi.mock('../../lib/memory-api/accounts.js', () => accounts);
vi.mock('../../lib/memory-api/billing.js', () => billing);
vi.mock('../../lib/memory-api/engine.js', () => ({ memoryEngine: vi.fn(), missingSettings }));

import { PLANS } from '../../lib/memory-api/plans';
import { memoryApiAccountRoutes } from '../memory-api-account.routes';

const account = { id: 'acc', stripeCustomerId: null, stripeSubscriptionId: null, subscriptionStatus: null, subscriptionEndsAt: null };
const standing = {
  plan: 'free', adds: { used: 3, limit: 2000 }, searches: { used: 1, limit: 10000 }, memories: { stored: 7, limit: 10000 },
  periodStart: '2026-05-01T00:00:00Z', resetsAt: '2026-06-01T00:00:00Z',
};
const app = express().use(express.json()).use('/api/platform', memoryApiAccountRoutes());
const send = (method: 'get' | 'post' | 'delete', path: string, body?: object) => {
  const call = request(app)[method](`/api/platform${path}`).set('Authorization', 'Bearer login');
  return body ? call.send(body) : call;
};

beforeEach(() => {
  vi.resetAllMocks();
  accounts.accountOf.mockResolvedValue(account);
  accounts.standingOf.mockResolvedValue(standing);
  accounts.listKeys.mockResolvedValue([]);
  billing.paymentsReady.mockReturnValue(true);
  missingSettings.mockReturnValue([]);
});

describe('what the dashboard needs', () => {
  it('shows the plans to everybody and nothing else', async () => {
    const { body } = await request(app).get('/api/platform/plans').expect(200);
    expect(body).toMatchObject({ payments: true, support: 'https://github.com/sebbsssss/clude/issues' });
    expect(body.plans.map((p: { id: string; monthly_usd: number }) => [p.id, p.monthly_usd])).toEqual(
      Object.entries(PLANS).map(([id, plan]) => [id, plan.monthlyUsd]),
    );
    for (const [method, path] of [['get', '/overview'], ['post', '/keys'], ['post', '/checkout'], ['post', '/portal'], ['post', '/refresh'], ['get', '/memory/usage']] as const) {
      expect((await request(app)[method](`/api/platform${path}`)).status, path).toBe(401);
    }
    expect(accounts.accountOf).not.toHaveBeenCalled();
  });

  it('describes the account of the person who is signed in', async () => {
    const { body } = await send('get', '/overview').expect(200);
    expect(accounts.accountOf).toHaveBeenCalledWith('did:privy:mia');
    expect(body).toEqual({
      plan: 'free', subscription: null, adds: standing.adds, searches: standing.searches, memories: standing.memories,
      resets_at: standing.resetsAt, keys: [],
    });
  });

  it('shows a new key once and never the fingerprint', async () => {
    const stored = { id: 'k1', name: 'my app', hint: 'clude_sk_…wxyz', createdAt: '2026-05-08T10:00:00Z', lastUsedAt: null };
    accounts.createKey.mockResolvedValue({ ...stored, key: 'clude_sk_secret' });
    const { body } = await send('post', '/keys', { name: '  my app ' }).expect(200);
    expect(accounts.createKey).toHaveBeenCalledWith('acc', 'my app');
    expect(body).toEqual({ id: 'k1', name: 'my app', hint: 'clude_sk_…wxyz', created_at: stored.createdAt, last_used_at: null, key: 'clude_sk_secret' });
    expect((await send('post', '/keys', { name: ' ' })).status).toBe(400);
  });

  it('asks Stripe for the state of customers only', async () => {
    await send('post', '/refresh').expect(200);
    expect(billing.copySubscription).not.toHaveBeenCalled();
    accounts.accountOf.mockResolvedValue({ ...account, stripeCustomerId: 'cus_1' });
    await send('post', '/refresh').expect(200);
    expect(billing.copySubscription).toHaveBeenCalledWith('cus_1');
  });

  it('sells only paid plans and brings the customer back to the dashboard', async () => {
    billing.checkoutUrl.mockResolvedValue('https://checkout.example');
    expect((await send('post', '/checkout', { plan: 'free' })).status).toBe(400);
    const { body } = await send('post', '/checkout', { plan: 'pro' }).set('Host', 'clude.example').expect(200);
    expect(body).toEqual({ url: 'https://checkout.example' });
    expect(billing.checkoutUrl).toHaveBeenCalledWith(expect.objectContaining({ id: 'acc' }), 'pro', 'http://clude.example/dashboard/api');
  });

  it('sells nothing while the memory itself is not set up, and still lets people cancel', async () => {
    missingSettings.mockReturnValue(['MEMORY_API_ANTHROPIC_KEY']);
    billing.portalUrl.mockResolvedValue('https://portal.example');
    expect((await request(app).get('/api/platform/plans')).body.payments).toBe(false);
    expect((await send('post', '/checkout', { plan: 'pro' })).status).toBe(503);
    expect(billing.checkoutUrl).not.toHaveBeenCalled();
    await send('post', '/portal').expect(200, { url: 'https://portal.example' });
  });
});
