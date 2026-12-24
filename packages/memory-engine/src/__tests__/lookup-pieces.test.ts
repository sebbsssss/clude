import { describe, expect, it } from 'vitest';
import { lookupPieces, MAX_PIECES } from '../lookup-pieces';

const say = (content: string) => ({ role: 'user' as const, content });
const words = (texts: string[]): string[] => texts.join(' ').split(/\s+/).filter(Boolean);

describe('lookupPieces', () => {
  it('keeps a short message whole', () => {
    expect(lookupPieces([say('I moved to Lisbon. The flat is 3.5 km from work.')])).toEqual([
      'I moved to Lisbon. The flat is 3.5 km from work.',
    ]);
  });

  it('gives each longer message its own piece, so topics do not blur', () => {
    const travel = 'I will fly to Tokyo in March and stay for two weeks. '.repeat(4).trim();
    const food = 'I stopped eating meat last year because of my health. '.repeat(4).trim();
    expect(lookupPieces([say(travel), say(food)])).toEqual([travel, food]);
  });

  it('covers every word of a very long conversation with a limited number of pieces', () => {
    const messages = Array.from({ length: 90 }, (_, i) => say(`Message ${i} says something. It has number ${i * 7} in it!`));
    const long = [say(Array.from({ length: 6000 }, (_, i) => `w${i}`).join(' '))];
    for (const conversation of [messages, [say('。你好世界'.repeat(3000))]]) {
      expect(lookupPieces(conversation).length).toBeLessThanOrEqual(MAX_PIECES);
    }
    expect(words(lookupPieces(messages))).toEqual(words(messages.map((m) => m.content)));
    // A sentence without an end may be cut inside a word, but no character is lost.
    expect(lookupPieces(long).length).toBeLessThanOrEqual(MAX_PIECES);
    expect(lookupPieces(long).join('').replace(/\s/g, '')).toBe(long[0].content.replace(/\s/g, ''));
  });

  it('returns nothing for an empty conversation', () => {
    expect(lookupPieces([say('   ')])).toEqual([]);
  });
});
