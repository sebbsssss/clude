import { createHash, randomInt } from 'node:crypto';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const PREFIX = 'clude_sk_';
const KEY = /^clude_sk_[A-Za-z0-9]{40}$/;

/** A new key, shown to the customer once. We keep only its fingerprint and its harmless start. */
export function newKey(): { key: string; hash: string; hint: string } {
  const key = PREFIX + Array.from({ length: 40 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
  return { key, hash: hashKey(key), hint: `${key.slice(0, PREFIX.length + 4)}…` };
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** The key in an `Authorization` header, or null when there is none that could be ours. */
export function keyFrom(header: string | undefined): string | null {
  const [scheme, key, ...rest] = (header ?? '').trim().split(/\s+/);
  return /^(bearer|token)$/i.test(scheme) && rest.length === 0 && KEY.test(key ?? '') ? key : null;
}
