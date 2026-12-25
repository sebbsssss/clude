/**
 * DISCOVER with the real recall behind it. Recall reads named columns, and the on-chain proof is not
 * among them unless the route asks for it. The database here returns only the columns it was asked for.
 */
import { describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/brain/auth/privy-auth', () => ({
  optionalPrivyAuth: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { verifiedWallet?: string }).verifiedWallet = 'wallet-1';
    next();
  },
  requirePrivyAuth: vi.fn(),
}));
vi.mock('@clude/brain/auth/require-ownership', () => ({ requireOwnership: vi.fn(), callerOwnsWallet: vi.fn() }));
vi.mock('../../lib/pda-mint-client.js', () => ({ getPdaMintClient: vi.fn() }));

const MINTED: Record<string, unknown> = {
  id: 1,
  hash_id: 'mem-aaa',
  memory_type: 'episodic',
  content: 'hello',
  summary: 'hello',
  importance: 0.5,
  decay_factor: 1,
  source: 'chat',
  owner_wallet: 'wallet-1',
  created_at: '2026-05-13T12:00:00.000Z',
  last_accessed: '2026-05-13T12:00:00.000Z',
  tags: ['demo'],
  content_hash: 'h',
  cnft_address: 'pda-1',
  cnft_tree: 'tree-1',
  cnft_leaf_index: 7,
  cnft_tx_sig: 'tx-1',
  tokenization_status: 'minted',
};

function memoriesQuery(columns: string) {
  let seeds = false;
  const asked = columns === '*' ? Object.keys(MINTED) : columns.split(',').map((c) => c.trim());
  const chain: Record<string, unknown> = {
    eq: (_column: string, value: unknown) => {
      if (value === 'knowledge-seed') seeds = true;
      return chain;
    },
    then: (resolve: (r: unknown) => unknown) =>
      Promise.resolve({ data: seeds ? [] : [Object.fromEntries(asked.map((c) => [c, MINTED[c]]))], error: null }).then(resolve),
  };
  for (const name of ['gte', 'not', 'order', 'limit']) chain[name] = () => chain;
  return chain;
}
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => ({ from: () => ({ select: memoriesQuery }), rpc: async () => ({ data: [], error: null }) }),
}));

import { pmpRoutes } from '../pmp.routes.js';

describe('DISCOVER — GET /v1/memories, with the real recall', () => {
  it('returns the on-chain proof of a minted memory', async () => {
    const res = await request(express().use(pmpRoutes())).get('/v1/memories');
    expect(res.status).toBe(200);
    expect(res.body.memories).toHaveLength(1);
    expect(res.body.memories[0].attestation).toMatchObject({
      asset_id: 'pda-1',
      content_hash: 'h',
      tx_sig: 'tx-1',
      tree_address: 'tree-1',
      leaf_index: 7,
    });
  });
});
