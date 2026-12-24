import { describe, expect, it } from 'vitest';
import { hashKey, keyFrom, newKey } from '../keys';

describe('API keys', () => {
  it('are long, different every time, and kept only as a fingerprint', () => {
    const keys = Array.from({ length: 200 }, newKey);
    expect(new Set(keys.map((k) => k.key)).size).toBe(200);
    for (const { key, hash, hint } of keys) {
      expect(key).toMatch(/^clude_sk_[A-Za-z0-9]{40}$/);
      expect(hash).toBe(hashKey(key));
      expect(hint).toBe(`${key.slice(0, 13)}…`);
    }
  });

  it('are read from the header that OpenAI and mem0 users know', () => {
    const { key } = newKey();
    for (const header of [`Bearer ${key}`, `bearer ${key}`, `Token ${key}`, ` Bearer  ${key} `]) expect(keyFrom(header)).toBe(key);
    for (const header of [undefined, '', key, `Basic ${key}`, `Bearer ${key}x`, `Bearer ${key} x`, 'Bearer clk_old', 'Bearer ']) expect(keyFrom(header)).toBeNull();
  });
});
