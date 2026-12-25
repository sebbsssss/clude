/**
 * Experiment 8: PostgreSQL Full-Text Search (tsvector/tsquery)
 *
 * Problem: Current keyword search uses `ilike` which:
 * - Matches substrings ("sol" matches "solution")
 * - Has no TF-IDF weighting (all keyword matches treated equally)
 * - No stemming ("token" doesn't match "tokens")
 *
 * Fix: Use PostgreSQL native full-text search with tsvector/tsquery.
 * Requires a schema migration to add ts_summary column + GIN index + search function.
 * Finds nothing while the database does not have them, and asks again after an hour.
 *
 * Expected improvement: LoCoMo +4-9pp (24.2% → 28-33%)
 * Effort: Low — schema migration + query change.
 */

import { getDb } from '@clude/shared/core/database';
import { createChildLogger } from '@clude/shared/core/logger';
import type { Memory } from '../memory';

const log = createChildLogger('exp-bm25');

/** The search function (PGRST202, 42883) or a column it reads (42703) is not in the database. */
const MISSING_SCHEMA_CODES = new Set(['PGRST202', '42883', '42703']);
/** Pause before a database without them is asked again. */
const MISSING_SCHEMA_RETRY_MS = 60 * 60 * 1000;
/** End of that pause, per database client (the SDK can set another one). */
let pausedUntil = new WeakMap<ReturnType<typeof getDb>, number>();

function isPaused(db: ReturnType<typeof getDb>): boolean {
  return Date.now() < (pausedUntil.get(db) ?? 0);
}

/**
 * Search memories using PostgreSQL full-text search (BM25-like ranking).
 *
 * Uses ts_rank() for TF-IDF-weighted ranking and tsquery for stemming.
 * Returns an empty list on any error. Only a missing function or column is remembered, for an hour.
 *
 * @param query - Natural language query
 * @param opts - Filtering options
 * @returns Memories with BM25 rank scores
 */
export async function bm25SearchMemories(
  query: string,
  opts: {
    limit?: number;
    minDecay?: number;
    filterOwner?: string | null;
    filterTypes?: string[] | null;
    filterTags?: string[] | null;
  } = {},
): Promise<Array<{ id: number; rank: number }>> {
  const limit = opts.limit ?? 20;

  try {
    const db = getDb();
    if (isPaused(db)) {
      log.debug('BM25 search not available (migration not applied)');
      return [];
    }

    const { data, error } = await db.rpc('bm25_search_memories', {
      search_query: query,
      match_count: limit,
      min_decay: opts.minDecay ?? 0.1,
      filter_owner: opts.filterOwner || null,
      filter_types: opts.filterTypes || null,
      filter_tags: opts.filterTags || null,
    });

    if (error && MISSING_SCHEMA_CODES.has(error.code)) {
      if (isPaused(db)) return []; // a search sent at the same time was told first
      pausedUntil.set(db, Date.now() + MISSING_SCHEMA_RETRY_MS);
      log.warn({ error: error.message }, 'BM25 search is missing in the database, next try in an hour');
      return [];
    }
    if (error) {
      log.warn({ error: error.message }, 'BM25 search RPC failed');
      return [];
    }

    log.debug({ results: data?.length || 0, query: query.slice(0, 40) }, 'BM25 search completed');
    return data || [];
  } catch (err) {
    log.warn({ err }, 'BM25 search failed');
    return [];
  }
}

/**
 * End the pause after a missing function or column (for testing).
 */
export function resetBm25Cache(): void {
  pausedUntil = new WeakMap();
}
