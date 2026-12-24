/**
 * What the dashboard needs for a customer of the memory API: plan, use, keys and payment, and the
 * calls themselves under /memory to look at memories and try things out. Only the list of plans is
 * open to people who are not signed in.
 */
import { Router } from 'express';
import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { requirePrivyAuth } from '@clude/brain/auth/privy-auth';
import { accountOf, createKey, listKeys, openWithLogin, revokeKey, standingOf } from '../lib/memory-api/accounts.js';
import type { Account, ApiKey } from '../lib/memory-api/accounts.js';
import { ApiError } from '../lib/memory-api/api-error.js';
import { checkoutUrl, copySubscription, paymentsReady, portalUrl } from '../lib/memory-api/billing.js';
import { missingSettings } from '../lib/memory-api/engine.js';
import { PAID_PLANS, PLANS } from '../lib/memory-api/plans.js';
import { supportLink } from '../lib/memory-api/support.js';
import { giveRequestId, memoryRoutes, sendError } from './memory-api.routes.js';

const newKeyBody = z.object({ name: z.string().trim().min(1).max(60) });
const checkoutBody = z.object({ plan: z.enum(PAID_PLANS) });

/** Nobody should pay while the memory itself cannot work yet. Those who already pay can still change and cancel. */
const sellsPlans = (): boolean => paymentsReady() && missingSettings().length === 0;

/** The login of the caller. An email address or wallet from the request never counts. */
function loginOf(req: Request): string {
  if (!req.privyUser) throw new ApiError(401, 'not_signed_in', 'Sign in first');
  return req.privyUser.userId;
}

const call =
  (work: (account: Account, req: Request) => Promise<unknown>): RequestHandler =>
  async (req, res, next) => {
    try {
      res.json(await work(await accountOf(loginOf(req)), req));
    } catch (err) {
      next(err);
    }
  };

export function memoryApiAccountRoutes(): Router {
  const router = Router();
  router.use(giveRequestId);

  // Open to everybody. The dashboard also learns from it whether this server offers the API at all.
  router.get('/plans', (_req, res) => {
    const plans = Object.entries(PLANS).map(([id, { monthlyUsd, ...plan }]) => ({ id, monthly_usd: monthlyUsd, ...plan }));
    res.set('Cache-Control', 'public, max-age=300').json({ plans, payments: sellsPlans(), support: supportLink() });
  });

  router.use(requirePrivyAuth);

  router.get('/overview', call(overview));

  router.post('/keys', call(async (account, req) => {
    const body = newKeyBody.safeParse(req.body);
    if (!body.success) throw new ApiError(400, 'invalid_request', 'Give the key a name of 1 to 60 characters');
    const { key, ...created } = await createKey(account.id, body.data.name);
    return { ...shownKey(created), key };
  }));

  router.delete('/keys/:id', call(async (account, req) => {
    const known = z.uuid().safeParse(req.params.id).success && (await revokeKey(account.id, req.params.id));
    if (!known) throw new ApiError(404, 'not_found', 'There is no such key');
    return { deleted: 1 };
  }));

  router.post('/checkout', call(async (account, req) => {
    const body = checkoutBody.safeParse(req.body);
    if (!body.success) throw new ApiError(400, 'invalid_request', `plan must be one of ${PAID_PLANS.join(', ')}`);
    if (!sellsPlans()) throw new ApiError(503, 'unavailable', 'Paid plans are not available yet');
    return { url: await checkoutUrl(account, body.data.plan, dashboardUrl(req)) };
  }));

  router.post('/portal', call(async (account, req) => ({ url: await portalUrl(account, dashboardUrl(req)) })));

  // Back from one of Stripe's pages, the customer should not have to wait for Stripe's notice.
  router.post('/refresh', call(async (account, req) => {
    if (account.stripeCustomerId) await copySubscription(account.stripeCustomerId);
    return overview(await accountOf(loginOf(req)));
  }));

  router.use('/memory', memoryRoutes((req, kind) => openWithLogin(loginOf(req), kind)));
  router.use(sendError);
  return router;
}

async function overview(account: Account): Promise<unknown> {
  const [standing, keys] = await Promise.all([standingOf(account.id), listKeys(account.id)]);
  return {
    plan: standing.plan,
    subscription: account.stripeSubscriptionId && { status: account.subscriptionStatus, ends_at: account.subscriptionEndsAt },
    adds: standing.adds,
    searches: standing.searches,
    memories: standing.memories,
    resets_at: standing.resetsAt,
    keys: keys.map(shownKey),
  };
}

function shownKey(key: ApiKey): Record<string, unknown> {
  return { id: key.id, name: key.name, hint: key.hint, created_at: key.createdAt, last_used_at: key.lastUsedAt };
}

/** Where Stripe sends the customer back to: the dashboard on the address they came from. */
function dashboardUrl(req: Request): string {
  return `${req.protocol}://${req.get('host')}/dashboard/api`;
}
