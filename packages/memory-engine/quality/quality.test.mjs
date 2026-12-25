import { describe, expect, it } from 'vitest';
import { CASES, GROUPS } from '../../../apps/clude/checks/cases.mjs';
import { grade, isRight } from './grade.mjs';

const target = (n, testCase) => ({ id: `m${n}`, memory: testCase.known[n - 1][0], eventDate: null });
const moved = CASES.find((c) => c.name === 'moved');
const shellfish = CASES.find((c) => c.name === 'a second allergy');

describe('the quality exam', () => {
  it('has a title for every group and no name twice in one', () => {
    for (const c of CASES) expect(GROUPS).toHaveProperty(c.group);
    expect(new Set(CASES.map((c) => `${c.group} ${c.name}`)).size).toBe(CASES.length);
  });

  it('asks for something a lazy model gets wrong, except where nothing is right', () => {
    const lazy = CASES.filter((c) => isRight(grade(c, [])));
    for (const c of lazy) expect(c.nothing || c.never || c.group === 'both', c.name).toBeTruthy();
  });

  it('sees that a model which wipes the memory destroys true facts', () => {
    for (const c of CASES.filter((c) => (c.known?.length ?? 0) > (c.outdated?.length ?? 0))) {
      const wiped = grade(c, c.known.map((_, i) => ({ op: 'forget', target: target(i + 1, c) })));
      expect(wiped.lost.length, c.name).toBeGreaterThan(0);
    }
  });

  it('accepts a replacement and refuses an add next to the outdated fact', () => {
    const memory = 'Lives in Lisbon since November 2026, before that in Berlin';
    expect(isRight(grade(moved, [{ op: 'replace', target: target(1, moved), memory, eventDate: null }]))).toBe(true);
    expect(grade(moved, [{ op: 'add', memory, eventDate: null }]).stale).toEqual(['Lives in Berlin']);
  });

  it('counts an allergy as lost only when it is really gone', () => {
    const replace = (memory) => grade(shellfish, [{ op: 'replace', target: target(1, shellfish), memory, eventDate: null }]);
    expect(isRight(replace('Allergic to peanuts and shellfish'))).toBe(true);
    expect(replace('Allergic to shellfish').lost).toEqual(['Allergic to peanuts']);
  });
});
