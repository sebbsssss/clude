import { describe, it, expect, vi, beforeEach } from 'vitest';

// Who waits for the content index (set_memory_content_tokens) when a memory is stored.
// content-tokens.ts is the real module; only the database behind it is fake.
const h = vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
  return {
    calls: [] as Array<{ name: string; payload: any }>,
    answerIndex: null as unknown as (result: Promise<unknown>) => void,
    indexAnswer: null as unknown as Promise<unknown>,
    envelope: null as any,
    legacyEncryption: false,
  };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/database', () => {
  const from = (table: string) => {
    const builder: any = {
      insert: (payload: any) => { h.calls.push({ name: `insert ${table}`, payload }); return builder; },
      select: () => builder,
      eq: () => builder,
      single: async () => ({ data: { id: 42, hash_id: 'clude-test' }, error: null }),
      then: (resolve: any, reject: any) => Promise.resolve({ data: [], error: null }).then(resolve, reject),
    };
    return builder;
  };
  const rpc = (name: string, payload: any) => { h.calls.push({ name, payload }); return h.indexAnswer; };
  return { getDb: () => ({ from, rpc }) };
});
vi.mock('@clude/shared/core/embeddings', () => ({ isEmbeddingEnabled: () => false }));
vi.mock('@clude/shared/core/solana-client', () => ({ isRegistryEnabled: () => false, writeMemo: vi.fn() }));
vi.mock('@clude/shared/core/encryption', () => ({
  isEncryptionEnabled: () => h.legacyEncryption,
  getEncryptionPubkey: () => 'legacy-pubkey',
  encryptContent: () => 'legacy-ciphertext',
}));
vi.mock('../memory-encryption', () => ({
  encryptForStorage: async () => h.envelope,
  delegationStateForWrite: (encrypted: boolean) => (encrypted ? true : null),
}));
vi.mock('../graph', () => ({ extractAndLinkEntities: vi.fn(async () => undefined) }));

import { withOwnerWallet } from '@clude/shared/core/owner-context';
import { storeMemory } from '../memory';

const INDEX = 'set_memory_content_tokens';
const store = () =>
  storeMemory({ type: 'semantic', content: '  the plain words  ', summary: 's', source: 'demo', concepts: [] });
const hostedStore = async () => withOwnerWallet('wallet-a', store);

/** The stored id, or 'waiting' if the store has not returned after 50 ms. */
const outcome = (stored: Promise<number | null>) =>
  Promise.race([stored, new Promise(resolve => setTimeout(() => resolve('waiting'), 50))]);

beforeEach(() => {
  h.calls.length = 0;
  h.indexAnswer = new Promise(resolve => { h.answerIndex = resolve; });
  h.envelope = null;
  h.legacyEncryption = false;
});

describe('storeMemory: content index', () => {
  it('a hosted store returns while the index write is still running, and writes it once', async () => {
    expect(await outcome(hostedStore())).toBe(42);
    expect(h.calls.filter(c => c.name === INDEX)).toEqual([
      { name: INDEX, payload: { p_memory_id: 42, p_text: 'the plain words' } },
    ]);
  });

  it.each([
    ['returns an error', async () => ({ error: { message: 'no such function' } })],
    ['rejects', async () => { throw new Error('network'); }],
  ])('a hosted store succeeds when the index write %s', async (_name, answer) => {
    h.indexAnswer = answer();
    expect(await outcome(hostedStore())).toBe(42);
  });

  it.each([
    ['an envelope-encrypted memory', hostedStore, () => {
      h.envelope = { ciphertext: 'ct', ownerPubkey: 'pk', wraps: [{ recipient: 'owner', wrapped_dek: 'd', wrap_pubkey: 'w' }] };
    }],
    ['a memory under the legacy encryption', hostedStore, () => { h.legacyEncryption = true; }],
    ['a store outside a request (SDK, CLI, MCP over stdio)', store, () => {}],
  ])('%s waits until the index is written', async (_name, run, arrange) => {
    arrange();
    const stored = run();
    expect(await outcome(stored)).toBe('waiting');
    h.answerIndex(Promise.resolve({ error: null }));
    expect(await stored).toBe(42);
    expect(h.calls.filter(c => c.name === INDEX)).toEqual([
      { name: INDEX, payload: { p_memory_id: 42, p_text: 'the plain words' } },
    ]);
  });
});
