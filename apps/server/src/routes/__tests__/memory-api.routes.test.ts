import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryError } from '@clude/memory-engine';
import type { AddRequest, Memory } from '@clude/memory-engine';
import type { Caller } from '../../lib/memory-api/accounts';

const { accounts, engine, setUp } = vi.hoisted(() => ({
  accounts: { openWithKey: vi.fn(), giveBack: vi.fn(), countTokens: vi.fn(), standingOf: vi.fn() },
  engine: { add: vi.fn(), search: vi.fn(), list: vi.fn(), get: vi.fn(), history: vi.fn(), update: vi.fn(), delete: vi.fn(), deleteAll: vi.fn(), people: vi.fn() },
  setUp: { missing: [] as string[] },
}));
vi.mock('@clude/shared/core/logger', () => ({ createChildLogger: () => ({ info: vi.fn(), error: vi.fn() }) }));
vi.mock('../../lib/memory-api/accounts.js', () => accounts);
vi.mock('../../lib/memory-api/engine.js', () => ({ memoryEngine: () => engine, missingSettings: () => setUp.missing }));

import { hashKey, newKey } from '../../lib/memory-api/keys';
import { memoryApiRoutes } from '../memory-api.routes';

const { key } = newKey();
const caller: Caller = {
  accountId: 'acc', allowed: true, used: 5, limit: 100, memoriesStored: 1, maxMemories: 10, periodStart: '2026-05-01T00:00:00Z', resetsAt: '2026-06-01T00:00:00Z',
};
const memory: Memory = {
  id: '3f0c8f5e-6d2a-4b7e-9c1d-2a4b6c8d0e1f', memory: 'Likes tea', userId: 'u1', agentId: null, appId: null, runId: null, eventDate: null, metadata: {},
  createdAt: '2026-05-08T10:00:00Z', updatedAt: '2026-05-08T10:00:00Z',
};
const usage = { inputTokens: 900, outputTokens: 50 };
const api = () => express().use('/api/v1', memoryApiRoutes());
type Method = 'get' | 'post' | 'patch' | 'delete';
const send = (method: Method, path: string, body?: object, app = api()) => {
  const call = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${key}`);
  return body ? call.send(body) : call;
};

beforeEach(() => {
  vi.resetAllMocks();
  setUp.missing = [];
  accounts.openWithKey.mockResolvedValue(caller);
  accounts.giveBack.mockResolvedValue(undefined);
  accounts.countTokens.mockResolvedValue(undefined);
});

describe('who may come in', () => {
  it('asks the database only about keys that could be ours, by fingerprint', async () => {
    for (const header of ['', 'Bearer nonsense', `Basic ${key}`]) {
      const res = await request(api()).get('/api/v1/usage').set('Authorization', header);
      expect([res.status, res.body.code]).toEqual([401, 'invalid_key']);
    }
    expect(accounts.openWithKey).not.toHaveBeenCalled();
    accounts.openWithKey.mockResolvedValue(null);
    expect((await send('get', '/usage')).status).toBe(401);
    expect(accounts.openWithKey).toHaveBeenCalledWith(hashKey(key), null);
  });

  it('gives every answer an id, no caching and no access for web pages', async () => {
    const { headers } = await request(api()).get('/api/v1/usage');
    expect(headers['clude-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers['cache-control']).toContain('no-store');
    expect(headers).not.toHaveProperty('access-control-allow-origin');
  });

  it('stops a key that sends too much in a minute', async () => {
    const app = api();
    accounts.standingOf.mockResolvedValue({});
    const answers = await Promise.all(Array.from({ length: 610 }, () => send('get', '/usage', undefined, app)));
    const stopped = answers.filter((a) => a.status === 429);
    expect(stopped).toHaveLength(10);
    expect(stopped[0].body.code).toBe('too_many_requests');
    expect(Number(stopped[0].headers['retry-after'])).toBeGreaterThan(0);
  });

  it('answers 503 while a setting is missing', async () => {
    setUp.missing = ['MEMORY_API_ANTHROPIC_KEY'];
    const res = await send('get', '/usage');
    expect([res.status, JSON.stringify(res.body).includes('ANTHROPIC')]).toEqual([503, false]);
  });
});

describe('what is counted', () => {
  const add = () => send('post', '/memories', { user_id: 'u1', messages: 'I like tea' });

  it('counts an add, shows what is left and records the real cost', async () => {
    engine.add.mockImplementation(async (_account: string, { onTokens }: AddRequest) => {
      onTokens?.(usage);
      return [{ event: 'ADD', id: memory.id, memory: 'Likes tea', previousMemory: null, eventDate: null }];
    });
    const res = await add();
    expect(res.body).toEqual({ results: [{ id: memory.id, event: 'ADD', memory: 'Likes tea', previous_memory: null, event_date: null }] });
    expect(accounts.openWithKey).toHaveBeenCalledWith(hashKey(key), 'add');
    expect([res.headers['clude-monthly-limit'], res.headers['clude-monthly-remaining'], res.headers['clude-monthly-reset']]).toEqual(['100', '95', caller.resetsAt]);
    expect(accounts.countTokens).toHaveBeenCalledWith(caller, usage);
    expect(accounts.giveBack).not.toHaveBeenCalled();
  });

  it.each([
    ['the model is down', new MemoryError('unavailable', 'secret detail'), 503, 'unavailable', true],
    ['too many adds wait for this person', new MemoryError('busy', 'later'), 429, 'busy', true],
    ['something unexpected', new Error('secret detail'), 500, 'internal', true],
    ['the model has read it and declines', new MemoryError('declined', 'no'), 422, 'declined', false],
    ['the facts do not fit any more', new MemoryError('storage_full', 'full'), 402, 'storage_full', false],
  ])('when %s', async (_what, error, status, code, givenBack) => {
    engine.add.mockRejectedValue(error);
    const res = await add();
    expect([res.status, res.body.code]).toEqual([status, code]);
    expect(res.body.error).not.toContain('secret detail');
    expect(accounts.giveBack).toHaveBeenCalledTimes(givenBack ? 1 : 0);
    expect(res.headers['clude-monthly-remaining']).toBe(givenBack ? '96' : '95');
  });

  it('records the cost of an add that failed after the model had answered', async () => {
    accounts.countTokens.mockRejectedValue(new Error('down')); // which is no reason to fail either
    engine.add.mockImplementation(async (_account: string, { onTokens }: AddRequest) => {
      onTokens?.(usage);
      throw new MemoryError('too_long', 'Split it');
    });
    expect((await add()).status).toBe(422);
    expect(accounts.countTokens).toHaveBeenCalledWith(caller, usage);
  });

  it('gives back what was refused at the door, also when giving back fails', async () => {
    accounts.giveBack.mockRejectedValue(new Error('down'));
    expect((await send('post', '/memories', { messages: 'x' })).status).toBe(400);
    expect(accounts.giveBack).toHaveBeenCalledWith(caller, 'add');
  });

  it('does nothing once the month or the storage is used up', async () => {
    accounts.openWithKey.mockResolvedValue({ ...caller, allowed: false, used: 100 });
    const used = await add();
    expect([used.status, used.body.error]).toEqual([402, 'All 100 adds of this month are used. They start again on 2026-06-01, or choose a bigger plan']);
    expect(accounts.giveBack).not.toHaveBeenCalled();
    accounts.openWithKey.mockResolvedValue({ ...caller, memoriesStored: 10 });
    const full = await add();
    expect([full.status, full.body.code]).toEqual([402, 'storage_full']);
    expect(accounts.giveBack).toHaveBeenCalledTimes(1);
    expect(engine.add).not.toHaveBeenCalled();
  });

  it('counts a new text like an add, new metadata not at all', async () => {
    engine.update.mockResolvedValue(memory);
    await send('patch', `/memories/${memory.id}`, { memory: 'Likes tea a lot' });
    await send('patch', `/memories/${memory.id}`, { metadata: {} });
    expect(accounts.openWithKey.mock.calls.map(([, kind]) => kind)).toEqual(['add', null]);

    // The text is there already: found out only after its vector was made and paid for.
    engine.update.mockRejectedValue(new MemoryError('duplicate', 'There is a memory with this text'));
    expect((await send('patch', `/memories/${memory.id}`, { memory: 'x' })).status).toBe(409);
    expect(accounts.giveBack).not.toHaveBeenCalled();
    engine.update.mockResolvedValue(null);
    expect((await send('patch', `/memories/${memory.id}`, { memory: 'x' })).status).toBe(404);
    expect(accounts.giveBack).toHaveBeenCalledTimes(1);
  });
});

describe('the calls', () => {
  it('ask the engine for this account and this person only', async () => {
    const owner = { userId: 'u1', agentId: '', appId: '', runId: '' };
    engine.search.mockResolvedValue([{ ...memory, score: 0.812345 }]);
    engine.deleteAll.mockResolvedValue(3);
    const found = await send('post', '/memories/search', { user_id: 'u1', query: 'tea' });
    expect(found.body.results).toEqual([
      { id: memory.id, memory: 'Likes tea', user_id: 'u1', agent_id: null, app_id: null, run_id: null, event_date: null, metadata: {}, created_at: memory.createdAt, updated_at: memory.updatedAt, score: 0.8123 },
    ]);
    expect(engine.search).toHaveBeenCalledWith('acc', { owner, query: 'tea', metadata: undefined, limit: 10, minScore: 0 });
    expect((await send('delete', '/memories?user_id=u1')).body).toEqual({ deleted: 3 });
    expect(engine.deleteAll).toHaveBeenCalledWith('acc', owner);
  });

  it('page through lists', async () => {
    engine.list.mockResolvedValueOnce([memory]).mockResolvedValueOnce([]);
    const first = await send('get', '/memories?user_id=u1&limit=1');
    const second = await send('get', `/memories?user_id=u1&limit=1&cursor=${first.body.next_cursor}`);
    expect(engine.list.mock.calls[1][1]).toMatchObject({ limit: 1, before: { createdAt: memory.createdAt, id: memory.id } });
    expect(second.body).toEqual({ results: [], next_cursor: null });
    engine.people.mockResolvedValue([{ userId: 'u1', memories: 2, lastAddedAt: memory.createdAt }]);
    expect((await send('get', '/users')).body).toEqual({ results: [{ user_id: 'u1', memories: 2, last_added_at: memory.createdAt }], next_cursor: null });
  });

  it('answer 404 for what is not there', async () => {
    engine.get.mockResolvedValue(null);
    engine.history.mockResolvedValue(null);
    engine.update.mockResolvedValue(null);
    engine.delete.mockResolvedValue(false);
    const answers = await Promise.all([
      send('get', `/memories/${memory.id}`),
      send('get', `/memories/${memory.id}/history`),
      send('patch', `/memories/${memory.id}`, { memory: 'x' }),
      send('delete', `/memories/${memory.id}`),
      send('get', '/memories/1'),
      send('get', '/nothing'),
    ]);
    expect(answers.map((a) => [a.status, a.body.code])).toEqual(Array(6).fill([404, 'not_found']));
  });

  it('refuse a body that is no JSON or too large', async () => {
    const raw = (body: string) => request(api()).post('/api/v1/memories').set('Authorization', `Bearer ${key}`).send(body);
    expect((await raw('{oops')).body).toEqual({ error: 'The body is not valid JSON', code: 'invalid_request' });
    expect((await raw(JSON.stringify({ messages: 'x'.repeat(1_100_000) }))).status).toBe(413);
  });

  it('call it a mistake of the caller when a request cannot be read at all', async () => {
    const zipped = await request(api()).post('/api/v1/memories').set({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }).send('no gzip');
    for (const res of [zipped, await send('get', '/memories/%E0%A4%A')]) {
      expect([res.status, res.body]).toEqual([400, { error: 'The request could not be read', code: 'invalid_request' }]);
    }
  });
});
