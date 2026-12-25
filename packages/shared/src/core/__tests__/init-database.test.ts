import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Memory 3.0 C0 / P0.4: the boot-blob freeze.
 *
 * Guarantees under test:
 *  - Established DB, schema intact  -> verify-only, exec_sql NEVER called.
 *  - Established DB, object missing -> DRIFT: log.error, exec_sql NEVER called.
 *  - Fresh DB (memories table absent) -> boot DDL runs once (SDK zero-config).
 *  - Probe errors (network/auth)    -> 'unknown', no mutation.
 *  - INIT_DB_MODE=replay            -> legacy unconditional replay.
 *  - INIT_DB_MODE=verify            -> never mutates, even fresh.
 */
vi.hoisted(() => {
  process.env.SITE_ONLY = 'true';
});

const logSpies = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../logger', () => ({
  createChildLogger: () => logSpies,
}));

import { initDatabase, getSchemaDriftReport } from '../database';
import type { SupabaseClient } from '@supabase/supabase-js';

type ProbeError = { message: string } | null;

// Fake Supabase client: table probes answer from `tableErrors`, RPC probes from
// `rpcErrors`, and exec_sql invocations are counted.
function fakeDb(opts: {
  tableErrors?: Record<string, ProbeError>;
  tableStatus?: Record<string, number>;
  rpcErrors?: Record<string, ProbeError>;
  onExecSql?: () => void;
  // After exec_sql runs, table/rpc errors are cleared (simulates successful bootstrap).
  bootstrapHeals?: boolean;
}) {
  const state = { execSqlCalls: 0 };
  const healed = () => opts.bootstrapHeals && state.execSqlCalls > 0;
  const db = {
    from: (table: string) => ({
      select: (_cols: string, _o?: unknown) => ({
        limit: (_n: number) =>
          Promise.resolve({
            data: null,
            error: healed() ? null : (opts.tableErrors?.[table] ?? null),
            status: opts.tableStatus?.[table] ?? 200,
          }),
      }),
    }),
    rpc: (name: string, _args: unknown) => {
      if (name === 'exec_sql') {
        state.execSqlCalls++;
        opts.onExecSql?.();
        return Promise.resolve({ data: null, error: null });
      }
      return Promise.resolve({ data: [], error: healed() ? null : (opts.rpcErrors?.[name] ?? null) });
    },
    _state: state,
  };
  return db as unknown as SupabaseClient & { _state: { execSqlCalls: number } };
}

const MISSING = (obj: string): ProbeError => ({ message: `relation "${obj}" does not exist` });

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.INIT_DB_MODE;
});

afterEach(() => {
  delete process.env.INIT_DB_MODE;
});

describe('initDatabase (boot blob frozen)', () => {
  it('verifies only on an intact established DB — exec_sql is never called', async () => {
    const db = fakeDb({});
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(0);
    expect(getSchemaDriftReport()?.status).toBe('ok');
    expect(logSpies.error).not.toHaveBeenCalled();
  });

  it('reports DRIFT and refuses to mutate when a core object is missing on an established DB', async () => {
    const db = fakeDb({ tableErrors: { memory_links: MISSING('memory_links') } });
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(0);
    const report = getSchemaDriftReport();
    expect(report?.status).toBe('drift');
    expect(report?.missingTables).toEqual(['memory_links']);
    expect(logSpies.error).toHaveBeenCalledWith(
      expect.objectContaining({ missingTables: ['memory_links'] }),
      expect.stringContaining('SCHEMA DRIFT'),
    );
  });

  it('reports DRIFT when a core RPC is missing (stale schema)', async () => {
    const db = fakeDb({ rpcErrors: { bm25_search_memories: MISSING('bm25_search_memories') } });
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(0);
    expect(getSchemaDriftReport()?.brokenRpcs).toEqual(['bm25_search_memories']);
  });

  it('reports DRIFT when the primary vector lane match_memories is missing', async () => {
    const db = fakeDb({ rpcErrors: { match_memories: MISSING('match_memories') } });
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(0);
    expect(getSchemaDriftReport()?.brokenRpcs).toEqual(['match_memories']);
  });

  it('reports DRIFT when the fragment vector lane match_memory_fragments is missing', async () => {
    const db = fakeDb({ rpcErrors: { match_memory_fragments: MISSING('match_memory_fragments') } });
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(0);
    expect(getSchemaDriftReport()?.brokenRpcs).toEqual(['match_memory_fragments']);
  });

  it('bootstraps a FRESH database (memories table absent) exactly once', async () => {
    const db = fakeDb({
      tableErrors: { memories: MISSING('memories'), memory_links: MISSING('memory_links') },
      bootstrapHeals: true,
    });
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(1);
    expect(getSchemaDriftReport()?.status).toBe('fresh-bootstrapped');
  });

  it('treats non-schema probe failures as UNKNOWN and never mutates', async () => {
    const db = fakeDb({ tableErrors: { memories: { message: 'connection refused' } } });
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(0);
    expect(getSchemaDriftReport()?.status).toBe('unknown');
  });

  it('INIT_DB_MODE=replay preserves legacy unconditional replay', async () => {
    process.env.INIT_DB_MODE = 'replay';
    const db = fakeDb({});
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(1);
    expect(getSchemaDriftReport()?.status).toBe('replayed');
  });

  it('INIT_DB_MODE=verify never mutates, even on a fresh DB', async () => {
    process.env.INIT_DB_MODE = 'verify';
    const db = fakeDb({ tableErrors: { memories: MISSING('memories') } });
    await initDatabase(db);
    expect(db._state.execSqlCalls).toBe(0);
    expect(getSchemaDriftReport()?.status).toBe('drift');
  });
});

const TABLES = [
  'memories', 'memory_fragments', 'memory_links', 'agent_keys',
  'dream_logs', 'rate_limits', 'chat_conversations', 'chat_messages',
];
const RPCS = [
  'get_linked_memories', 'bm25_search_memories', 'match_memories', 'match_memory_fragments', 'claim_memory_write_jobs',
];

// Fake client that holds every answer back until the test hands them out.
function heldDb(outcomes: Record<string, ProbeError | Error> = {}) {
  const asked: string[] = [];
  const selects: unknown[][] = [];
  const release: Array<() => void> = [];
  const answer = (name: string) => {
    asked.push(name);
    return new Promise((resolve, reject) => {
      const outcome = outcomes[name] ?? null;
      release.push(() => (outcome instanceof Error ? reject(outcome) : resolve({ data: null, error: outcome })));
    });
  };
  const db = {
    from: (table: string) => ({
      select: (...args: unknown[]) => {
        selects.push([table, ...args]);
        return { limit: () => answer(table) };
      },
    }),
    rpc: (name: string) => answer(name),
  } as unknown as SupabaseClient;
  return { db, asked, selects, release };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Runs initDatabase and answers the last probe first. */
async function initWithReversedAnswers(outcomes: Record<string, ProbeError | Error>) {
  const held = heldDb(outcomes);
  const done = initDatabase(held.db);
  await flush();
  expect(held.release).toHaveLength(TABLES.length + RPCS.length);
  for (const answer of held.release.reverse()) {
    answer();
    await flush();
  }
  await done;
}

describe('schema probes', () => {
  it('sends all probes before the first one answers', async () => {
    const { db, asked } = heldDb();
    void initDatabase(db);
    await flush();
    expect(asked).toEqual([...TABLES, ...RPCS]);
  });

  it('asks every table for a column it has, without counting its rows', async () => {
    const { db, selects } = heldDb();
    void initDatabase(db);
    await flush();
    expect(selects).toEqual(TABLES.map((t) => [t, t === 'rate_limits' ? 'key' : 'id', { head: true }]));

    // The boot DDL is the reference for the column names.
    process.env.INIT_DB_MODE = 'replay';
    let ddl = '';
    await initDatabase({
      rpc: async (_name: string, args: { query: string }) => {
        ddl = args.query;
        return { data: null, error: null };
      },
    } as unknown as SupabaseClient);
    for (const [table, column] of selects) {
      expect(ddl).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(\\s+${column} [A-Z ]+PRIMARY KEY`));
    }
  });

  it('reports missing objects in list order when the answers arrive in reverse', async () => {
    const missing = ['memory_links', 'rate_limits', 'chat_messages', 'get_linked_memories', 'match_memories', 'claim_memory_write_jobs'];
    await initWithReversedAnswers(Object.fromEntries(missing.map((name) => [name, MISSING(name)])));
    expect(getSchemaDriftReport()).toMatchObject({
      status: 'drift',
      missingTables: missing.slice(0, 3),
      brokenRpcs: missing.slice(3),
    });
  });

  it('is UNKNOWN when probes throw, and names them in list order', async () => {
    await initWithReversedAnswers({ agent_keys: new Error('socket closed'), match_memories: new Error('timed out') });
    expect(getSchemaDriftReport()).toMatchObject({ status: 'unknown', missingTables: [], brokenRpcs: [] });
    expect(logSpies.warn).toHaveBeenCalledWith(
      { probeErrors: ['agent_keys: socket closed', 'match_memories: timed out'] },
      expect.stringContaining('inconclusive'),
    );
  });

  it('is UNKNOWN, not verified, when the client passes a 404 on as status 204 without an error', async () => {
    await initDatabase(fakeDb({ tableStatus: { chat_messages: 204 } }));
    expect(getSchemaDriftReport()?.status).toBe('unknown');
    expect(logSpies.warn).toHaveBeenCalledWith(
      { probeErrors: ['chat_messages: not confirmed (404)'] },
      expect.stringContaining('inconclusive'),
    );
  });

  it('keeps the other findings when one probe throws', async () => {
    await initWithReversedAnswers({
      agent_keys: new Error('socket closed'),
      dream_logs: MISSING('dream_logs'),
      bm25_search_memories: MISSING('bm25_search_memories'),
    });
    expect(getSchemaDriftReport()).toMatchObject({
      status: 'drift',
      missingTables: ['dream_logs'],
      brokenRpcs: ['bm25_search_memories'],
    });
  });
});
