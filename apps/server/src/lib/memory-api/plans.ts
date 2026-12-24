/**
 * What each plan costs and includes. The allowance of a customer is copied into the database when
 * their plan starts, so a change here reaches new customers only. Prices must match Stripe:
 * `memory-api-stripe-setup` creates them from this list.
 */
export const PLANS = {
  free: { name: 'Free', monthlyUsd: 0, adds: 2_000, searches: 10_000, memories: 10_000 },
  starter: { name: 'Starter', monthlyUsd: 19, adds: 20_000, searches: 100_000, memories: 100_000 },
  pro: { name: 'Pro', monthlyUsd: 99, adds: 120_000, searches: 600_000, memories: 1_000_000 },
} as const;

export type PlanId = keyof typeof PLANS;
export const PAID_PLANS = ['starter', 'pro'] as const satisfies readonly PlanId[];
export type PaidPlanId = (typeof PAID_PLANS)[number];

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === 'string' && Object.hasOwn(PLANS, value);
}

/** The columns of `platform_accounts` that hold the allowance. */
export function allowanceOf(plan: PlanId): { adds_per_month: number; searches_per_month: number; max_memories: number } {
  const { adds, searches, memories } = PLANS[plan];
  return { adds_per_month: adds, searches_per_month: searches, max_memories: memories };
}
