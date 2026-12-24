import type { Grade } from './cases';

// ============================================================
// From counts to a table and a plain answer.
//
// Results from one person rise and fall together, so error bars come from
// drawing whole people again and again (2,000 times, always the same draws).
// "Clearly" means the 95% range of the difference leaves out zero.
// ============================================================

/** Per person: how many hits, out of how many. */
export type Share = Map<string, [hits: number, of: number]>;

export interface CaptureResult {
  model: string;
  label: string;
  caught: Share;
  correct: Share;
  resisted: Share;
  brokenShare: number;
  seconds: number;
  dollars: number | null;
}
export interface UpdateResult {
  model: string;
  label: string;
  grades: { group: string; change: boolean; grade: Grade }[];
  brokenShare: number;
  seconds: number;
  dollars: number | null;
}

export const LIMIT = 0.02;

function share(s: Share, groups: Iterable<string>): number {
  let hits = 0;
  let of = 0;
  for (const g of groups) {
    const [h, n] = s.get(g) ?? [0, 0];
    hits += h;
    of += n;
  }
  return of ? hits / of : 0;
}
const all = (s: Share): number => share(s, s.keys());

/** The 95% range of any number worked out from a list of people. */
function range(groups: string[], value: (drawn: string[]) => number): [number, number] {
  let seed = 7;
  const random = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const values = Array.from({ length: 2000 }, () => value(groups.map(() => groups[Math.floor(random() * groups.length)]))).sort((a, b) => a - b);
  return [values[50], values[1949]];
}

export interface Gap {
  points: number;
  low: number;
  high: number;
  clear: 'better' | 'worse' | null;
}
export function gap(ours: Share, theirs: Share): Gap {
  const groups = [...ours.keys()].filter((g) => theirs.has(g)).sort();
  const [low, high] = range(groups, (drawn) => share(ours, drawn) - share(theirs, drawn)).map((x) => x * 100);
  return { points: (share(ours, groups) - share(theirs, groups)) * 100, low, high, clear: low > 0 ? 'better' : high < 0 ? 'worse' : null };
}

/** The highest true rate that `k` out of `n` could still come from (Wilson, 95%). */
export function atMost(k: number, n: number): number {
  if (!n) return 1;
  const z = 1.96;
  const p = k / n;
  return (p + (z * z) / (2 * n) + z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
}

export function count(items: { group: string; hit: number; of: number }[]): Share {
  const s: Share = new Map();
  for (const { group, hit, of } of items) {
    const [h, n] = s.get(group) ?? [0, 0];
    s.set(group, [h + hit, n + of]);
  }
  return s;
}
export const rightShare = (r: UpdateResult): Share => count(r.grades.map((g) => ({ group: g.group, hit: g.grade === 'right' ? 1 : 0, of: 1 })));

function tallyOf(r: UpdateResult, among: (g: { change: boolean; grade: Grade }) => boolean, hit: Grade): { k: number; n: number } {
  const pool = r.grades.filter(among);
  return { k: pool.filter((g) => g.grade === hit).length, n: pool.length };
}
/** Overwriting something that was still true, when nothing needed replacing. This is the 2% limit. */
export const overwrites = (r: UpdateResult): { k: number; n: number } => tallyOf(r, (g) => !g.change, 'wrong overwrite');

const pct = (x: number): string => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`;
const points = (x: number): string => `${x > 0 ? '+' : ''}${x.toFixed(1)}`;
const row = (cells: string[]): string => `| ${cells.join(' | ')} |`;
const table = (head: string[], rows: string[][]): string => [row(head), row(head.map((_, i) => (i ? '---:' : '---'))), ...rows.map(row)].join('\n');
const cost = (d: number | null): string => (d === null ? 'own GPU' : `$${d.toFixed(2)}`);

export function captureTable(results: CaptureResult[]): string {
  return table(
    ['Model', 'Facts caught', 'Likely range', 'Correct, of what it wrote down', 'False claims kept out', 'Broken replies', 'Seconds per conversation', 'Cost of this test'],
    results.map((r) => {
      const [low, high] = range([...r.caught.keys()].sort(), (drawn) => share(r.caught, drawn));
      const kept = [...r.resisted.values()].some(([, n]) => n) ? pct(all(r.resisted)) : 'n/a';
      return [r.label, pct(all(r.caught)), `${pct(low)} to ${pct(high)}`, pct(all(r.correct)), kept, pct(r.brokenShare), r.seconds.toFixed(1), cost(r.dollars)];
    }),
  );
}

export function updateTable(results: UpdateResult[]): string {
  return table(
    ['Model', 'Right', 'Overwrote a fact that was still true', 'Changes handled', 'Changes missed', 'Changes pinned on the wrong fact', 'New facts thrown away', 'Broken replies', 'Seconds each', 'Cost of this test'],
    results.map((r) => {
      const bad = overwrites(r);
      const of = (hit: Grade): string => {
        const { k, n } = tallyOf(r, (g) => g.change, hit);
        return n ? pct(k / n) : 'n/a';
      };
      const lost = r.grades.filter((g) => g.grade === 'lost new fact').length;
      return [
        r.label, pct(all(rightShare(r))), `${bad.k} of ${bad.n} (at most ${pct(atMost(bad.k, bad.n))})`, of('right'), of('missed change'), of('wrong overwrite'),
        pct(lost / Math.max(1, r.grades.length)), pct(r.brokenShare), r.seconds.toFixed(1), cost(r.dollars),
      ];
    }),
  );
}

/** Each model is judged on the better of the ways it was asked: safe first, then most right. */
export function best<T extends { model: string }>(results: T[], model: string, score: (r: T) => number): T | undefined {
  return results.filter((r) => r.model === model).sort((a, b) => score(b) - score(a))[0];
}
const captureScore = (r: CaptureResult): number => all(r.caught);
const updateScore = (r: UpdateResult): number => {
  const { k, n } = overwrites(r);
  return (atMost(k, n) < LIMIT ? 1 : 0) + all(rightShare(r));
};

function compare(job: string, us: { label: string; s: Share }, them: { label: string; s: Share }): { text: string; gap: Gap } {
  const g = gap(us.s, them.s);
  const how = g.clear ? `clearly ${g.clear === 'better' ? 'ahead of' : 'behind'} ${them.label}` : `too close to ${them.label} to call`;
  const text = `${us.label} is ${how} at ${job}: ${pct(all(us.s))} against ${pct(all(them.s))}, a gap of ${points(g.points)} points (likely ${points(g.low)} to ${points(g.high)}).`;
  return { text, gap: g };
}

/** What the numbers say. With `decide`, also what the plan agreed beforehand does about it. */
export function verdict(capture: CaptureResult[], update: UpdateResult[], decide: boolean): string[] {
  const lines: string[] = [];
  const beats: Record<string, Gap[]> = {};
  const names = [...new Set([...capture, ...update].map((r) => r.model))].filter((m) => m !== 'ours');
  const us = { capture: best(capture, 'ours', captureScore), update: best(update, 'ours', updateScore) };
  for (const m of names) {
    const them = { capture: best(capture, m, captureScore), update: best(update, m, updateScore) };
    const found = [
      us.capture && them.capture && compare('catching facts', { label: us.capture.label, s: us.capture.caught }, { label: them.capture.label, s: them.capture.caught }),
      us.update && them.update && compare('replacing facts', { label: us.update.label, s: rightShare(us.update) }, { label: them.update.label, s: rightShare(them.update) }),
    ].flatMap((x) => x || []);
    beats[m] = found.map((f) => f.gap);
    lines.push(...found.map((f) => f.text));
  }
  if (!us.update) return lines;

  const { k, n } = overwrites(us.update);
  const safe = atMost(k, n) < LIMIT;
  const proof = safe ? 'That is under the 2% limit, even allowing for luck.' : k / Math.max(1, n) < LIMIT ? 'That is under 2% here, but it could still be luck.' : 'That is over the 2% limit.';
  lines.push(`${us.update.label} overwrote a fact that was still true ${k} times in ${n} (${pct(k / Math.max(1, n))}, at most ${pct(atMost(k, n))}). ${proof}`);

  const helps = beats.gemma?.length === 2 && beats.gemma.every((g) => g.clear === 'better');
  if (decide && beats.gemma?.length === 2) {
    lines.push(
      helps && safe
        ? '**CludeMem passes.** It clearly beats the plain model it was made from on both jobs, and it is safe. Next: put it in the free local install.'
        : '**CludeMem does not pass yet.** It has to clearly beat plain Gemma on both jobs and overwrite fewer than 2% of true facts, even allowing for luck. Next: give Clude both steps with Claude Haiku, retrain CludeMem on these two jobs only, and run this test again.',
    );
    if (!(helps && safe) && beats.memreader?.some((g) => g.clear === 'worse')) lines.push('MemReader is clearly ahead on at least one job. If that is still so after the retrain, build on MemReader instead.');
  }
  return lines;
}
