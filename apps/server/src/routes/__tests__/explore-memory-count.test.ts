import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const recall = vi.hoisted(() => vi.fn());
const count = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
const askModel = vi.fn();

vi.mock('@clude/shared/config', () => ({ config: { openrouter: { apiKey: 'dummy' } } }));
vi.mock('@clude/brain/memory', () => ({ recallMemories: recall }));
vi.mock('@clude/brain/auth/privy-auth', () => ({
  optionalPrivyAuth: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
vi.mock('@clude/brain/auth/require-ownership', () => ({
  requireOwnership: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.verifiedWallet = 'owner-a';
    next();
  },
}));
vi.mock('@clude/shared/utils/rate-limit', () => ({ checkRateLimit: async () => true }));
vi.mock('@clude/shared/core/openrouter-client', () => ({
  generateOpenRouterResponse: async () => '{"queries":["ring"]}',
  OPENROUTER_MODELS: {},
}));
vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: mockWarn, error: vi.fn(), debug: vi.fn() }),
}));

/** Like Supabase: a query is sent when `then` is called, not when it is built. */
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => {
    const steps: unknown[][] = [];
    const query: Record<string, unknown> = {
      then: (resolve: (answer: unknown) => void, reject: (err: unknown) => void) => count(steps).then(resolve, reject),
    };
    for (const step of ['from', 'select', 'eq']) {
      query[step] = (...args: unknown[]) => {
        steps.push([step, ...args]);
        return query;
      };
    }
    return query;
  },
}));

import { exploreRoutes } from '../explore.routes.js';
import { lotrRoutes } from '../lotr.routes.js';

const app = express();
app.use(express.json());
app.use('/api/explore', exploreRoutes());
app.use('/api/lotr', lotrRoutes());

const COUNT = [
  ['from', 'memories'],
  ['select', 'id', { count: 'exact', head: true }],
];
const ROUTES: Array<[string, unknown[][]]> = [
  ['/api/explore', [...COUNT, ['eq', 'owner_wallet', 'owner-a']]],
  ['/api/lotr/explore', [...COUNT, ['eq', 'owner_wallet', expect.any(String)], ['eq', 'source', 'file-upload']]],
];
const MEMORY = {
  id: 7,
  memory_type: 'semantic',
  importance: 0.5,
  summary: 'the ring',
  source_id: 'dba659ac-d32a-41b4-af5b-dfc3674599dc-1',
};

/** `then` sends the question now; supertest is as lazy as Supabase. */
function ask(path: string): Promise<request.Response> {
  return request(app).post(path).send({ content: 'why the ring?' }).then((res) => res);
}

describe.each(ROUTES)('memory count on %s', (path, filters) => {
  beforeEach(() => {
    recall.mockReset().mockResolvedValue([MEMORY]);
    count.mockReset().mockResolvedValue({ count: 1234, error: null });
    mockWarn.mockReset();
    askModel.mockReset();
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      askModel(JSON.parse(init.body).messages[0].content);
      return new Response('data: {"choices":[{"delta":{"content":"because"}}]}\n\ndata: [DONE]\n\n');
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('is asked for while the recall is still running, once and with the same filters', async () => {
    let finishRecall = (_memories: unknown[]): void => {};
    recall.mockReturnValue(new Promise((resolve) => { finishRecall = resolve; }));

    const answer = ask(path);
    await vi.waitFor(() => expect(recall).toHaveBeenCalled());
    await vi.waitFor(() => expect(count.mock.calls).toEqual([[filters]]));
    expect(askModel).not.toHaveBeenCalled();

    finishRecall([MEMORY]);
    expect((await answer).text).toContain('"clean_content":"because"');
    expect(count).toHaveBeenCalledTimes(1);
  });

  it('still reaches the prompt when it takes longer than the recall', async () => {
    let finishCount = (_answer: unknown): void => {};
    count.mockReturnValue(new Promise((resolve) => { finishCount = resolve; }));

    const answer = ask(path);
    await vi.waitFor(() => expect(count).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(askModel).not.toHaveBeenCalled();

    finishCount({ count: 1234, error: null });
    await answer;
    expect(askModel.mock.calls).toEqual([[expect.stringContaining('1 recalled memories (out of 1234 total)')]]);
  });

  it.each([
    ['an error answer', () => Promise.resolve({ count: null, error: { message: 'timeout' } })],
    ['a rejected request', () => Promise.reject(new Error('offline'))],
  ])('does not cost the answer when it ends in %s', async (_case, failingCount) => {
    count.mockImplementation(failingCount);
    recall.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([MEMORY]), 20)));

    const res = await ask(path);

    expect(res.status).toBe(200);
    expect(res.text).toContain('"clean_content":"because"');
    expect(askModel.mock.calls).toEqual([[expect.stringContaining('1 recalled memories (out of 0 total)')]]);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });
});
