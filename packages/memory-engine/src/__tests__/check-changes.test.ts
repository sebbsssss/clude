import { describe, expect, it } from 'vitest';
import { checkChanges, cleanDate, cleanText, MAX_CHANGES, MAX_FACT_LENGTH } from '../check-changes';
import type { KnownMemory, ProposedChange } from '../types';

const known: KnownMemory[] = [
  { id: 'm1', memory: 'Lives in Berlin', eventDate: null },
  { id: 'm2', memory: 'Allergic to nuts', eventDate: null },
];
const add = (memory: string, date: string | null = null): ProposedChange => ({ action: 'add', number: null, memory, date });
const replace = (number: number | null, memory: string, date: string | null = null): ProposedChange => ({ action: 'replace', number, memory, date });
const forget = (number: number | null): ProposedChange => ({ action: 'forget', number, memory: '', date: null });

describe('checkChanges', () => {
  it('passes on clear proposals', () => {
    expect(checkChanges([add('Works at Acme', '2026-12-01'), replace(1, 'Lives in Lisbon'), forget(2)], known)).toEqual([
      { op: 'add', memory: 'Works at Acme', eventDate: '2026-12-01' },
      { op: 'replace', target: known[0], memory: 'Lives in Lisbon', eventDate: null },
      { op: 'forget', target: known[1] },
    ]);
  });

  it('turns a replace of something the model was never shown into an add', () => {
    for (const number of [0, 3, -1, 1.5, null]) {
      expect(checkChanges([replace(number, 'Lives in Lisbon')], known)).toEqual([
        { op: 'add', memory: 'Lives in Lisbon', eventDate: null },
      ]);
    }
  });

  it('never forgets something the model was never shown', () => {
    expect(checkChanges([forget(3), forget(0), forget(null)], known)).toEqual([]);
  });

  it('lets one memory be changed only once: the second fact is kept as its own', () => {
    expect(checkChanges([replace(1, 'Lives in Lisbon'), replace(1, 'Lives in Porto'), forget(1)], known)).toEqual([
      { op: 'replace', target: known[0], memory: 'Lives in Lisbon', eventDate: null },
      { op: 'add', memory: 'Lives in Porto', eventDate: null },
    ]);
  });

  it('skips what is already known or said twice, whatever the case or full stop', () => {
    expect(checkChanges([add('lives in  Berlin.'), add('Likes tea'), add('likes tea.'), replace(2, 'Allergic to nuts!')], known)).toEqual([
      { op: 'add', memory: 'Likes tea', eventDate: null },
    ]);
  });

  it('keeps a replace that only adds the day', () => {
    expect(checkChanges([replace(1, 'Lives in Berlin', '2021-03-01')], known)).toEqual([
      { op: 'replace', target: known[0], memory: 'Lives in Berlin', eventDate: '2021-03-01' },
    ]);
  });

  it('drops empty memories and stops at a sane number', () => {
    expect(checkChanges([add('  \n '), replace(1, '')], known)).toEqual([]);
    expect(checkChanges(Array.from({ length: 200 }, (_, i) => add(`Fact ${i}`)), known)).toHaveLength(MAX_CHANGES);
  });
});

describe('cleaning', () => {
  it('writes a memory as one clean line', () => {
    expect(cleanText('  Likes\n\ttea \u0000 and\u0007 cake ')).toBe('Likes tea and cake');
  });

  it('cuts a far too long memory at a word', () => {
    const cut = cleanText('word '.repeat(1000));
    expect(cut.length).toBeLessThanOrEqual(MAX_FACT_LENGTH);
    expect(cut.endsWith('word')).toBe(true);
    expect(cleanText('x'.repeat(5000))).toHaveLength(MAX_FACT_LENGTH);
  });

  it('accepts only real calendar days', () => {
    expect(cleanDate('2026-02-28')).toBe('2026-02-28');
    expect(cleanDate('2024-02-29')).toBe('2024-02-29');
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-1', 'yesterday', '', '2026-12-24T10:00:00Z', null]) {
      expect(cleanDate(bad)).toBeNull();
    }
  });
});
