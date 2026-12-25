/**
 * When a visitor leaves, the model must stop writing. When a visitor stays, nothing may be cut off.
 * Visitor, server and model talk over real connections, because the difference is in which one closes.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

const recall = vi.hoisted(() => vi.fn());
const count = vi.hoisted(() => vi.fn());
const mockInfo = vi.hoisted(() => vi.fn());
const mockError = vi.hoisted(() => vi.fn());

vi.mock('@clude/shared/config', () => ({ config: { openrouter: { apiKey: 'dummy' }, privy: {}, features: {} } }));
vi.mock('@clude/brain/memory', () => ({ recallMemories: recall, storeMemory: vi.fn() }));
vi.mock('@clude/brain/features/agent-tier', () => ({}));
vi.mock('@clude/brain/auth/account-owner', () => ({}));
vi.mock('@clude/brain/auth/privy-wallet-resolver', () => ({}));
vi.mock('@clude/brain/experimental/temporal-bonds', () => ({}));
vi.mock('@clude/brain/auth/privy-auth', () => {
  const pass = (_req: express.Request, _res: express.Response, next: express.NextFunction): void => next();
  return { optionalPrivyAuth: pass, requirePrivyAuth: pass };
});
vi.mock('@clude/brain/auth/require-ownership', () => ({
  requireOwnership: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.verifiedWallet = 'owner-a';
    setTimeout(next, 5); // the real one asks the database
  },
}));
vi.mock('@clude/shared/core/guardrails', () => ({ checkInputContent: () => ({ allowed: true }) }));
vi.mock('@clude/shared/core/embeddings', () => ({}));
vi.mock('@clude/shared/utils/rate-limit', () => ({ checkRateLimit: async () => true, getRateLimitCount: () => 1 }));
vi.mock('@clude/shared/core/openrouter-client', () => ({
  generateOpenRouterResponse: async () => '{"queries":["ring"]}',
  OPENROUTER_MODELS: { 'llama-70b': 'a', 'kimi-thinking': 'b', 'venice-medium': 'c' },
}));
vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: mockInfo, warn: vi.fn(), error: mockError, debug: vi.fn() }),
}));
vi.mock('@clude/shared/core/database', () => ({
  getDb: () => {
    const query: Record<string, unknown> = {
      then: (resolve: (answer: unknown) => void, reject: (err: unknown) => void) => count().then(resolve, reject),
    };
    for (const step of ['from', 'select', 'eq']) query[step] = () => query;
    return query;
  },
}));

import { chatRoutes } from '../chat.routes.js';
import { exploreRoutes } from '../explore.routes.js';
import { lotrRoutes } from '../lotr.routes.js';

const MEMORY = { id: 7, memory_type: 'semantic', importance: 0.5, summary: 'ring', source_id: 'dba659ac-d32a-41b4-af5b-dfc3674599dc-1' };
const piece = (content: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What the model does with a question; each test sets it. */
let model: (answer: http.ServerResponse) => void = () => {};
/** One entry per question the model received. */
let asked: Array<{ open: boolean }> = [];
/** The server's side of the visitor's connection. */
let answer: express.Response;

const modelServer = http.createServer((req, res) => {
  const question = { open: true };
  asked.push(question);
  res.on('close', () => { question.open = false; });
  req.resume().on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    model(res);
  });
});

const app = express();
app.use(express.json());
app.use((_req, res, next) => { answer = res; next(); });
app.use('/api/explore', exploreRoutes());
app.use('/api/lotr', lotrRoutes());
app.use('/api/chat', chatRoutes());
const server = http.createServer(app);

const portOf = (s: http.Server): number => (s.address() as AddressInfo).port;
const realFetch = globalThis.fetch;

/** Sends a question over its own connection. */
function visit(path: string): { visitor: http.ClientRequest; response: Promise<http.IncomingMessage> } {
  const visitor = http.request({
    port: portOf(server), path, method: 'POST', agent: false, headers: { 'Content-Type': 'application/json' },
  });
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    visitor.on('response', resolve);
    visitor.on('error', reject);
  });
  response.catch(() => {}); // leaving early ends in an error on the visitor's side
  visitor.end(JSON.stringify({ content: 'why the ring?' }));
  return { visitor, response };
}

async function readAll(response: http.IncomingMessage): Promise<string> {
  let text = '';
  for await (const part of response.setEncoding('utf8')) text += part;
  return text;
}

beforeAll(async () => {
  for (const s of [modelServer, server]) await new Promise<void>((resolve) => { s.listen(0, '127.0.0.1', resolve); });
});

afterAll(() => {
  for (const s of [modelServer, server]) { s.close(); s.closeAllConnections(); }
});

beforeEach(() => {
  asked = [];
  mockInfo.mockReset();
  mockError.mockReset();
  recall.mockReset().mockResolvedValue([MEMORY]);
  count.mockReset().mockResolvedValue({ count: 1, error: null });
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => realFetch(`http://127.0.0.1:${portOf(modelServer)}`, init));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  modelServer.closeAllConnections();
  await pause(20); // whatever still ran ends here and not in the next test
});

describe.each(['/api/explore', '/api/lotr/explore', '/api/chat/guest'])('%s', (path) => {
  it('stops the model when the visitor leaves in the middle of the answer', async () => {
    model = (res) => {
      const writing = setInterval(() => res.write(piece('word ')), 5);
      res.on('close', () => clearInterval(writing));
    };
    const { visitor, response } = visit(path);
    const res = await response;
    await vi.waitFor(() => expect(String(res.read())).toContain('word'));
    expect(asked.some((question) => question.open)).toBe(true);

    res.on('error', () => {});
    visitor.destroy();

    await vi.waitFor(() => expect(asked.every((question) => !question.open)).toBe(true));
    expect(mockError).not.toHaveBeenCalled();
    // One line per question the model received. It never got to say how many tokens it used.
    const lines = mockInfo.mock.calls.filter(([, message]) => message === 'Model call').map(([fields]) => fields);
    expect(lines).toHaveLength(asked.length);
    for (const line of lines) expect(line).toEqual({ fn: expect.any(String), model: expect.any(String), stopped: true, ms: expect.any(Number) });
  });

  it('delivers everything to a visitor on a slow line, long after the server is done writing', async () => {
    const pieces = Array.from({ length: 80 }, (_, i) => `<${i}>${'x'.repeat(100_000)}`);
    model = (res) => res.end(`${pieces.map(piece).join('')}data: [DONE]\n\n`);

    const res = await visit(path).response;
    await vi.waitFor(() => expect(answer.writableEnded).toBe(true), 10_000);
    await pause(50);
    expect(answer.writableFinished).toBe(false); // the visitor still has to receive most of it

    const events = (await readAll(res)).split('\n\n').filter(Boolean).map((event) => JSON.parse(event.slice(6)));
    expect(events.map((event) => event.content ?? '').join('') === pieces.join('')).toBe(true);
    expect(events.at(-1)).toMatchObject({ done: true });
    expect(mockError).not.toHaveBeenCalled();
  }, 20_000);
});

describe.each(['/api/explore', '/api/lotr/explore'])('%s', (path) => {
  it('does not ask the model when the visitor leaves during the recall, even if the count fails later', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    let finishRecall = (_memories: unknown[]): void => {};
    let failCount = (_err: Error): void => {};
    recall.mockReturnValue(new Promise((resolve) => { finishRecall = resolve; }));
    count.mockReturnValue(new Promise((_resolve, reject) => { failCount = reject; }));
    model = (res) => res.end(piece('nobody reads this'));

    const { visitor } = visit(path);
    await vi.waitFor(() => expect(count).toHaveBeenCalled());
    visitor.destroy();
    await vi.waitFor(() => expect(answer.destroyed).toBe(true));
    failCount(new Error('offline'));
    await pause(20);
    finishRecall([MEMORY]);
    await vi.waitFor(() => expect(mockInfo).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('recall complete')));
    await pause(50);

    expect(asked).toEqual([]);
    expect(mockInfo).not.toHaveBeenCalledWith(expect.anything(), 'Model call');
    expect(unhandled).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
  });
});

describe('/api/chat/guest before any model has answered', () => {
  it('stops all models without reporting a failure when the visitor leaves', async () => {
    model = () => {}; // sends nothing, not even headers
    const { visitor, response } = visit('/api/chat/guest');
    (await response).on('error', () => {});
    await vi.waitFor(() => expect(asked).toHaveLength(3));

    visitor.destroy();

    await vi.waitFor(() => expect(asked.every((question) => !question.open)).toBe(true));
    await pause(20);
    expect(mockError).not.toHaveBeenCalled();
  });

  it('still tells a visitor who stays when no model answers in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    const res = await visit('/api/chat/guest').response;
    expect(signals).toHaveLength(3);

    vi.advanceTimersByTime(30_000);

    expect(await readAll(res)).toContain('All models are currently unavailable');
  });
});
