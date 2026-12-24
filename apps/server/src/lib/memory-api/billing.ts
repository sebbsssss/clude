/**
 * Paid plans through Stripe.
 *
 * Stripe knows who has paid, we only copy it. Its notices can come late, twice or in the wrong
 * order, so none of them is believed: each one makes us ask Stripe how things stand right now.
 * Products, prices and the customer portal are made by `src/bin/memory-api-stripe-setup.ts`.
 */
import Stripe from 'stripe';
import { config } from '@clude/shared/config';
import { createChildLogger } from '@clude/shared/core/logger';
import { MemoryError } from '@clude/memory-engine';
import { findAccount, listCustomers, updateBilling } from './accounts.js';
import type { Account } from './accounts.js';
import { ApiError } from './api-error.js';
import { allowanceOf, isPlanId, PLANS } from './plans.js';
import type { PaidPlanId, PlanId } from './plans.js';
import { lookupKeyOf, PLAN_LABEL, PORTAL_LABEL, STRIPE_API_VERSION } from './stripe-names.js';

const log = createChildLogger('memory-api-billing');

/** Who may use a plan. "past_due": a payment failed and Stripe is still trying again. */
const ENTITLED: Stripe.Subscription['status'][] = ['active', 'trialing', 'past_due'];
/** Whose subscription is still there, so nobody should buy a second one. An "unpaid" one works again once its invoice is paid. */
const RUNNING: Stripe.Subscription['status'][] = [...ENTITLED, 'unpaid'];

let client: Stripe | undefined;

/** Test cards must not buy real plans, so a test key works only where that was switched on. */
export function paymentsReady(): boolean {
  const { stripeSecretKey, stripeWebhookSecret, allowTestPayments } = config.memoryApi;
  if (!stripeSecretKey || !stripeWebhookSecret) return false;
  return !stripeSecretKey.includes('_test_') || allowTestPayments;
}

function stripe(): Stripe {
  if (!paymentsReady()) throw new ApiError(503, 'unavailable', 'Paid plans are not available yet');
  return (client ??= new Stripe(config.memoryApi.stripeSecretKey, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 2,
    timeout: 20_000,
    ...stripeAddress(),
  }));
}

/** Only for tests: another address that speaks the Stripe API. */
function stripeAddress(): Pick<NonNullable<ConstructorParameters<typeof Stripe>[1]>, 'protocol' | 'host' | 'port'> {
  if (!config.memoryApi.stripeUrl) return {};
  const { protocol, hostname, port } = new URL(config.memoryApi.stripeUrl);
  return { protocol: protocol === 'http:' ? 'http' : 'https', host: hostname, port: port || undefined };
}

/**
 * The page where this customer pays for `plan`, or changes the plan they already pay for.
 * `returnTo` gets the mark `payment=done` or `payment=changed`, which tells the dashboard to look again.
 */
export async function checkoutUrl(account: Account, plan: PaidPlanId, returnTo: string): Promise<string> {
  const customer = account.stripeCustomerId ?? (await createCustomer(account));
  const portal = () => portalUrl({ ...account, stripeCustomerId: customer }, returnTo);
  if (await hasSubscription(customer)) return portal();

  const { data: prices } = await stripe().prices.list({ lookup_keys: [lookupKeyOf(plan)], active: true, limit: 1 });
  if (prices.length === 0) throw new MemoryError('unavailable', `Stripe has no price for ${plan}. Run memory-api-stripe-setup`);

  const ours = await stripe().checkout.sessions.create({
    mode: 'subscription',
    customer,
    client_reference_id: account.id,
    line_items: [{ price: prices[0].id, quantity: 1 }],
    success_url: `${returnTo}?payment=done`,
    cancel_url: returnTo,
    ...taxOptions(),
  });

  // One open payment page per customer. With two, somebody could pay for two subscriptions. We look
  // only now that ours is open: of two clicks at the same moment, at least one then sees both pages.
  const { data: open } = await stripe().checkout.sessions.list({ customer, status: 'open', limit: 100 });
  const [newest = ours, ...older] = open.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  for (const session of older) await closePage(session.id);
  if (await hasSubscription(customer)) {
    // One of the older pages was paid in the meantime.
    await closePage(newest.id);
    return portal();
  }
  if (!newest.url) throw new MemoryError('unavailable', 'Stripe gave no payment page');
  return newest.url;
}

async function hasSubscription(customer: string): Promise<boolean> {
  const { data } = await stripe().subscriptions.list({ customer, status: 'all', limit: 100 });
  return data.some((s) => RUNNING.includes(s.status) && planOf(s) !== null);
}

/** Nobody can pay on this page any more, unless they already have. */
async function closePage(sessionId: string): Promise<void> {
  try {
    await stripe().checkout.sessions.expire(sessionId);
  } catch (err) {
    // Another click may have closed it first, or it was paid at this very moment.
    const { status } = await stripe().checkout.sessions.retrieve(sessionId);
    if (status === 'open') throw err;
  }
}

function taxOptions(): Pick<
  Stripe.Checkout.SessionCreateParams,
  'managed_payments' | 'automatic_tax' | 'customer_update' | 'tax_id_collection'
> {
  switch (config.memoryApi.stripeTax) {
    case 'managed':
      return { managed_payments: { enabled: true } };
    case 'automatic':
      return {
        automatic_tax: { enabled: true },
        customer_update: { address: 'auto', name: 'auto' },
        tax_id_collection: { enabled: true },
      };
    default:
      return {};
  }
}

async function createCustomer(account: Account): Promise<string> {
  const { id } = await stripe().customers.create(
    { metadata: { account_id: account.id } },
    { idempotencyKey: `clude-memory-customer-${account.id}` }, // two clicks at once give one customer
  );
  await updateBilling(account, { stripe_customer_id: id });
  // Either we have just stored it, or somebody else did: with the same key they got the same customer.
  const stored = await findAccount('stripe_customer_id', id);
  if (stored?.id !== account.id) throw new MemoryError('unavailable', 'The new Stripe customer could not be stored');
  return id;
}

/** Stripe's own page for invoices, cards, changing the plan and cancelling. */
export async function portalUrl(account: Account, returnTo: string): Promise<string> {
  if (!account.stripeCustomerId) throw new ApiError(409, 'no_subscription', 'There is no paid plan yet');
  const { data: configurations } = await stripe().billingPortal.configurations.list({ active: true, limit: 100 });
  const ours = configurations.find((c) => c.metadata?.[PORTAL_LABEL] === 'true');
  const session = await stripe().billingPortal.sessions.create({
    customer: account.stripeCustomerId,
    return_url: `${returnTo}?payment=changed`,
    ...(ours ? { configuration: ours.id } : {}),
  });
  return session.url;
}

/** Checks that a notice really comes from Stripe and brings the account it is about up to date. */
export async function receiveNotice(body: Buffer, signature: string): Promise<void> {
  const api = stripe();
  let event: Stripe.Event;
  try {
    event = api.webhooks.constructEvent(body, signature, config.memoryApi.stripeWebhookSecret);
  } catch {
    throw new ApiError(400, 'invalid_request', 'The signature is not valid');
  }
  switch (event.type) {
    case 'checkout.session.completed':
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const { customer } = event.data.object;
      if (customer) await copySubscription(typeof customer === 'string' ? customer : customer.id);
    }
  }
}

/** Gives an account the plan that Stripe says is paid for, or the free one. */
export async function copySubscription(customerId: string): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    // The account first, then Stripe: if the account changes in between, what we read may be old,
    // `updateBilling` refuses it and we look again.
    const account = await findAccount('stripe_customer_id', customerId);
    if (!account) return; // buys something else from us, such as a memory pack
    const { plan } = account;
    if (!isPlanId(plan)) return; // a deal made by hand stays as it is
    const { data } = await stripe().subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
    if (data.filter(isEntitled).length > 1) {
      log.error({ account: account.id }, 'This customer pays for more than one subscription. Cancel and refund one in Stripe');
    }
    const current = currentOf(data, plan);
    if (isUpToDate(account, current) || (await updateBilling(account, billingFrom(account, current)))) return;
  }
  throw new MemoryError('unavailable', 'The billing state kept changing');
}

const CUSTOMERS_AT_ONCE = 500;

/**
 * Compares every customer with Stripe, once a day. A notice that never arrived would otherwise
 * leave a paid plan with somebody who no longer pays for it, or keep it from somebody who does.
 */
export async function copyAllSubscriptions(): Promise<void> {
  let checked = 0;
  let failedInARow = 0;
  for (let after: string | null = null; ; ) {
    const customers: { accountId: string; customerId: string }[] = await listCustomers(after, CUSTOMERS_AT_ONCE);
    for (const { accountId, customerId } of customers) {
      try {
        await copySubscription(customerId);
        checked++;
        failedInARow = 0;
      } catch (err) {
        log.error({ err, account: accountId }, 'Could not compare a customer with Stripe');
        if (++failedInARow === 5) return; // Stripe or the database is down. Tomorrow is another day
      }
    }
    if (customers.length < CUSTOMERS_AT_ONCE) break;
    after = customers[customers.length - 1].accountId;
  }
  log.info({ checked }, 'All customers compared with Stripe');
}

interface Current {
  subscription: Stripe.Subscription;
  plan: PlanId;
}

/** Several notices arrive at once for most changes. Only the first of them has something to write. */
function isUpToDate(account: Account, current: Current | null): boolean {
  const end = current && endOf(current.subscription);
  return (
    account.plan === (current?.plan ?? 'free') &&
    account.stripeSubscriptionId === (current?.subscription.id ?? null) &&
    account.subscriptionStatus === (current?.subscription.status ?? null) &&
    toTime(account.subscriptionEndsAt) === toTime(end)
  );
}

function billingFrom(account: Account, current: Current | null): Record<string, string | number | null> {
  const plan = current?.plan ?? 'free';
  if (plan !== account.plan) log.info({ account: account.id, from: account.plan, to: plan }, 'Plan changes');
  return {
    plan,
    // Copied only when the plan changes, so a bigger allowance given by hand is kept.
    ...(plan === account.plan ? {} : allowanceOf(plan)),
    stripe_subscription_id: current?.subscription.id ?? null,
    subscription_status: current?.subscription.status ?? null,
    subscription_ends_at: current ? endOf(current.subscription) : null,
    // The month of a paying customer starts on the day they pay.
    ...(current && current.subscription.id !== account.stripeSubscriptionId
      ? { usage_anchor: toIso(current.subscription.billing_cycle_anchor) }
      : {}),
  };
}

/**
 * The best plan among those a customer pays for. While a payment is failing nobody moves up from
 * the plan they `had`: Stripe changes the price first and asks for the money after, so a card that
 * is declined would otherwise give the bigger plan for as long as Stripe keeps trying.
 */
function currentOf(subscriptions: Stripe.Subscription[], had: PlanId): Current | null {
  const price = (plan: PlanId) => PLANS[plan].monthlyUsd;
  const [best] = subscriptions
    .filter(isEntitled)
    .map((subscription): Current => {
      const bought = planOf(subscription) ?? 'free';
      return { subscription, plan: subscription.status === 'past_due' && price(bought) > price(had) ? had : bought };
    })
    .sort((a, b) => price(b.plan) - price(a.plan));
  return best ?? null;
}

function isEntitled(subscription: Stripe.Subscription): boolean {
  return ENTITLED.includes(subscription.status) && planOf(subscription) !== null;
}

function planOf(subscription: Stripe.Subscription): PlanId | null {
  const labels = subscription.items.data.map((item) => item.price.metadata[PLAN_LABEL]);
  return labels.find(isPlanId) ?? null;
}

/** When a cancelled subscription ends. null while it goes on. */
function endOf(subscription: Stripe.Subscription): string | null {
  if (subscription.cancel_at) return toIso(subscription.cancel_at);
  return subscription.cancel_at_period_end ? toIso(subscription.items.data[0].current_period_end) : null;
}

const toTime = (date: string | null): number => (date ? Date.parse(date) : 0);

function toIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
