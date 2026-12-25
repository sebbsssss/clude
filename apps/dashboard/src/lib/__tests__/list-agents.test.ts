import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  api.setMode('legacy');
  api.setWalletAddress(null);
  vi.unstubAllGlobals();
});

describe('listAgents', () => {
  it('answers with an empty list in cortex mode without asking the server', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ total: 3 })));
    api.setMode('cortex');

    expect(await api.listAgents()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still asks for the agents of the wallet in legacy mode', async () => {
    const agents = [{ id: 'agent-1', name: 'One' }];
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ agents })));
    api.setMode('legacy');
    api.setWalletAddress('wallet-1');

    expect(await api.listAgents()).toEqual(agents);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/dashboard/agents?wallet=wallet-1');
  });
});
