import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

/**
 * Client-wallet-trust regression for /api/memory-packs.
 *
 * These routes read and write one account: `req.verifiedWallet`, which
 * `requireOwnership` proves or ends the request. A ?wallet= or body.wallet is
 * only a claim.
 *
 * The mocks below faithfully simulate that contract (a claimed wallet the
 * caller does NOT own is rejected). The DB mock records which owner_wallet the
 * export/smart-export queries scope to, so a forged victim wallet leaking into
 * the query is observable as a test failure — not just an HTTP status.
 */

const H = vi.hoisted(() => {
  return {
    // Mutable auth state the mocks read; reset in beforeEach.
    state: { loggedIn: true, callerOwnedWallet: 'OWNER1111111111111111111111111111111111111' as string | null },
    // Records every owner_wallet value the memories table was scoped by.
    scopedOwners: [] as unknown[],
    storeMemory: vi.fn(async () => { H.importedInto.push(getContextOwnerWallet()); return 'mem-id'; }),
    // Records the account each imported memory was written to.
    importedInto: [] as unknown[],
  };
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// requirePrivyAuth: 401 if no session, else attach a privyUser (NO wallet).
vi.mock('@clude/brain/auth/privy-auth', () => ({
  requirePrivyAuth: (req: Request, res: Response, next: NextFunction) => {
    if (!H.state.loggedIn) { res.status(401).json({ error: 'auth required' }); return; }
    (req as Request & { privyUser?: unknown }).privyUser = { userId: 'did:test', appId: 'test-app' };
    next();
  },
  optionalPrivyAuth: (req: Request, _res: Response, next: NextFunction) => {
    if (H.state.loggedIn) {
      (req as Request & { privyUser?: unknown }).privyUser = { userId: 'did:test', appId: 'test-app' };
    }
    next();
  },
}));

// requireOwnership: FAITHFUL to the real contract.
//  - extractClaimedWallet reads ?wallet= first, then body.wallet.
//  - no claimed wallet → the caller's own account.
//  - claimed wallet the caller doesn't own → 403; owns → set.
vi.mock('@clude/brain/auth/require-ownership', () => {
  const extractClaimed = (req: Request): string | undefined =>
    (req.query.wallet as string | undefined) ||
    (req.body && typeof req.body.wallet === 'string' ? req.body.wallet : undefined);

  const requireOwnership = (req: Request, res: Response, next: NextFunction) => {
    const claimed = extractClaimed(req);
    if (!H.state.callerOwnedWallet) { res.status(401).json({ error: 'auth required' }); return; }
    if (!claimed) {
      // DID / clk_ resolution path — resolve verifiedWallet from the caller.
      (req as Request & { verifiedWallet?: string }).verifiedWallet = H.state.callerOwnedWallet;
      next();
      return;
    }
    if (claimed !== H.state.callerOwnedWallet) {
      res.status(403).json({ error: 'Wallet not linked to your account' });
      return;
    }
    (req as Request & { verifiedWallet?: string }).verifiedWallet = H.state.callerOwnedWallet;
    next();
  };

  return { requireOwnership };
});

vi.mock('@clude/brain/memory', () => ({
  storeMemory: H.storeMemory,
  getMemoryStats: vi.fn(async () => ({})),
  getRecentMemories: vi.fn(async () => []),
}));

// Supabase mock: records the owner_wallet each memories query is scoped by,
// and returns one row so the export "happy path" produces a non-empty pack.
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => {
    const filters: Record<string, unknown> = {};
    let table = '';
    let rangeStart = 0;
    const chain: Record<string, unknown> = {
      from(t: string) { table = t; return chain; },
      select() { return chain; },
      eq(c: string, v: unknown) {
        filters[c] = v;
        if (table === 'memories' && c === 'owner_wallet') H.scopedOwners.push(v);
        return chain;
      },
      in() { return chain; },
      or() { return chain; },
      order() { return chain; },
      range(start: number) { rangeStart = start; return chain; },
      then(resolve: (r: { data: unknown; error: null }) => void) {
        if (table === 'memories') {
          // First page returns one row; subsequent pages empty (ends loop).
          if (rangeStart === 0) {
            resolve({ data: [{ id: 1, memory_type: 'episodic', content: 'c', summary: 's', tags: ['t'], concepts: [], importance: 0.5, decay_factor: 1, emotional_valence: 0, access_count: 0, source: 'x', source_id: null, created_at: '2026-01-01T00:00:00Z', last_accessed: null, solana_signature: null, evidence_ids: [] }], error: null });
          } else {
            resolve({ data: [], error: null });
          }
        } else {
          resolve({ data: [], error: null });
        }
      },
    };
    return chain;
  },
}));

// eslint-disable-next-line import/first
import { getContextOwnerWallet } from '@clude/shared/core/owner-context';
// eslint-disable-next-line import/first
import { memoryPacksRoutes } from '../memory-packs.routes.js';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/memory-packs', memoryPacksRoutes());
  return a;
}

const OWNER = 'OWNER1111111111111111111111111111111111111';
const VICTIM = 'VICTIM999999999999999999999999999999999999';

beforeEach(() => {
  H.state.loggedIn = true;
  H.state.callerOwnedWallet = OWNER;
  H.scopedOwners.length = 0;
  H.importedInto.length = 0;
  H.storeMemory.mockClear();
});

describe('memory-packs — client-wallet-trust regression', () => {
  // ── /export ─────────────────────────────────────────────────────────
  it('CRITICAL: /export cannot exfiltrate a victim tenant via ?wallet=<victim>', async () => {
    H.state.callerOwnedWallet = 'ATTACKER000'; // logged in, owns a different wallet
    const res = await request(app())
      .post(`/api/memory-packs/export?wallet=${VICTIM}`)
      .send({ name: 'pack' });
    expect(res.status).toBe(403);
    // The query must NEVER have been scoped to the victim.
    expect(H.scopedOwners).not.toContain(VICTIM);
  });

  it('CRITICAL: /export cannot exfiltrate a victim via body.wallet=<victim>', async () => {
    H.state.callerOwnedWallet = 'ATTACKER000';
    const res = await request(app())
      .post('/api/memory-packs/export')
      .send({ name: 'pack', wallet: VICTIM });
    expect(res.status).toBe(403);
    expect(H.scopedOwners).not.toContain(VICTIM);
  });

  it('/export scopes ONLY to the caller’s verified wallet (proven owner path)', async () => {
    H.state.callerOwnedWallet = OWNER;
    const res = await request(app())
      .post(`/api/memory-packs/export?wallet=${OWNER}`)
      .send({ name: 'pack' });
    expect(res.status).toBe(200);
    expect(res.body.memory_count).toBe(1);
    // Every scope used was the owner — no other tenant touched.
    expect(H.scopedOwners.length).toBeGreaterThan(0);
    expect([...new Set(H.scopedOwners)]).toEqual([OWNER]);
  });

  it('/export with NO wallet exports the caller\'s own account', async () => {
    const res = await request(app())
      .post('/api/memory-packs/export')
      .send({ name: 'pack' });
    expect(res.status).toBe(200);
    expect(res.body.memory_count).toBe(1);
    expect([...new Set(H.scopedOwners)]).toEqual([OWNER]);
  });

  it('/export without an account is 401 and never scopes a query', async () => {
    H.state.callerOwnedWallet = null;
    const res = await request(app())
      .post('/api/memory-packs/export')
      .send({ name: 'pack' });
    expect(res.status).toBe(401);
    expect(H.scopedOwners).toHaveLength(0);
  });

  // ── /smart-export ───────────────────────────────────────────────────
  it('CRITICAL: /smart-export cannot target a victim via ?wallet=<victim>', async () => {
    H.state.callerOwnedWallet = 'ATTACKER000';
    const res = await request(app())
      .post(`/api/memory-packs/smart-export?wallet=${VICTIM}`)
      .send({ name: 'brief' });
    expect(res.status).toBe(403);
    expect(H.scopedOwners).not.toContain(VICTIM);
  });

  it('/smart-export without an account is 401 and never scopes a query', async () => {
    H.state.callerOwnedWallet = null;
    const res = await request(app())
      .post('/api/memory-packs/smart-export')
      .send({ name: 'brief' });
    expect(res.status).toBe(401);
    expect(H.scopedOwners).toHaveLength(0);
  });

  // ── /import ─────────────────────────────────────────────────────────
  it('CRITICAL: /import rejects a forged body.wallet before any write', async () => {
    H.state.callerOwnedWallet = 'ATTACKER000';
    const res = await request(app())
      .post('/api/memory-packs/import')
      .send({ name: 'p', wallet: VICTIM, memories: [{ content: 'x' }] });
    expect(res.status).toBe(403);
    expect(H.storeMemory).not.toHaveBeenCalled();
  });

  it('/import writes into the caller\'s own account', async () => {
    const res = await request(app())
      .post('/api/memory-packs/import')
      .send({ name: 'p', memories: [{ content: 'x' }, { content: 'y' }] });
    expect(res.status).toBe(200);
    expect(H.importedInto).toEqual([OWNER, OWNER]);
  });

  it('unauthenticated requests are rejected (401)', async () => {
    H.state.loggedIn = false;
    const res = await request(app()).post('/api/memory-packs/export').send({ name: 'p' });
    expect(res.status).toBe(401);
  });
});
