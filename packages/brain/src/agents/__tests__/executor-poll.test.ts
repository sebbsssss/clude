import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Pace of the task executor's poll loop, on fake timers and with a fake database that answers
 * after 160 ms. While there is nothing to claim the pause doubles up to 60 s (or EXECUTOR_POLL_MS,
 * if that is longer); only a claimed task brings back the short pause.
 */

const DB_MS = 160;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const H = vi.hoisted(() => ({
  polls: [] as number[],
  tasks: [] as { id: string; agent_id: string; status: string; claimedAt?: number }[],
  agentStatus: 'online',
  pollFails: '' as '' | 'error' | 'throw',
  /** One function per executing task, in the order they started; calling it ends that task. */
  finish: [] as (() => void)[],
}));

vi.mock('@clude/shared/config', () => ({ config: { anthropic: { apiKey: 'dummy' } } }));
vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../tools', () => ({ getToolSchemas: () => [], executeTool: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: () =>
        new Promise((resolve) => {
          H.finish.push(() => resolve({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' }));
        }),
    };
  },
}));

function answer(table: string, op: string, eq: Record<string, unknown>): { data: unknown; error: unknown } {
  if (table === 'dashboard_agents') {
    return { data: { id: 'a1', name: 'A', type: 'content', status: H.agentStatus, config: { timeoutMs: 60 * MINUTE } }, error: null };
  }
  if (table === 'dashboard_tasks' && op === 'select') {
    if (H.pollFails === 'throw') throw new Error('network down');
    if (H.pollFails === 'error') return { data: null, error: { message: 'unavailable' } };
    return { data: H.tasks.filter((t) => t.status === 'pending'), error: null };
  }
  if (table === 'dashboard_tasks' && eq.status === 'pending') {
    const task = H.tasks.find((t) => t.id === eq.id && t.status === 'pending');
    if (!task) return { data: null, error: { message: 'no rows' } };
    task.status = 'in_progress';
    task.claimedAt = Date.now();
    return { data: { id: task.id }, error: null };
  }
  return { data: null, error: null };
}

vi.mock('@clude/shared/core/database', () => ({
  getDb: () => ({
    from(table: string) {
      let op = 'select';
      const eq: Record<string, unknown> = {};
      const query: Record<string, unknown> = {
        eq: (column: string, value: unknown) => { eq[column] = value; return query; },
        update: () => { op = 'update'; return query; },
        insert: () => { op = 'insert'; return query; },
        then: (ok: (value: unknown) => unknown, fail: (err: unknown) => unknown) => {
          if (table === 'dashboard_tasks' && op === 'select') H.polls.push(Date.now());
          return new Promise((resolve) => setTimeout(resolve, DB_MS)).then(() => answer(table, op, eq)).then(ok, fail);
        },
      };
      for (const same of ['select', 'not', 'order', 'limit', 'single']) query[same] = () => query;
      return query;
    },
  }),
}));

let executor: typeof import('../executor');

/** A fresh executor: its pace is read from the environment when the module loads. */
async function load(pollMs = ''): Promise<void> {
  vi.stubEnv('EXECUTOR_POLL_MS', pollMs);
  vi.stubEnv('EXECUTOR_MAX_CONCURRENT', '2');
  vi.resetModules();
  executor = await import('../executor');
}

/** Pauses between polls, without the time the database took to answer. */
const pauses = (): number[] => H.polls.slice(1).map((at, i) => at - H.polls[i] - DB_MS);

beforeEach(async () => {
  Object.assign(H, { polls: [], tasks: [], agentStatus: 'online', pollFails: '', finish: [] });
  vi.useFakeTimers({ now: 0 });
  await load();
});

afterEach(() => {
  executor.stopTaskExecutor();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('task executor poll pace', () => {
  it('slows down to one poll a minute while the table is empty', async () => {
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(pauses().slice(0, 4)).toEqual([30 * SECOND, MINUTE, MINUTE, MINUTE]);
    expect(H.polls.length).toBe(1_437); // one every 15 s would be 5,761
  });

  it('claims a new task within a minute and then polls at the short pause again', async () => {
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    H.tasks.push({ id: 't1', agent_id: 'a1', status: 'pending' });
    await vi.advanceTimersByTimeAsync(MINUTE + SECOND);
    const claimedAt = H.tasks[0].claimedAt!;
    expect(claimedAt).toBeGreaterThan(10 * MINUTE);

    await vi.advanceTimersByTimeAsync(MINUTE);
    const next = H.polls.find((at) => at > claimedAt)!;
    expect(next - claimedAt).toBeLessThan(16 * SECOND);
  });

  it('does not speed up for a pending task whose agent is offline', async () => {
    H.agentStatus = 'offline';
    H.tasks.push({ id: 't1', agent_id: 'a1', status: 'pending' });
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(H.polls.length).toBeLessThanOrEqual(62);
    expect(H.tasks[0].status).toBe('pending');

    H.agentStatus = 'online';
    await vi.advanceTimersByTimeAsync(MINUTE + SECOND);
    expect(H.tasks[0].status).toBe('in_progress');
  });

  it.each(['error', 'throw'] as const)('slows down but keeps polling when the query fails (%s)', async (how) => {
    H.pollFails = how;
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(pauses().slice(0, 3)).toEqual([30 * SECOND, MINUTE, MINUTE]);

    H.pollFails = '';
    H.tasks.push({ id: 't1', agent_id: 'a1', status: 'pending' });
    await vi.advanceTimersByTimeAsync(MINUTE + SECOND);
    expect(H.tasks[0].status).toBe('in_progress');
  });

  it('keeps the short pause while every slot is taken, so a waiting task starts soon after one ends', async () => {
    for (const id of ['t1', 't2', 't3']) H.tasks.push({ id, agent_id: 'a1', status: 'pending' });
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(20 * MINUTE + 5 * SECOND);
    expect(H.tasks.map((t) => t.status)).toEqual(['in_progress', 'in_progress', 'pending']);

    H.finish.shift()!();
    await vi.advanceTimersByTimeAsync(17 * SECOND);
    expect(H.tasks[2].status).toBe('in_progress');
  });

  it('keeps EXECUTOR_POLL_MS as the pause when it is longer than a minute', async () => {
    await load(String(5 * MINUTE));
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(20 * MINUTE + SECOND);
    expect(H.polls.length).toBe(5);
  });

  it('stops for good, also when stop comes while a poll is waiting for its answer', async () => {
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(DB_MS / 2);
    executor.stopTaskExecutor();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(H.polls.length).toBe(1);

    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(SECOND);
    executor.stopTaskExecutor();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(H.polls.length).toBe(2);
  });

  it('runs one loop when it is stopped and started again during a poll', async () => {
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(DB_MS / 2);
    executor.stopTaskExecutor();
    executor.startTaskExecutor();
    executor.startTaskExecutor();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(H.polls[1]).toBe(DB_MS / 2);
    expect(pauses().slice(1, 4)).toEqual([30 * SECOND, MINUTE, MINUTE]);
  });
});
