import { MemoryError } from './errors';

/**
 * Runs jobs with the same key one after the other, and jobs with different keys at the same time.
 *
 * "I moved to Lisbon" followed a second later by "no, Porto" must be read in that order, and the
 * second must see what the first stored. Holds within one server process. Across several processes
 * the store still refuses to overwrite a fact that changed in the meantime.
 */
export class InOrder {
  private readonly waiting = new Map<string, { last: Promise<unknown>; count: number }>();

  constructor(private readonly maxWaiting: number) {}

  async run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const line = this.waiting.get(key) ?? { last: Promise.resolve(), count: 0 };
    if (line.count >= this.maxWaiting) {
      throw new MemoryError('busy', 'Too many adds are waiting for this one person. Try again in a few seconds');
    }
    const turn = line.last.then(job, job);
    line.last = turn.catch(() => undefined);
    line.count += 1;
    this.waiting.set(key, line);
    try {
      return await turn;
    } finally {
      line.count -= 1;
      if (line.count === 0) this.waiting.delete(key);
    }
  }
}
