import { describe, expect, it } from 'vitest';
import { InOrder } from '../in-order';

const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('InOrder', () => {
  it('runs jobs for one person in the order they came, even when the first is slower', async () => {
    const order = new InOrder(10);
    const done: string[] = [];
    await Promise.all([
      order.run('alice', async () => { await later(30); done.push('first'); }),
      order.run('alice', async () => { done.push('second'); }),
    ]);
    expect(done).toEqual(['first', 'second']);
  });

  it('does not make one person wait for another', async () => {
    const order = new InOrder(10);
    const done: string[] = [];
    await Promise.all([
      order.run('alice', async () => { await later(30); done.push('alice'); }),
      order.run('bob', async () => { done.push('bob'); }),
    ]);
    expect(done).toEqual(['bob', 'alice']);
  });

  it('goes on after a failed job and passes the error to its own caller only', async () => {
    const order = new InOrder(10);
    const failed = order.run('alice', async () => { throw new Error('broken'); });
    const next = order.run('alice', async () => 'fine');
    await expect(failed).rejects.toThrow('broken');
    await expect(next).resolves.toBe('fine');
  });

  it('turns new jobs away when the line is full, and opens again afterwards', async () => {
    const order = new InOrder(2);
    const running = [order.run('alice', () => later(20)), order.run('alice', () => later(1))];
    await expect(order.run('alice', async () => 1)).rejects.toMatchObject({ code: 'busy' });
    await Promise.all(running);
    await expect(order.run('alice', async () => 1)).resolves.toBe(1);
  });
});
