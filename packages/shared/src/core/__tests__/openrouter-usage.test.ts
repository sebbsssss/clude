/**
 * Every model call leaves one info line with its token counts, and a database that refuses
 * the running totals costs one warning, never an answer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { info, warn } = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../logger', () => ({
  createChildLogger: () => ({ info, warn, error: vi.fn(), debug: vi.fn() }),
}));

const ANSWER = { choices: [{ message: { role: 'assistant', content: 'the answer' } }], usage: { prompt_tokens: 1200, completion_tokens: 80 } };
const SAVE_PAUSE_MS = 5_000;

let client: typeof import('../openrouter-client');
let startModelCall: typeof import('../model-usage').startModelCall;
let model: () => Response;
let database: () => Response;
let saves: number;

const ask = () => client.generateOpenRouterResponse({
  systemPrompt: 'the rules', messages: [{ role: 'user', content: 'the question' }], cognitiveFunction: 'dream',
});
const lines = () => info.mock.calls.filter(([, message]) => message === 'Model call').map(([fields]) => fields);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules(); // the client remembers its totals and a refusal per process
  vi.clearAllMocks();
  vi.stubEnv('SUPABASE_URL', 'http://db.invalid');
  vi.stubEnv('SUPABASE_SERVICE_KEY', 'dummy');
  saves = 0;
  model = () => Response.json(ANSWER);
  database = () => new Response(null, { status: 201 });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!url.startsWith('http://db.invalid')) return model();
    if (init?.method === 'POST') saves++;
    return database();
  });
  client = await import('../openrouter-client');
  ({ startModelCall } = await import('../model-usage'));
  client.initOpenRouter({ apiKey: 'dummy' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('a model call', () => {
  it('leaves one line with function, model, tokens and duration, and nothing of the text', async () => {
    expect(await ask()).toBe('the answer');
    expect(lines()).toEqual([{
      fn: 'dream', model: client.getModelForFunction('dream'), promptTokens: 1200, completionTokens: 80, ms: expect.any(Number),
    }]);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/the (rules|question|answer)/);
  });

  it('is counted when the answer has no text, because the tokens were used', async () => {
    model = () => Response.json({ ...ANSWER, choices: [{ message: { role: 'assistant', content: '' } }] });
    await expect(ask()).rejects.toThrow('Invalid OpenRouter response format');
    expect(lines()).toMatchObject([{ promptTokens: 1200, completionTokens: 80 }]);
  });

  it.each([
    ['refused', () => new Response('no', { status: 500 })],
    ['answered with an error', () => Response.json({ error: { code: 502, message: 'no' } })],
  ])('leaves no line when it is %s', async (_name, answer) => {
    model = answer;
    await expect(ask()).rejects.toThrow();
    expect(lines()).toEqual([]);
  });
});

describe('a call with an abort signal', () => {
  it('is reported as stopped once, without token counts', () => {
    const controller = new AbortController();
    const call = startModelCall('explore', 'm', controller.signal);
    controller.abort();
    call.finished({ prompt_tokens: 1, completion_tokens: 1 });
    expect(lines()).toEqual([{ fn: 'explore', model: 'm', stopped: true, ms: expect.any(Number) }]);
  });

  it.each(['finished', 'failed'] as const)('is not reported as stopped after it has %s', (end) => {
    const controller = new AbortController();
    startModelCall('explore', 'm', controller.signal)[end]();
    const before = lines().length;
    controller.abort();
    expect(lines()).toHaveLength(before);
  });

  it('is not reported when it was aborted before it could be sent', () => {
    const call = startModelCall('explore', 'm', AbortSignal.abort());
    call.finished();
    expect(lines()).toEqual([]);
  });
});

describe('saving the running totals', () => {
  const askAndSave = async () => {
    const answer = await ask();
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS);
    return answer;
  };

  it('is tried once when the table is missing: one warning, every answer, the same totals', async () => {
    database = () => new Response('{}', { status: 404 });
    for (let i = 0; i < 3; i++) expect(await askAndSave()).toBe('the answer');

    expect(saves).toBe(1);
    expect(warn.mock.calls).toEqual([[{ status: 404 }, expect.any(String)]]);
    expect(await client.getOpenRouterStats()).toMatchObject({
      totalInferenceCalls: 3, totalTokensProcessed: 3840, callsByFunction: { dream: 3 },
    });
  });

  it('is tried again after any other refusal, with one warning', async () => {
    database = () => new Response('{}', { status: 503 });
    for (let i = 0; i < 3; i++) await askAndSave();
    expect(saves).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('goes on without a warning while the database accepts it', async () => {
    for (let i = 0; i < 2; i++) await askAndSave();
    expect(saves).toBe(2);
    expect(warn).not.toHaveBeenCalled();
  });
});
