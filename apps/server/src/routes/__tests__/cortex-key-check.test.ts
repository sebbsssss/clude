// GET /api/cortex/stats?check=1 answers "does this key work?" without computing the statistics.
// Sign-in, statistics, usage counter and rate limit are the real ones; only the database is a stand-in.
import express from 'express';
import request from 'supertest';
import { createClient } from '@supabase/supabase-js';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SITE_ONLY = 'true'; // config.ts must not ask for real settings at import
});

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/database', () => ({ getDb: () => db }));

import { getMemoryStats } from '@clude/brain/memory';
import { withOwnerWallet } from '@clude/shared/core/owner-context';
import { cortexRoutes } from '../cortex.routes.js';

interface KeyRow {
  id: number;
  agent_id: string;
  api_key: string;
  is_active: boolean;
  owner_wallet: string | null;
  total_interactions: number;
}

let nextAgent = 1;
let keyRow: KeyRow;
let requests: string[] = [];
let ownerUpdateFails = false;

const MEMORY = {
  importance: 0.5, decay_factor: 1, created_at: '2026-01-01T00:00:00Z',
  related_user: null, owner_wallet: 'owner-a', tags: ['tag'], concepts: ['concept'],
};

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  const table = url.pathname.replace('/rest/v1/', '');
  requests.push(`${method} ${table}`);

  if (method === 'HEAD') return new Response(null, { headers: { 'content-range': '*/1' } });
  if (method === 'PATCH') {
    const values = JSON.parse(String(init?.body));
    if (ownerUpdateFails && 'owner_wallet' in values) return Response.json({ message: 'no' }, { status: 500 });
    Object.assign(keyRow, values);
    return new Response(null, { status: 204 });
  }
  if (table === 'agent_keys') {
    const asked = url.searchParams.get('api_key');
    const found = !asked || (asked === `eq.${keyRow.api_key}` && keyRow.is_active);
    return found
      ? Response.json(keyRow)
      : Response.json({ code: 'PGRST116', message: 'no rows' }, { status: 406 });
  }
  return Response.json(table === 'memories' ? [MEMORY] : []);
};
const db = createClient('http://db.test', 'dummy', { global: { fetch: fakeFetch } });

const app = express();
app.use('/api/cortex', cortexRoutes());

function get(path: string, key: string | null = keyRow.api_key) {
  const call = request(app).get(`/api/cortex${path}`);
  return key === null ? call : call.set('Authorization', `Bearer ${key}`);
}

describe('GET /api/cortex/stats?check=1', () => {
  beforeEach(() => {
    const n = nextAgent++; // the rate limit counts per agent, so every test gets its own
    keyRow = {
      id: n, agent_id: `agent-${n}`, api_key: `clk_${n}`, is_active: true,
      owner_wallet: 'owner-a', total_interactions: 0,
    };
    requests = [];
    ownerUpdateFails = false;
  });

  it('accepts a good key with one read of agent_keys and nothing else', async () => {
    const res = await get('/stats?check=1');
    await new Promise((resolve) => setTimeout(resolve, 20)); // the usage counter runs after the answer

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(requests).toEqual(['GET agent_keys']);
    expect(keyRow.total_interactions).toBe(0);
  });

  it('refuses a missing, an unknown and a switched-off key', async () => {
    const missing = await get('/stats?check=1', null);
    const unknown = await get('/stats?check=1', 'clk_wrong');
    keyRow.is_active = false;
    const switchedOff = await get('/stats?check=1');

    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ error: 'Missing Authorization: Bearer <api_key> header' });
    for (const res of [unknown, switchedOff]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'Invalid or inactive API key' });
    }
  });

  it('counts towards the same 120 requests a minute as every other call', async () => {
    for (let i = 0; i < 120; i++) expect((await get('/stats?check=1')).status).toBe(200);

    expect((await get('/stats?check=1')).status).toBe(429);
    expect((await get('/stats')).status).toBe(429);
  });

  it('still gives an account without an owner id one, and reports it when that fails', async () => {
    keyRow.owner_wallet = null;
    ownerUpdateFails = true;
    expect((await get('/stats?check=1')).status).toBe(500);

    ownerUpdateFails = false;
    expect((await get('/stats?check=1')).status).toBe(200);
    expect(keyRow.owner_wallet).toMatch(/^[0-9a-f]{44}$/);
  });

  it.each(['/stats', '/stats?check=0', '/stats?check=', '/stats?check=1&check=1'])(
    '%s still answers with the full statistics and counts as use',
    async (path) => {
      const res = await get(path);

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.text).toBe(JSON.stringify(await withOwnerWallet('owner-a', getMemoryStats)));
      await vi.waitFor(() => expect(keyRow.total_interactions).toBe(1));
    },
  );
});
