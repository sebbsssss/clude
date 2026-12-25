import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cortex } from '../cortex';

const BASE_URL = 'http://clude.test';
const STATS = { total: 3, byType: { episodic: 3 }, embeddedCount: 3 };

const fetchMock = vi.fn<typeof fetch>();
const newCortex = () => new Cortex({ hosted: { apiKey: 'clk_test', baseUrl: BASE_URL } });

/** A server that knows ?check=1 answers it briefly; one from before it always sends the statistics. */
const newServer = async (input: string | URL | Request) =>
  Response.json(new URL(String(input)).searchParams.get('check') === '1' ? { ok: true } : STATS);
const oldServer = async () => Response.json(STATS);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Cortex.init() in hosted mode', () => {
  it('only asks whether the key is good, not for the statistics', async () => {
    fetchMock.mockImplementation(newServer);

    await newCortex().init();

    expect(fetchMock.mock.calls).toEqual([
      [`${BASE_URL}/api/cortex/stats?check=1`, { headers: { Authorization: 'Bearer clk_test' } }],
    ]);
  });

  it.each([['a new', newServer], ['an older', oldServer]])(
    'works with %s server, and stats() still brings the numbers',
    async (_age, server) => {
      fetchMock.mockImplementation(server);
      const cortex = newCortex();

      await cortex.init();

      expect(await cortex.stats()).toEqual(STATS);
      expect(fetchMock.mock.calls[1]![0]).toBe(`${BASE_URL}/api/cortex/stats`);
    },
  );

  it('fails with the same message for a bad key and stays unusable', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ error: 'Invalid or inactive API key' }, { status: 401 }));
    const cortex = newCortex();

    await expect(cortex.init()).rejects.toThrow(
      'Cortex hosted init failed — check your API key. Cortex API error (401): Invalid or inactive API key',
    );
    await expect(cortex.stats()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
