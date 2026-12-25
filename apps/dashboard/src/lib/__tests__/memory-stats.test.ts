import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';

const fetchMock = vi.fn();

const answer = (body: unknown) => new Response(JSON.stringify(body));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  api.setToken('clk_first');
  api.setMode('cortex');
});

afterEach(() => {
  api.setToken('');
  api.setMode('legacy');
  vi.unstubAllGlobals();
});

describe('getBrain', () => {
  it('asks only for the self model in cortex mode', async () => {
    const memories = [{ id: 1 }];
    fetchMock.mockImplementation(async () => answer({ memories }));

    const brain = await api.getBrain();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/cortex/self-model']);
    expect(brain.consciousness).toEqual({ selfModel: memories, recentDreams: [], stats: null });
  });

  it('still passes the stats of the legacy answer on', async () => {
    api.setMode('legacy');
    const consciousness = { selfModel: [], recentDreams: [], stats: { total: 3 } };
    fetchMock.mockImplementation(async (url: string) =>
      answer(url.startsWith('/api/brain/consciousness') ? consciousness : []));

    expect((await api.getBrain()).consciousness).toEqual(consciousness);
  });
});
