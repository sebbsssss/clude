/**
 * Creates at Stripe what the Memory API sells: a product and a monthly price per paid plan, the
 * customer portal and, when an address is given, the webhook. Run it again after a change in
 * `plans.ts`: what exists is kept or updated, and customers keep the price they signed up for.
 *
 *   MEMORY_API_STRIPE_KEY=sk_... npx tsx src/bin/memory-api-stripe-setup.ts https://clude.io
 */
import Stripe from 'stripe';
import { PAID_PLANS, PLANS } from '../lib/memory-api/plans.js';
import type { PaidPlanId } from '../lib/memory-api/plans.js';
import { lookupKeyOf, NOTICES, PLAN_LABEL, PORTAL_LABEL, STRIPE_API_VERSION } from '../lib/memory-api/stripe-names.js';

/** "Software as a service, business use" in Stripe's list. Decides the sales tax. */
const TAX_CODE = 'txcd_10103001';

/** A plan as the customer portal wants it: what one can switch to. */
type PlanAtStripe = { product: string; prices: string[] };

const say = (line: string): void => void process.stdout.write(`${line}\n`);

export async function setUpStripe(stripe: Stripe, site: string | undefined): Promise<void> {
  const products: PlanAtStripe[] = [];
  for (const plan of PAID_PLANS) products.push(await setUpPlan(stripe, plan));
  await setUpPortal(stripe, products);
  if (site) await setUpWebhook(stripe, site);
}

async function setUpPlan(stripe: Stripe, plan: PaidPlanId): Promise<PlanAtStripe> {
  const { name, monthlyUsd, adds, searches, memories } = PLANS[plan];
  const product = `clude_memory_${plan}`;
  const text = {
    name: `Clude Memory API ${name}`,
    description: `${count(adds)} adds, ${count(searches)} searches a month and ${count(memories)} stored memories`,
    tax_code: TAX_CODE,
  };
  if (await exists(() => stripe.products.retrieve(product))) await stripe.products.update(product, text);
  else await stripe.products.create({ id: product, ...text });

  const key = lookupKeyOf(plan);
  const cents = monthlyUsd * 100;
  const { data } = await stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 });
  let [price] = data;
  if (price?.unit_amount !== cents || price.metadata[PLAN_LABEL] !== plan) {
    price = await stripe.prices.create({
      product,
      currency: 'usd',
      unit_amount: cents,
      recurring: { interval: 'month' },
      tax_behavior: 'exclusive',
      lookup_key: key,
      transfer_lookup_key: true, // an older price keeps its customers but is no longer sold
      metadata: { [PLAN_LABEL]: plan },
    });
    say(`${name}: new price of $${monthlyUsd} a month`);
  } else {
    say(`${name}: price of $${monthlyUsd} a month is there`);
  }
  return { product, prices: [price.id] };
}

async function setUpPortal(stripe: Stripe, products: PlanAtStripe[]): Promise<void> {
  const settings = {
    business_profile: { headline: 'Clude Memory API' },
    metadata: { [PORTAL_LABEL]: 'true' },
    features: {
      customer_update: { enabled: true, allowed_updates: ['email', 'name', 'address', 'tax_id'] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: { enabled: true, mode: 'at_period_end' },
      subscription_update: {
        enabled: true,
        default_allowed_updates: ['price'],
        products,
        proration_behavior: 'always_invoice', // a bigger plan is paid and works at once
        schedule_at_period_end: { conditions: [{ type: 'decreasing_item_amount' }] }, // a smaller one starts next month
      },
    },
  } satisfies Stripe.BillingPortal.ConfigurationCreateParams;
  const { data } = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const ours = data.find((c) => c.metadata?.[PORTAL_LABEL] === 'true');
  if (ours) await stripe.billingPortal.configurations.update(ours.id, settings);
  else await stripe.billingPortal.configurations.create(settings);
  say(`Customer portal: ${ours ? 'updated' : 'created'}`);
}

async function setUpWebhook(stripe: Stripe, site: string): Promise<void> {
  const url = new URL('/webhook/stripe/memory-api', site).toString();
  const { data } = await stripe.webhookEndpoints.list({ limit: 100 });
  const ours = data.find((w) => w.url === url);
  if (ours) {
    await stripe.webhookEndpoints.update(ours.id, { enabled_events: NOTICES });
    say(`Webhook ${url}: is there. Its signing secret can be seen in the Stripe dashboard`);
    return;
  }
  const { secret } = await stripe.webhookEndpoints.create({ url, enabled_events: NOTICES, api_version: STRIPE_API_VERSION });
  say(`Webhook ${url}: created. Set this on the server, it is shown only now:\nMEMORY_API_STRIPE_WEBHOOK_SECRET=${secret}`);
}

const count = (n: number): string => n.toLocaleString('en-US');

async function exists(find: () => Promise<unknown>): Promise<boolean> {
  try {
    await find();
    return true;
  } catch (err) {
    if (err instanceof Stripe.errors.StripeError && err.code === 'resource_missing') return false;
    throw err;
  }
}

if (require.main === module) {
  const key = process.env.MEMORY_API_STRIPE_KEY;
  if (!key) throw new Error('MEMORY_API_STRIPE_KEY is missing');
  say(key.includes('_test_') ? 'Stripe test mode' : 'Stripe LIVE mode');
  setUpStripe(new Stripe(key, { apiVersion: STRIPE_API_VERSION }), process.argv[2]).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
