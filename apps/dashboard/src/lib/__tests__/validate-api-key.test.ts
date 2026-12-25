import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  api.setToken('clk_test');
});

afterEach(() => {
  api.setToken('');
  api.setAgentEndpoint('');
  api.onAuthExpired(null);
  vi.unstubAllGlobals();
});

describe('validateApiKey', () => {
  it('only asks whether the key is good, not for the statistics', async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));

    expect(await api.validateApiKey()).toBe(true);
    expect(fetchMock.mock.calls).toEqual([[
      '/api/cortex/stats?check=1',
      { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer clk_test' } },
    ]]);
  });

  it('accepts a good key on a custom endpoint whose older server still sends the statistics', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url).pathname === '/api/cortex/stats' ? Response.json({ total: 3 }) : new Response(null, { status: 404 }));
    api.setAgentEndpoint('https://memory.example.com');

    expect(await api.validateApiKey()).toBe(true);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://memory.example.com/api/cortex/stats?check=1');
  });

  it.each([401, 429, 500])('refuses the key on %i without reporting an expired session', async (status) => {
    const expired = vi.fn();
    api.onAuthExpired(expired);
    fetchMock.mockImplementation(async () => Response.json({ error: 'no' }, { status }));

    expect(await api.validateApiKey()).toBe(false);
    expect(expired).not.toHaveBeenCalled();
  });

  it('refuses the key when the server cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    expect(await api.validateApiKey()).toBe(false);
  });
});
