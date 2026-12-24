import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CludeError, MemoryClient } from '../index.js';
import type { ClientOptions } from '../index.js';

const send = vi.fn<typeof fetch>();
const client = (options: ClientOptions = {}) => new MemoryClient({ apiKey: 'clude_sk_test', fetch: send, ...options });
const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  send.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }));
const sent = (call = 0) => {
  const [url, request] = send.mock.calls[call] ?? [];
  const body = request?.body;
  return { url: String(url), method: request?.method, headers: new Headers(request?.headers), body: typeof body === 'string' ? JSON.parse(body) : undefined };
};
const raw = { id: 'm1', memory: 'Likes tea', user_id: 'mia', agent_id: null, app_id: null, run_id: null, event_date: null, metadata: { my_label: 1 }, created_at: 'a', updated_at: 'b' };
const memory = { id: 'm1', memory: 'Likes tea', userId: 'mia', agentId: null, appId: null, runId: null, eventDate: null, metadata: { my_label: 1 }, createdAt: 'a', updatedAt: 'b' };

beforeEach(() => {
  send.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('what is sent', () => {
  it('is a conversation with its options, and the key', async () => {
    answer({ results: [{ id: 'm1', event: 'UPDATE', memory: 'Lives in Lisbon', previous_memory: 'Lives in Berlin', event_date: null }] });
    const messages = [{ role: 'user', content: 'I moved to Lisbon' }];
    const { results } = await client().add(messages, { userId: 'mia', runId: 7, metadata: { my_label: 1 }, timestamp: new Date(0) });
    expect(results).toEqual([{ id: 'm1', event: 'UPDATE', memory: 'Lives in Lisbon', previousMemory: 'Lives in Berlin', eventDate: null }]);
    expect(sent()).toMatchObject({
      url: 'https://clude.io/api/v1/memories',
      method: 'POST',
      body: { messages, user_id: 'mia', run_id: 7, metadata: { my_label: 1 }, timestamp: '1970-01-01T00:00:00.000Z' },
    });
    expect(sent().headers.get('authorization')).toBe('Bearer clude_sk_test');
  });

  it('is a question, a list, a change or a delete', async () => {
    const memories = client({ baseUrl: 'http://localhost:3000/api/v1/' });
    answer({ results: [{ ...raw, score: 0.9 }] });
    expect(await memories.search('drinks?', { userId: 'mia', minScore: 0.5 })).toEqual({ results: [{ ...memory, score: 0.9 }] });
    answer({ results: [raw], next_cursor: 'c' });
    expect(await memories.list({ userId: 'mia', metadata: { topic: 'tea & jam' }, limit: 1 })).toEqual({ results: [memory], nextCursor: 'c' });
    answer(raw);
    expect(await memories.update('m1', { memory: 'Likes tea' })).toEqual(memory);
    answer({ deleted: 3 });
    expect(await memories.deleteAll({ userId: 'mia' })).toEqual({ deleted: 3 });
    answer({ results: [{ event: 'ADD', memory: 'x', previous_memory: null, at: 'a' }] });
    expect((await memories.history('a/b')).results[0]?.previousMemory).toBeNull();
    expect(send.mock.calls.map((_, i) => `${sent(i).method} ${sent(i).url.replace('http://localhost:3000/api/v1', '')}`)).toEqual([
      'POST /memories/search',
      'GET /memories?user_id=mia&metadata=%7B%22topic%22%3A%22tea+%26+jam%22%7D&limit=1',
      'PATCH /memories/m1',
      'DELETE /memories?user_id=mia',
      'GET /memories/a%2Fb/history',
    ]);
    expect(sent(0).body).toEqual({ query: 'drinks?', user_id: 'mia', min_score: 0.5 });
    expect(sent(3).body).toBeUndefined();
  });

  it('never leaves out an id that is there but empty: that would be somebody else', async () => {
    const user: { id?: string } = {};
    await expect(client().deleteAll({ agentId: 'bot', userId: user.id })).rejects.toThrow('userId is undefined');
    await expect(client().search('x', JSON.parse('{"userId":null,"agentId":"bot"}'))).rejects.toThrow('userId is null');
    await expect(client().add('x', JSON.parse('{"user_id":null,"agent_id":"bot"}'))).rejects.toThrow('user_id is null');
    await expect(client().delete('')).rejects.toThrow('The id of the memory is missing');
    expect(send).not.toHaveBeenCalled();
  });

  it('includes options it does not know, so that Clude can refuse them', async () => {
    answer({ deleted: 0 });
    await client().deleteAll(JSON.parse('{"agentId":"bot","user":"mia"}'));
    expect(sent().url).toContain('agent_id=bot&user=mia');
  });

  it('collects all pages', async () => {
    answer({ results: [raw], next_cursor: 'c1' });
    answer({ results: [raw], next_cursor: 'c2' });
    answer({ results: [], next_cursor: null });
    expect(await client().getAll({ userId: 'mia' })).toHaveLength(2);
    expect(send.mock.calls.map((_, i) => new URL(sent(i).url).searchParams.get('cursor'))).toEqual([null, 'c1', 'c2']);
  });
});

describe('the key', () => {
  it('comes from the environment and is needed', async () => {
    vi.stubEnv('CLUDE_API_KEY', 'clude_sk_env');
    answer({ deleted: 1 });
    await new MemoryClient({ fetch: send }).delete('m1');
    expect(sent().headers.get('authorization')).toBe('Bearer clude_sk_env');
    vi.stubEnv('CLUDE_API_KEY', '');
    expect(() => new MemoryClient()).toThrow('No API key');
  });

  it('does not show when the client is printed', () => {
    expect(JSON.stringify(client()) + String(client())).not.toContain('clude_sk');
    expect(Object.keys(client())).toEqual([]);
  });
});

describe('when it does not work', () => {
  const fails = async (call: Promise<unknown>): Promise<CludeError> => {
    const caught = call.then(() => null, (err: unknown) => err);
    await vi.runAllTimersAsync();
    const err = await caught;
    if (!(err instanceof CludeError)) throw new Error(`expected a CludeError, got ${String(err)}`);
    return err;
  };

  it('says why, once, if trying again would not help', async () => {
    answer({ error: 'All 2,000 adds of this month are used', code: 'monthly_limit_reached' }, 402, { 'clude-request-id': 'r1' });
    const err = await fails(client().add('x', { userId: 'mia' }));
    expect(err).toMatchObject({ message: 'All 2,000 adds of this month are used', code: 'monthly_limit_reached', status: 402, requestId: 'r1' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('tries again when Clude is busy, as long as Clude asks for', async () => {
    const wait = vi.spyOn(globalThis, 'setTimeout');
    answer({ error: 'busy', code: 'busy' }, 429, { 'retry-after': '5' });
    answer({ error: 'down', code: 'unavailable' }, 503);
    answer({ results: [] });
    const call = client().add('x', { userId: 'mia' });
    await vi.runAllTimersAsync();
    expect(await call).toEqual({ results: [] });
    expect(wait.mock.calls[0]?.[1]).toBe(5000);
    expect(wait.mock.calls[1]?.[1]).toBeGreaterThanOrEqual(1000);
  });

  it('gives up after a while, and at once when it would take too long', async () => {
    send.mockImplementation(async () => new Response('<h1>Bad gateway</h1>', { status: 502 }));
    expect(await fails(client().usage())).toMatchObject({ status: 502, code: 'unavailable', message: 'Clude answered with status 502' });
    expect(send).toHaveBeenCalledTimes(3);
    send.mockReset();
    answer({ error: 'slow down', code: 'too_many_requests' }, 429, { 'retry-after': '3600' });
    expect((await fails(client().usage())).code).toBe('too_many_requests');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('tells a lost connection from a slow answer', async () => {
    send.mockRejectedValue(new TypeError('fetch failed'));
    expect(await fails(client({ maxRetries: 0 }).usage())).toMatchObject({ code: 'connection', status: undefined, message: 'Clude cannot be reached' });
    send.mockRejectedValue(new DOMException('late', 'TimeoutError'));
    expect(await fails(client({ maxRetries: 0, timeout: 1500 }).usage())).toMatchObject({ code: 'timeout', message: 'No answer from Clude within 1.5 seconds' });
  });
});

it('says its real version', () => {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  expect(readFileSync(new URL('../client.ts', import.meta.url), 'utf8')).toContain(`clude-memory-js/${version}`);
});
