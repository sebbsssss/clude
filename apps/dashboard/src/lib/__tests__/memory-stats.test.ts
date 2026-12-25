import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';

const fetchMock = vi.fn();

const answer = (body: unknown) => new Response(JSON.stringify(body));

/** Every request waits until the test answers it. */
function holdRequests() {
  const held: Array<{ key: string; reply: (res: Response) => void }> = [];
  fetchMock.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
    new Promise<Response>((reply) => held.push({ key: init.headers.Authorization!, reply })));
  return held;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  api.setToken('clk_first');
  api.setMode('cortex');
});

afterEach(() => {
  api.setToken('');
  api.setAgentEndpoint('');
  api.setMode('legacy');
  vi.useRealTimers();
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

describe('getStats in cortex mode', () => {
  it('makes one request for two calls at the same moment', async () => {
    const held = holdRequests();
    const both = Promise.all([api.getStats(), api.getStats()]);
    expect(held).toHaveLength(1);
    held[0]!.reply(answer({ total: 1 }));

    expect(await both).toEqual([{ total: 1 }, { total: 1 }]);
  });

  it('shares an answer for less than 30 seconds, then asks again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let total = 0;
    fetchMock.mockImplementation(async () => answer({ total: ++total }));

    expect(await api.getStats()).toEqual({ total: 1 });
    vi.setSystemTime(Date.now() + 29_999);
    expect(await api.getStats()).toEqual({ total: 1 });
    vi.setSystemTime(Date.now() + 1);
    expect(await api.getStats()).toEqual({ total: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed answer', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('', { status: 500 }));
    fetchMock.mockImplementationOnce(async () => answer({ total: 1 }));

    await expect(api.getStats()).rejects.toThrow('API error: 500');
    expect(await api.getStats()).toEqual({ total: 1 });
  });

  it('never answers a new key with the numbers of the key before', async () => {
    fetchMock.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) =>
      answer({ total: init.headers.Authorization === 'Bearer clk_first' ? 1 : 2 }));

    expect(await api.getStats()).toEqual({ total: 1 });
    api.setToken('clk_second');
    expect(await api.getStats()).toEqual({ total: 2 });
    expect(await api.getStats()).toEqual({ total: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the keys apart when the request of the key before ends last', async () => {
    const held = holdRequests();
    const first = api.getStats();
    api.setToken('clk_second');
    const second = api.getStats();
    expect(held.map(({ key }) => key)).toEqual(['Bearer clk_first', 'Bearer clk_second']);

    held[1]!.reply(answer({ total: 2 }));
    expect(await second).toEqual({ total: 2 });
    held[0]!.reply(answer({ total: 1 }));
    expect(await first).toEqual({ total: 1 });

    const again = api.getStats();
    expect(held).toHaveLength(2);
    expect(await again).toEqual({ total: 2 });
  });

  it('keeps the answer of the new key when the request of the key before fails late', async () => {
    const held = holdRequests();
    const first = api.getStats();
    api.setToken('clk_second');
    const second = api.getStats();
    held[0]!.reply(new Response('', { status: 500 }));
    await expect(first).rejects.toThrow('API error: 500');
    held[1]!.reply(answer({ total: 2 }));
    expect(await second).toEqual({ total: 2 });

    const again = api.getStats();
    expect(held).toHaveLength(2);
    expect(await again).toEqual({ total: 2 });
  });

  it.each<[string, () => unknown]>([
    ['signing in again', () => api.setToken('clk_first')],
    ['another endpoint and back', () => { api.setAgentEndpoint('https://other.example'); api.setAgentEndpoint(''); }],
    ['another mode and back', () => { api.setMode('legacy'); api.setMode('cortex'); }],
    ['a refresh', () => api.emitRefresh()],
    ['an upload', () => api.uploadFile(new File(['text'], 'notes.txt'), 'notes')],
  ])('asks again after %s', async (_what, act) => {
    const statsCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/cortex/stats').length;
    fetchMock.mockImplementation(async () => answer({ total: 1 }));

    await api.getStats();
    await act();
    await api.getStats();

    expect(statsCalls()).toBe(2);
  });

  it('checks a key with a request of its own', async () => {
    fetchMock.mockImplementationOnce(async () => answer({ total: 1 }));
    fetchMock.mockImplementationOnce(async () => new Response('', { status: 401 }));

    await api.getStats();

    expect(await api.validateApiKey()).toBe(false);
  });
});

describe('getStats in legacy mode', () => {
  it('asks every time', async () => {
    api.setMode('legacy');
    fetchMock.mockImplementation(async () => answer({ total: 1 }));

    await api.getStats();
    await api.getStats();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/memory-stats', '/api/memory-stats']);
  });
});
