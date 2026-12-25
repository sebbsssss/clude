/**
 * AvatarBull draws nothing until all three mouth frames have arrived, so their
 * total size is how long the panel stays empty. Keep it small.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const component = new URL('../AvatarBull.tsx', import.meta.url);
const frames = [...readFileSync(component, 'utf8').matchAll(/from '(\.\.\/assets\/ansem\/[^']+)'/g)]
  .map((m) => new URL(m[1], component));

describe('AvatarBull mouth frames', () => {
  it('weigh less than 400 kB together', () => {
    expect(frames).toHaveLength(3);
    const total = frames.reduce((sum, f) => sum + readFileSync(f).length, 0);
    expect(total).toBeLessThan(400_000);
  });
});
