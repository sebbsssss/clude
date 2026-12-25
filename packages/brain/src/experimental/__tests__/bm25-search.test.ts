import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getDb } from '@clude/shared/core/database';
import { bm25SearchMemories, resetBm25Cache } from '../bm25-search';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('@clude/shared/core/database', () => ({ getDb: vi.fn() }));

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
  }),
}));

const ROWS = [
  { id: 1, rank: 0.85 },
  { id: 2, rank: 0.72 },
];
const found = { data: ROWS, error: null };
const failed = (error: { code?: string; message: string }) => ({ data: null, error });

/** A database of its own, whose answers are set through the returned mock. */
function useDb() {
  const rpc = vi.fn().mockResolvedValue(found);
  vi.mocked(getDb).mockReturnValue({ rpc } as unknown as ReturnType<typeof getDb>);
  return rpc;
}

describe('bm25-search', () => {
  let rpc: ReturnType<typeof useDb>;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetBm25Cache();
    warn.mockClear();
    rpc = useDb();
  });

  describe('bm25SearchMemories', () => {
    it('sends the first search at once, with the filters of the caller and no search before it', async () => {
      const result = await bm25SearchMemories('query', {
        limit: 5,
        minDecay: 0.2,
        filterOwner: 'wallet123',
        filterTypes: ['episodic'],
        filterTags: ['test'],
      });

      expect(result).toEqual(ROWS);
      expect(rpc.mock.calls).toEqual([['bm25_search_memories', {
        search_query: 'query',
        match_count: 5,
        min_decay: 0.2,
        filter_owner: 'wallet123',
        filter_types: ['episodic'],
        filter_tags: ['test'],
      }]]);
    });

    it('sends one request per search and never leaves out the owner', async () => {
      await bm25SearchMemories('query1', { filterOwner: 'wallet123' });
      await bm25SearchMemories('query2', { filterOwner: 'wallet456' });

      expect(rpc.mock.calls.map(([, args]) => args.filter_owner)).toEqual(['wallet123', 'wallet456']);
    });

    it.each([
      { code: '57014', message: 'canceling statement due to statement timeout' },
      { code: 'PGRST002', message: 'Could not query the database for the schema cache. Retrying.' },
      { code: '', message: 'TypeError: fetch failed' },
      { message: 'upstream request timeout' },
    ])('finds nothing on a passing error and searches again next time: $message', async (error) => {
      rpc.mockResolvedValueOnce(failed(error));

      expect(await bm25SearchMemories('query')).toEqual([]);
      expect(await bm25SearchMemories('query')).toEqual(ROWS);
      expect(rpc).toHaveBeenCalledTimes(2);
    });

    it('finds nothing on an exception and searches again next time', async () => {
      rpc.mockRejectedValueOnce(new Error('connection lost'));

      expect(await bm25SearchMemories('query')).toEqual([]);
      expect(await bm25SearchMemories('query')).toEqual(ROWS);
      expect(rpc).toHaveBeenCalledTimes(2);
    });

    it('finds nothing when there is no database client', async () => {
      vi.mocked(getDb).mockImplementationOnce(() => { throw new Error('SUPABASE_URL is not set'); });

      expect(await bm25SearchMemories('query')).toEqual([]);
      expect(await bm25SearchMemories('query')).toEqual(ROWS);
    });
  });

  describe('when the database lacks the function or a column', () => {
    const MISSING = { code: 'PGRST202', message: 'Could not find the function public.bm25_search_memories in the schema cache' };
    const MINUTE = 60 * 1000;

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      MISSING,
      { code: '42883', message: 'function bm25_search_memories does not exist' },
      { code: '42703', message: 'column m.ts_summary does not exist' },
    ])('asks and warns once, then asks again after an hour: $message', async (error) => {
      rpc.mockResolvedValueOnce(failed(error));

      expect(await bm25SearchMemories('query')).toEqual([]);
      vi.advanceTimersByTime(59 * MINUTE);
      expect(await bm25SearchMemories('query')).toEqual([]);
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(MINUTE);
      expect(await bm25SearchMemories('query')).toEqual(ROWS);
      expect(await bm25SearchMemories('query')).toEqual(ROWS);
      expect(rpc).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('also pauses when it goes missing after a good search', async () => {
      await bm25SearchMemories('query');
      rpc.mockResolvedValue(failed(MISSING));
      await bm25SearchMemories('query');
      await bm25SearchMemories('query');

      expect(rpc).toHaveBeenCalledTimes(2);
    });

    it('warns once for two searches sent at the same time', async () => {
      rpc.mockResolvedValue(failed(MISSING));
      await Promise.all([bm25SearchMemories('query1'), bm25SearchMemories('query2')]);

      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('does not pause another database in the same process', async () => {
      rpc.mockResolvedValue(failed(MISSING));
      await bm25SearchMemories('query');
      useDb();

      expect(await bm25SearchMemories('query')).toEqual(ROWS);
    });

    it('asks again at once after resetBm25Cache', async () => {
      rpc.mockResolvedValueOnce(failed(MISSING));
      await bm25SearchMemories('query');
      resetBm25Cache();

      expect(await bm25SearchMemories('query')).toEqual(ROWS);
    });
  });
});
