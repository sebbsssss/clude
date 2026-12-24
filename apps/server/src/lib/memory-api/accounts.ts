/**
 * Customers of the memory API: their account, their keys and what is left of their month.
 * An account belongs to a login, never to an email address or wallet somebody typed.
 */
import { z } from 'zod';
import { getDb } from '@clude/shared/core/database';
import { MemoryError } from '@clude/memory-engine';
import type { TokenUsage } from '@clude/memory-engine';
import { ApiError } from './api-error.js';
import { newKey } from './keys.js';
import { allowanceOf } from './plans.js';

/** What a call takes from the monthly allowance. null = nothing. */
export type Kind = 'add' | 'search' | null;

/** The caller's account at the moment of a call. */
export interface Caller {
  accountId: string;
  /** false when the monthly allowance for this kind of call is used up. */
  allowed: boolean;
  used: number;
  limit: number | null;
  memoriesStored: number;
  maxMemories: number;
  periodStart: string;
  resetsAt: string;
}

export interface Account {
  id: string;
  plan: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  subscriptionStatus: string | null;
  /** Set when the customer has cancelled: the paid plan ends here. */
  subscriptionEndsAt: string | null;
  billingVersion: number;
}

export interface Standing {
  plan: string;
  adds: { used: number; limit: number };
  searches: { used: number; limit: number };
  memories: { stored: number; limit: number };
  periodStart: string;
  resetsAt: string;
}

export interface ApiKey {
  id: string;
  name: string;
  hint: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const MAX_KEYS = 20;

type Answer = PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;

/** Checks what comes back. A database that does not answer is "try again", never a wrong result. */
export async function ask<T>(what: string, query: Answer, shape: z.ZodType<T>): Promise<T> {
  const { data, error } = await query;
  if (error) throw new MemoryError('unavailable', `The database failed: ${what}`, { cause: error });
  const parsed = shape.safeParse(data);
  if (!parsed.success) throw new MemoryError('unavailable', `The database gave an unexpected answer: ${what}`, { cause: parsed.error });
  return parsed.data;
}

const callerRow = z
  .object({
    account_id: z.string(),
    allowed: z.boolean(),
    used: z.number(),
    monthly_limit: z.number().nullable(),
    memories_stored: z.number(),
    max_memories: z.number(),
    period_start: z.string(),
    resets_at: z.string(),
  })
  .transform(
    (r): Caller => ({
      accountId: r.account_id,
      allowed: r.allowed,
      used: r.used,
      limit: r.monthly_limit,
      memoriesStored: r.memories_stored,
      maxMemories: r.max_memories,
      periodStart: r.period_start,
      resetsAt: r.resets_at,
    }),
  );

/** null when the key does not exist or was revoked. */
export async function openWithKey(keyHash: string, kind: Kind): Promise<Caller | null> {
  const query = getDb().rpc('platform_open', { p_key_hash: keyHash, p_kind: kind });
  return (await ask('open with a key', query, z.array(callerRow)))[0] ?? null;
}

export async function openWithLogin(loginId: string, kind: Kind): Promise<Caller> {
  const { id } = await accountOf(loginId);
  const [caller] = await ask('open with a login', getDb().rpc('platform_take', { p_account: id, p_kind: kind }), z.array(callerRow));
  if (!caller) throw new MemoryError('unavailable', 'The account is gone');
  return caller;
}

export async function giveBack(caller: Caller, kind: Kind): Promise<void> {
  const args = { p_account: caller.accountId, p_period_start: caller.periodStart, p_kind: kind };
  await ask('give back', getDb().rpc('platform_give_back', args), z.unknown());
}

/** Remembers what the model used, so that the real cost of every customer is known. */
export async function countTokens(caller: Caller, usage: TokenUsage): Promise<void> {
  const args = {
    p_account: caller.accountId,
    p_period_start: caller.periodStart,
    p_input: usage.inputTokens,
    p_output: usage.outputTokens,
  };
  await ask('count tokens', getDb().rpc('platform_count_tokens', args), z.unknown());
}

const standingRow = z.object({
  plan: z.string(),
  adds_used: z.number(),
  adds_per_month: z.number(),
  searches_used: z.number(),
  searches_per_month: z.number(),
  memories_stored: z.number(),
  max_memories: z.number(),
  period_start: z.string(),
  resets_at: z.string(),
});

export async function standingOf(accountId: string): Promise<Standing> {
  const [r] = await ask('standing', getDb().rpc('platform_standing', { p_account: accountId }), z.array(standingRow));
  if (!r) throw new MemoryError('unavailable', 'The account is gone');
  return {
    plan: r.plan,
    adds: { used: r.adds_used, limit: r.adds_per_month },
    searches: { used: r.searches_used, limit: r.searches_per_month },
    memories: { stored: r.memories_stored, limit: r.max_memories },
    periodStart: r.period_start,
    resetsAt: r.resets_at,
  };
}

const ACCOUNT_COLUMNS =
  'id, plan, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_ends_at, billing_version';
const accountRow = z
  .object({
    id: z.string(),
    plan: z.string(),
    stripe_customer_id: z.string().nullable(),
    stripe_subscription_id: z.string().nullable(),
    subscription_status: z.string().nullable(),
    subscription_ends_at: z.string().nullable(),
    billing_version: z.number(),
  })
  .transform(
    (r): Account => ({
      id: r.id,
      plan: r.plan,
      stripeCustomerId: r.stripe_customer_id,
      stripeSubscriptionId: r.stripe_subscription_id,
      subscriptionStatus: r.subscription_status,
      subscriptionEndsAt: r.subscription_ends_at,
      billingVersion: r.billing_version,
    }),
  );

export async function findAccount(by: 'login_id' | 'stripe_customer_id', value: string): Promise<Account | null> {
  const query = getDb().from('platform_accounts').select(ACCOUNT_COLUMNS).eq(by, value).maybeSingle();
  return ask('find account', query, accountRow.nullable());
}

/** Everybody who was ever on their way to pay, in the order of their accounts and starting behind `after`. */
export async function listCustomers(after: string | null, limit: number): Promise<{ accountId: string; customerId: string }[]> {
  let query = getDb().from('platform_accounts').select('id, stripe_customer_id').not('stripe_customer_id', 'is', null);
  if (after) query = query.gt('id', after);
  const row = z
    .object({ id: z.string(), stripe_customer_id: z.string() })
    .transform((r) => ({ accountId: r.id, customerId: r.stripe_customer_id }));
  return ask('list customers', query.order('id').limit(limit), z.array(row));
}

/** The account of a login. The first visit opens a free one. */
export async function accountOf(loginId: string): Promise<Account> {
  const existing = await findAccount('login_id', loginId);
  if (existing) return existing;
  const created = getDb()
    .from('platform_accounts')
    .upsert({ login_id: loginId, plan: 'free', ...allowanceOf('free') }, { onConflict: 'login_id', ignoreDuplicates: true });
  await ask('open account', created, z.unknown());
  const account = await findAccount('login_id', loginId);
  if (!account) throw new MemoryError('unavailable', 'The new account cannot be found');
  return account;
}

/** Writes only if nobody else changed the billing state since `account` was read. */
export async function updateBilling(account: Account, values: Record<string, string | number | null>): Promise<boolean> {
  const query = getDb()
    .from('platform_accounts')
    .update({ ...values, billing_version: account.billingVersion + 1, updated_at: new Date().toISOString() })
    .eq('id', account.id)
    .eq('billing_version', account.billingVersion)
    .select('id');
  return (await ask('update billing', query, z.array(z.unknown()))).length > 0;
}

const KEY_COLUMNS = 'id, name, hint, created_at, last_used_at';
const keyRow = z
  .object({ id: z.string(), name: z.string(), hint: z.string(), created_at: z.string(), last_used_at: z.string().nullable() })
  .transform((r): ApiKey => ({ id: r.id, name: r.name, hint: r.hint, createdAt: r.created_at, lastUsedAt: r.last_used_at }));

/** The keys that work, newest first. */
export async function listKeys(accountId: string): Promise<ApiKey[]> {
  const query = getDb()
    .from('platform_api_keys')
    .select(KEY_COLUMNS)
    .eq('account_id', accountId)
    .is('revoked_at', null)
    .order('created_at', { ascending: false });
  return ask('list keys', query, z.array(keyRow));
}

/** The only moment the key itself is known. */
export async function createKey(accountId: string, name: string): Promise<ApiKey & { key: string }> {
  if ((await listKeys(accountId)).length >= MAX_KEYS) {
    throw new ApiError(409, 'too_many_keys', `An account can have ${MAX_KEYS} keys. Delete one you no longer use`);
  }
  const { key, hash, hint } = newKey();
  const query = getDb()
    .from('platform_api_keys')
    .insert({ account_id: accountId, name, key_hash: hash, hint })
    .select(KEY_COLUMNS)
    .single();
  return { ...(await ask('create key', query, keyRow)), key };
}

/** false when the account has no such key. */
export async function revokeKey(accountId: string, keyId: string): Promise<boolean> {
  const query = getDb()
    .from('platform_api_keys')
    .update({ revoked_at: new Date().toISOString() })
    .eq('account_id', accountId)
    .eq('id', keyId)
    .is('revoked_at', null)
    .select('id');
  return (await ask('revoke key', query, z.array(z.unknown()))).length > 0;
}
