import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../accounts';

const { stripe, db, settings, logged } = vi.hoisted(() => ({
  stripe: {
    customers: { create: vi.fn() },
    subscriptions: { list: vi.fn() },
    prices: { list: vi.fn() },
    checkout: { sessions: { list: vi.fn(), expire: vi.fn(), create: vi.fn(), retrieve: vi.fn() } },
    billingPortal: { configurations: { list: vi.fn() }, sessions: { create: vi.fn() } },
  },
  db: {
    account: null as Account | null,
    /** Every customer number leads to `account`, not only its own. */
    everybody: false,
    writes: [] as Record<string, unknown>[],
    beforeWrite: null as null | (() => void),
  },
  settings: { stripeSecretKey: 'sk_live_x', stripeWebhookSecret: 'whsec_x', stripeTax: '', allowTestPayments: false, stripeUrl: '' },
  logged: vi.fn(),
}));

vi.mock('@clude/shared/config', () => ({ config: { memoryApi: settings } }));
vi.mock('@clude/shared/core/logger', () => ({ createChildLogger: () => ({ info: vi.fn(), error: logged }) }));
vi.mock('stripe', async (original) => {
  const { default: Real } = await original<{ default: typeof import('stripe') }>();
  class Fake extends Real {
    constructor() {
      super('sk_live_x');
      Object.assign(this, stripe);
    }
  }
  return { default: Fake };
});
vi.mock('../accounts.js', () => ({
  // 1,203 customers, in the order of their accounts.
  listCustomers: async (after: string | null, limit: number) =>
    Array.from({ length: 1_203 }, (_, i) => ({ accountId: String(i).padStart(6, '0'), customerId: `cus_${i}` }))
      .filter((c) => after === null || c.accountId > after)
      .slice(0, limit),
  findAccount: async (_by: string, value: string) =>
    db.account && (db.everybody || db.account.stripeCustomerId === value) ? { ...db.account } : null,
  updateBilling: async (seen: Account, values: Record<string, unknown>) => {
    db.beforeWrite?.();
    if (!db.account || db.account.billingVersion !== seen.billingVersion) return false;
    db.writes.push(values);
    db.account = {
      ...db.account,
      billingVersion: seen.billingVersion + 1,
      ...('plan' in values
        ? {
            plan: String(values.plan),
            stripeSubscriptionId: values.stripe_subscription_id as string | null,
            subscriptionStatus: values.subscription_status as string | null,
            subscriptionEndsAt: values.subscription_ends_at as string | null,
          }
        : { stripeCustomerId: String(values.stripe_customer_id) }),
    };
    return true;
  },
}));

import Stripe from 'stripe';
import { checkoutUrl, copyAllSubscriptions, copySubscription, paymentsReady, portalUrl, receiveNotice } from '../billing';

const BACK = 'https://clude.example/dashboard/api';
const START = Date.parse('2026-05-08T10:00:00Z') / 1000;
const free: Account = {
  id: 'acc', plan: 'free', stripeCustomerId: 'cus_1', stripeSubscriptionId: null, subscriptionStatus: null, subscriptionEndsAt: null, billingVersion: 0,
};
const subscription = (more: { plan?: string; [field: string]: unknown } = {}) => {
  const { plan = 'starter', ...fields } = more;
  return {
    id: 'sub_1', customer: 'cus_1', status: 'active', billing_cycle_anchor: START, cancel_at: null, cancel_at_period_end: false,
    items: { data: [{ price: { metadata: { clude_plan: plan } }, current_period_end: START + 86_400 }] },
    ...fields,
  };
};
const atStripe = (...subscriptions: unknown[]) => stripe.subscriptions.list.mockResolvedValue({ data: subscriptions });
/** Payment pages as Stripe keeps them. Every page is made in the same second, as with two quick clicks. */
function paymentPages(...existing: string[]) {
  const pages = existing.map((id) => ({ id, created: START - 60, status: 'open', url: `https://pay.example/${id}` }));
  const find = (id: string) => pages.find((p) => p.id === id);
  stripe.checkout.sessions.create.mockImplementation(async () => {
    const page = { id: `cs_${pages.length + 1}`, created: START, status: 'open', url: `https://pay.example/cs_${pages.length + 1}` };
    pages.push(page);
    return { ...page };
  });
  stripe.checkout.sessions.list.mockImplementation(async () => ({ data: pages.filter((p) => p.status === 'open').map((p) => ({ ...p })) }));
  stripe.checkout.sessions.retrieve.mockImplementation(async (id: string) => ({ ...find(id) }));
  stripe.checkout.sessions.expire.mockImplementation(async (id: string) => {
    const page = find(id);
    if (page?.status !== 'open') throw new Error('Only open sessions can be expired');
    page.status = 'expired';
  });
  return { open: () => pages.filter((p) => p.status === 'open').map((p) => p.url), find };
}
const notice = (type: string, object: unknown, secret = 'whsec_x') => {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
  return receiveNotice(Buffer.from(payload), Stripe.webhooks.generateTestHeaderString({ payload, secret }));
};

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(settings, { stripeSecretKey: 'sk_live_x', stripeWebhookSecret: 'whsec_x', stripeTax: '', allowTestPayments: false });
  Object.assign(db, { account: { ...free }, everybody: false, writes: [], beforeWrite: null });
  atStripe();
  stripe.prices.list.mockResolvedValue({ data: [{ id: 'price_1' }] });
  paymentPages();
  stripe.billingPortal.configurations.list.mockResolvedValue({ data: [{ id: 'bpc_other', metadata: {} }, { id: 'bpc_ours', metadata: { clude_memory_api: 'true' } }] });
  stripe.billingPortal.sessions.create.mockResolvedValue({ url: 'https://portal.example' });
});

describe('the plan of a customer', () => {
  it('starts with the payment, with the allowance of the plan and a new month', async () => {
    atStripe(subscription());
    await notice('customer.subscription.created', subscription());
    expect(db.writes).toEqual([
      {
        plan: 'starter', adds_per_month: 20_000, searches_per_month: 100_000, max_memories: 100_000, stripe_subscription_id: 'sub_1',
        subscription_status: 'active', subscription_ends_at: null, usage_anchor: '2026-05-08T10:00:00.000Z',
      },
    ]);
  });

  it('follows what Stripe says now, not what an old notice says', async () => {
    atStripe(subscription());
    await notice('customer.subscription.deleted', subscription({ status: 'canceled' }));
    expect(db.account?.plan).toBe('starter');
  });

  it('is written once when several notices arrive about the same change', async () => {
    atStripe(subscription());
    await Promise.all(Array.from({ length: 10 }, () => notice('invoice.paid', { customer: 'cus_1' })));
    expect(db.writes).toHaveLength(1);
  });

  it('is looked up again when the account changed in the meantime', async () => {
    atStripe(subscription());
    db.beforeWrite = () => {
      db.beforeWrite = null;
      if (db.account) db.account.billingVersion += 1;
      atStripe(subscription({ plan: 'pro' }));
    };
    await copySubscription('cus_1');
    expect(db.writes.map((w) => w.plan)).toEqual(['pro']);
  });

  it('stays while a failed payment is tried again, and ends when Stripe gives up', async () => {
    db.account = { ...free, plan: 'starter', stripeSubscriptionId: 'sub_1', subscriptionStatus: 'active' };
    atStripe(subscription({ status: 'past_due' }));
    await copySubscription('cus_1');
    expect(db.account).toMatchObject({ plan: 'starter', subscriptionStatus: 'past_due' });
    for (const status of ['unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused']) {
      db.account = { ...free, plan: 'starter', stripeSubscriptionId: 'sub_1', subscriptionStatus: 'past_due' };
      atStripe(subscription({ status }));
      await copySubscription('cus_1');
      expect(db.account).toMatchObject({ plan: 'free', stripeSubscriptionId: null, subscriptionStatus: null });
      expect(db.writes.at(-1)).toMatchObject({ adds_per_month: 2_000 });
    }
  });

  it('does not get bigger before the bigger one is paid', async () => {
    db.account = { ...free, plan: 'starter', stripeSubscriptionId: 'sub_1', subscriptionStatus: 'active' };
    // Changed to Pro in the portal, but the card was declined.
    atStripe(subscription({ plan: 'pro', status: 'past_due' }));
    await copySubscription('cus_1');
    expect(db.account).toMatchObject({ plan: 'starter', stripeSubscriptionId: 'sub_1', subscriptionStatus: 'past_due' });
    expect(db.writes[0]).not.toHaveProperty('adds_per_month');
    atStripe(subscription({ plan: 'pro' }));
    await copySubscription('cus_1');
    expect(db.account).toMatchObject({ plan: 'pro', subscriptionStatus: 'active' });
    // A smaller one is taken over at once, and a renewal that fails changes nothing.
    atStripe(subscription({ plan: 'starter', status: 'past_due' }));
    await copySubscription('cus_1');
    expect(db.account).toMatchObject({ plan: 'starter' });
  });

  it('shows when a cancelled subscription ends', async () => {
    atStripe(subscription({ cancel_at_period_end: true }));
    await copySubscription('cus_1');
    expect(db.account?.subscriptionEndsAt).toBe('2026-05-09T10:00:00.000Z');
    atStripe(subscription({ cancel_at: START + 60 }));
    await copySubscription('cus_1');
    expect(db.account?.subscriptionEndsAt).toBe('2026-05-08T10:01:00.000Z');
  });

  it('keeps an allowance and a plan that were arranged by hand', async () => {
    db.account = { ...free, plan: 'starter', stripeSubscriptionId: 'sub_1', subscriptionStatus: 'past_due' };
    atStripe(subscription());
    await copySubscription('cus_1');
    expect(Object.keys(db.writes[0])).toEqual(['plan', 'stripe_subscription_id', 'subscription_status', 'subscription_ends_at']);
    db.account = { ...free, plan: 'enterprise' };
    await copySubscription('cus_1');
    expect(db.writes).toHaveLength(1);
  });

  it('ignores customers and subscriptions that have nothing to do with this product', async () => {
    atStripe(subscription({ plan: 'something else' }));
    await copySubscription('cus_1');
    await copySubscription('cus_unknown');
    expect(db.writes).toEqual([]);
  });

  it('is the bigger one if somebody pays twice, and we are told', async () => {
    atStripe(subscription(), subscription({ id: 'sub_2', plan: 'pro' }));
    await copySubscription('cus_1');
    expect(db.account).toMatchObject({ plan: 'pro', stripeSubscriptionId: 'sub_2' });
    expect(logged).toHaveBeenCalled();
  });

  it('is not touched by a notice that Stripe did not sign', async () => {
    atStripe(subscription());
    await expect(notice('invoice.paid', { customer: 'cus_1' }, 'whsec_wrong')).rejects.toMatchObject({ status: 400 });
    await expect(receiveNotice(Buffer.from('{}'), '')).rejects.toMatchObject({ status: 400 });
    expect(stripe.subscriptions.list).not.toHaveBeenCalled();
  });
});

describe('paying', () => {
  it('opens one payment page and closes older ones', async () => {
    const pages = paymentPages('cs_old');
    expect(await checkoutUrl(free, 'pro', BACK)).toBe('https://pay.example/cs_2');
    expect(pages.open()).toEqual(['https://pay.example/cs_2']);
    expect(stripe.prices.list).toHaveBeenCalledWith(expect.objectContaining({ lookup_keys: ['clude_memory_pro_monthly'] }));
    expect(stripe.checkout.sessions.create).toHaveBeenCalledWith({
      mode: 'subscription', customer: 'cus_1', client_reference_id: 'acc', line_items: [{ price: 'price_1', quantity: 1 }], success_url: `${BACK}?payment=done`, cancel_url: BACK,
    });
  });

  it('leaves one payment page open after clicks in several tabs at once, the one that all of them get', async () => {
    const pages = paymentPages();
    const urls = await Promise.all([checkoutUrl(free, 'starter', BACK), checkoutUrl(free, 'pro', BACK), checkoutUrl(free, 'pro', BACK)]);
    expect(pages.open()).toHaveLength(1);
    expect(new Set(urls)).toEqual(new Set(pages.open()));
  });

  it('does not let somebody pay again who has just paid in another tab', async () => {
    const pages = paymentPages('cs_old');
    // The older page is paid between our look at it and our try to close it.
    stripe.checkout.sessions.expire.mockImplementationOnce(async () => {
      Object.assign(pages.find('cs_old') ?? {}, { status: 'complete' });
      atStripe(subscription());
      throw new Error('Only open sessions can be expired');
    });
    expect(await checkoutUrl(free, 'pro', BACK)).toBe('https://portal.example');
    expect(pages.open()).toEqual([]);
  });

  it('fails when an older payment page cannot be closed', async () => {
    paymentPages('cs_old');
    stripe.checkout.sessions.expire.mockRejectedValueOnce(new Error('down'));
    await expect(checkoutUrl(free, 'pro', BACK)).rejects.toThrow('down');
  });

  it('makes one Stripe customer per account', async () => {
    db.account = { ...free, stripeCustomerId: null };
    stripe.customers.create.mockResolvedValue({ id: 'cus_new' });
    await checkoutUrl(db.account, 'starter', BACK);
    expect(stripe.customers.create).toHaveBeenCalledWith({ metadata: { account_id: 'acc' } }, { idempotencyKey: 'clude-memory-customer-acc' });
    expect(db.account.stripeCustomerId).toBe('cus_new');
  });

  it('leads to the customer portal for somebody who already pays, or still has an invoice to pay', async () => {
    for (const status of ['unpaid', 'past_due', 'active']) {
      atStripe(subscription({ status }));
      expect(await checkoutUrl(free, 'pro', BACK)).toBe('https://portal.example');
    }
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: 'cus_1', return_url: `${BACK}?payment=changed`, configuration: 'bpc_ours' });
    await expect(portalUrl({ ...free, stripeCustomerId: null }, BACK)).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['automatic', { automatic_tax: { enabled: true }, customer_update: { address: 'auto', name: 'auto' }, tax_id_collection: { enabled: true } }],
    ['managed', { managed_payments: { enabled: true } }],
  ])('asks Stripe for %s tax', async (stripeTax, options) => {
    settings.stripeTax = stripeTax;
    await checkoutUrl(free, 'pro', BACK);
    expect(stripe.checkout.sessions.create).toHaveBeenCalledWith(expect.objectContaining(options));
  });

  it('is off without keys, and with test cards unless that was allowed', async () => {
    settings.stripeSecretKey = 'sk_test_x';
    expect(paymentsReady()).toBe(false);
    await expect(checkoutUrl(free, 'pro', BACK)).rejects.toMatchObject({ status: 503 });
    await expect(notice('invoice.paid', { customer: 'cus_1' })).rejects.toMatchObject({ status: 503 });
    settings.allowTestPayments = true;
    expect(paymentsReady()).toBe(true);
    settings.stripeWebhookSecret = '';
    expect(paymentsReady()).toBe(false);
  });
});

describe('the daily comparison with Stripe', () => {
  it('ends a paid plan when the notice about its end never came', async () => {
    db.account = { ...free, plan: 'pro', stripeSubscriptionId: 'sub_1', subscriptionStatus: 'active', stripeCustomerId: 'cus_1202' };
    atStripe(subscription({ status: 'canceled' }));
    await copyAllSubscriptions();
    expect(db.account).toMatchObject({ plan: 'free', stripeSubscriptionId: null });
  });

  it('goes on after a customer it cannot read, but stops when nothing works any more', async () => {
    db.everybody = true;
    stripe.subscriptions.list.mockRejectedValueOnce(new Error('no such customer'));
    await copyAllSubscriptions();
    expect(stripe.subscriptions.list).toHaveBeenCalledTimes(1_203);
    expect(logged).toHaveBeenCalledTimes(1);
    stripe.subscriptions.list.mockClear().mockRejectedValue(new Error('down'));
    await copyAllSubscriptions();
    expect(stripe.subscriptions.list).toHaveBeenCalledTimes(5);
  });
});
