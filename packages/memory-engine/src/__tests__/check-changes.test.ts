import { describe, expect, it } from 'vitest';
import { checkChanges, cleanDate, MAX_CHANGES, MAX_FACT_LENGTH } from '../check-changes';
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
      { op: 'forget', target: known[1] },
      { op: 'add', memory: 'Works at Acme', eventDate: '2026-12-01' },
      { op: 'replace', target: known[0], memory: 'Lives in Lisbon', eventDate: null },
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
    expect(checkChanges([replace(1, 'Lives in Lisbon'), replace(1, 'Lives in Porto')], known)).toEqual([
      { op: 'replace', target: known[0], memory: 'Lives in Lisbon', eventDate: null },
      { op: 'add', memory: 'Lives in Porto', eventDate: null },
    ]);
  });

  it('loses no fact when an answer contradicts itself', () => {
    // Forget it and say it again, in either order: what goes is made room for what is said.
    for (const answer of [[forget(1), add('Lives in Berlin', '2021-03-01')], [add('Lives in Berlin', '2021-03-01'), forget(1)], [replace(1, 'Lives in Berlin', '2021-03-01'), forget(1), forget(1)]]) {
      expect(checkChanges(answer, known)).toEqual([
        { op: 'forget', target: known[0] },
        { op: 'add', memory: 'Lives in Berlin', eventDate: '2021-03-01' },
      ]);
    }
  });

  it('never writes over a text that is longer than a fact can be', () => {
    const note = { id: 'n', memory: 'Minutes of the meeting. '.repeat(50), eventDate: null };
    expect(note.memory.length).toBeGreaterThan(MAX_FACT_LENGTH);
    expect(checkChanges([replace(1, 'The meeting was moved to Friday')], [note])).toEqual([
      { op: 'add', memory: 'The meeting was moved to Friday', eventDate: null },
    ]);
    expect(checkChanges([forget(1)], [note])).toEqual([{ op: 'forget', target: note }]);
  });

  it('takes no time over odd texts, because the whole server would wait', () => {
    const odd = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, memory: `${i}${'.'.repeat(8_000)}x`, eventDate: null }));
    const start = performance.now();
    checkChanges([add(`${'. ! '.repeat(240)}x`)], odd);
    expect(performance.now() - start).toBeLessThan(200);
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

  it('drops empty memories, but says so when there are too many instead of dropping some', () => {
    expect(checkChanges([add('  \n '), replace(1, '')], known)).toEqual([]);
    const facts = Array.from({ length: MAX_CHANGES + 1 }, (_, i) => add(`Fact ${i}`));
    expect(checkChanges(facts.slice(1), known)).toHaveLength(MAX_CHANGES);
    expect(() => checkChanges(facts, known)).toThrowError(expect.objectContaining({ code: 'too_long' }));
  });
});

describe('cleanDate', () => {
  it('accepts only real calendar days', () => {
    expect(cleanDate('2026-02-28')).toBe('2026-02-28');
    expect(cleanDate('2024-02-29')).toBe('2024-02-29');
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-1', 'yesterday', '', '2026-12-24T10:00:00Z', null]) {
      expect(cleanDate(bad)).toBeNull();
    }
  });
});
