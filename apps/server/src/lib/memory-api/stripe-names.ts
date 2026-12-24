/**
 * How our things are called at Stripe. Used by the server and by the script that creates them, and
 * free of server settings, so that the script runs anywhere.
 */
import type Stripe from 'stripe';
import type { PaidPlanId } from './plans.js';

/** Fixed, so that a change on Stripe's side cannot change what we receive. */
export const STRIPE_API_VERSION = '2026-05-27.dahlia';

/** Label on each price: the plan it is for. */
export const PLAN_LABEL = 'clude_plan';

/** Label on our settings for Stripe's customer portal. */
export const PORTAL_LABEL = 'clude_memory_api';

/** Always points to the price that new customers pay. */
export function lookupKeyOf(plan: PaidPlanId): string {
  return `clude_memory_${plan}_monthly`;
}

/** What Stripe should tell us about. */
export const NOTICES: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
];
