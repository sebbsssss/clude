import { describe, expect, it } from 'vitest';
import { lookupPieces } from '../lookup-pieces';
import { cut, oneLine, storable } from '../text';

const broken = /\p{Surrogate}/u;

describe('text', () => {
  it('writes a memory as one clean line', () => {
    expect(oneLine('  Likes\n\ttea \u0000 and\u0007 cake \ud83c', 1000)).toBe('Likes tea and cake');
  });

  it('cuts a far too long memory at a word', () => {
    const short = oneLine('word '.repeat(1000), 1000);
    expect(short.length).toBeLessThanOrEqual(1000);
    expect(short.endsWith('word')).toBe(true);
    expect(oneLine('x'.repeat(5000), 1000)).toHaveLength(1000);
  });

  it('never leaves half an emoji behind, which the database would refuse', () => {
    expect(cut('ab🎉', 3)).toBe('ab');
    expect(cut('ab🎉', 4)).toBe('ab🎉');
    expect(oneLine(`x${'🎉'.repeat(900)}`, 1000)).not.toMatch(broken);
    expect(lookupPieces([{ role: 'user', content: `x${'🎉'.repeat(9000)}` }]).join('')).not.toMatch(broken);
    expect(storable('a\ud83c\u0000b🎉')).toBe('ab🎉');
  });
});
