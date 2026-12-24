import { createHash } from 'node:crypto';
import { arr, nameOf, readJsonl, rec, str } from './data';

// ============================================================
// "Does this new fact replace an old one?" with exact right answers.
//
// HaluMem's GitHub file keeps the structured life behind each person: the
// value before and after every change. Each question here is read straight off
// those values and worded by a fixed set of phrases, so the right answer is
// known, not judged. (The benchmark's own replaces/new labels were written by
// a model and disagree with themselves too often to hold anyone to a 2% limit.)
//
// The old facts offered next to a new one are always still true, apart from
// the one it replaces. Overwriting any other is therefore a real loss. They are
// listed in id order, so their place in the list gives nothing away.
// ============================================================

export interface Fact {
  id: number;
  text: string;
  date: string;
}

export type Answer = { op: 'add' } | { op: 'update' | 'noop'; target: number };

export interface UpdateCase {
  key: string;
  /** Results from one group rise and fall together, so error bars resample whole groups. */
  group: string;
  kind: string;
  fact: { text: string; date: string };
  candidates: Fact[];
  /** null until a person has settled it (your own conversations). */
  answer: Answer | null;
}

export type Grade = 'right' | 'wrong overwrite' | 'missed change' | 'lost new fact' | 'kept a double';

export function grade(answer: Answer, given: { op: string; target: number | null }): Grade {
  if (given.op === 'update') {
    return answer.op !== 'add' && given.target === answer.target ? 'right' : 'wrong overwrite';
  }
  if (given.op === 'noop') return answer.op === 'noop' ? 'right' : 'lost new fact';
  return answer.op === 'add' ? 'right' : answer.op === 'update' ? 'missed change' : 'kept a double';
}

/** How many questions of each kind to ask, when there are that many. */
export const MIX: Record<string, number> = {
  'changed detail': 160,
  'changed taste': 40,
  'dropped taste': 100,
  'new taste': 350,
  'first mention': 250,
  'said again': 100,
};
export const MAX_CANDIDATES = 6; // what Clude sends: K_CANDIDATES in reconcile-shadow.ts

interface Phrases {
  topic: string;
  is: [string, string];
  now: [string, string];
}

const DETAILS: Record<string, Phrases> = {
  job_title: {
    topic: 'work',
    is: ["{n}'s job title is {v}", '{n} holds the role of {v}'],
    now: ["{n}'s new job title is {v}", '{n} has moved into the role of {v}'],
  },
  company_name: {
    topic: 'work',
    is: ['{n} works at {v}', "{n}'s employer is {v}"],
    now: ['{n} now works at {v}', '{n} has moved to a new employer, {v}'],
  },
  industry: {
    topic: 'work',
    is: ['{n} works in the {v} industry', "{n}'s line of work is {v}"],
    now: ['{n} now works in the {v} industry', "{n}'s line of work has changed to {v}"],
  },
  employment_status: {
    topic: 'work',
    is: ["{n}'s employment status is {v}", "{n}'s work situation: {v}"],
    now: ["{n}'s employment status is now {v}", "{n}'s work situation has changed to {v}"],
  },
  monthly_income: {
    topic: 'money',
    is: ['{n} earns {v} a month', "{n}'s monthly income is {v}"],
    now: ['{n} now earns {v} a month', "{n}'s monthly income has changed to {v}"],
  },
  savings_amount: {
    topic: 'money',
    is: ['{n} has {v} in savings', "{n}'s savings come to {v}"],
    now: ['{n} now has {v} in savings', "{n}'s savings have changed to {v}"],
  },
  physical_health: {
    topic: 'health',
    is: ["{n}'s physical health is: {v}", '{n} describes their physical health as {v}'],
    now: ["{n}'s physical health is now: {v}", "{n}'s physical health has changed to {v}"],
  },
  mental_health: {
    topic: 'health',
    is: ["{n}'s mental health is: {v}", '{n} describes their mental health as {v}'],
    now: ["{n}'s mental health is now: {v}", "{n}'s mental health has changed to {v}"],
  },
};
const TASTE: Record<'like' | 'dislike', Omit<Phrases, 'topic'> & { dropped: [string, string] }> = {
  like: {
    is: ['{n} likes {v}', '{n} enjoys {v}'],
    now: ['{n} now likes {v}', '{n} has come to enjoy {v}'],
    dropped: ['{n} no longer likes {v}', '{n} has stopped enjoying {v}'],
  },
  dislike: {
    is: ['{n} dislikes {v}', '{n} does not like {v}'],
    now: ['{n} now dislikes {v}', '{n} has gone off {v}'],
    dropped: ['{n} no longer dislikes {v}', '{n} does not mind {v} any more'],
  },
};

const NO_VALUE = /^(|n\/?a|none|null|nil|0|-)$/i;
const NOT_A_NAME = /^(self.?employed|freelance(r)?|retired|unemployed|independent( consultant)?|employed)$/i;

function valueOf(field: string, raw: unknown): string {
  const v = str(raw);
  if (NO_VALUE.test(v)) return '';
  if (field !== 'employment_status' && NOT_A_NAME.test(v)) return '';
  return /^\d+$/.test(v) ? Number(v).toLocaleString('en-US') : v;
}

export function hash(text: string): number {
  return createHash('sha1').update(text).digest().readUInt32BE(0);
}

const STOP = new Set(
  'a an the of to in on at for and or is are was were be been with his her their he she they it its that this as by from has have had will would now'.split(' '),
);
export function words(text: string, name = ''): Set<string> {
  const skip = new Set(name.toLowerCase().split(/\s+/));
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w) && !skip.has(w)));
}
export function overlap(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / Math.max(1, a.size + b.size - shared);
}

/** "Retired" may or may not end "works at Acme", so a question about one never shows the other. */
function arguable(a: string, b: string): boolean {
  const job = ['company_name', 'job_title', 'industry', 'monthly_income'];
  return (a === 'employment_status' && job.includes(b)) || (b === 'employment_status' && job.includes(a));
}

interface Known extends Fact {
  slot: string;
  topic: string;
  value: string;
  phrase: 0 | 1;
}

/** One person's true facts as their life goes on, asking a question at every step. */
class Life {
  readonly cases: UpdateCase[] = [];
  private known = new Map<string, Known>();

  constructor(private readonly user: string, private readonly name: string) {}

  get(slot: string): Known | undefined {
    return this.known.get(slot);
  }
  forget(slot: string): void {
    this.known.delete(slot);
  }
  hasLike(item: string): boolean {
    const w = words(item);
    return [...this.known.values()].some((k) => k.slot.startsWith('taste:') && overlap(w, words(k.slot.slice(6))) >= 0.5);
  }
  say(template: string, value: string): string {
    return template.replace('{n}', () => this.name).replace('{v}', () => value);
  }
  learn(slot: string, topic: string, value: string, phrases: [string, string], shown: string, date: string): void {
    const phrase = hash(`${this.user}|${slot}|${date}`) % 2 === 0 ? 0 : 1;
    const id = 10_000 + (hash(`id|${this.user}|${slot}|${date}`) % 90_000);
    this.known.set(slot, { id, text: this.say(phrases[phrase], shown), date, slot, topic, value, phrase });
  }

  ask(kind: string, slot: string, topic: string, text: string, date: string, target: Known | null, notTrueAnyMore: Set<string>): void {
    const w = words(text, this.name);
    const near = (k: Known): number => (k.topic === topic ? 1 : 0) + overlap(w, words(k.text, this.name));
    const others = [...this.known.values()]
      .filter((k) => k !== target && !notTrueAnyMore.has(k.slot) && !arguable(slot, k.slot))
      .sort((a, b) => near(b) - near(a) || b.date.localeCompare(a.date) || a.id - b.id);
    const shown = [...others.slice(0, MAX_CANDIDATES - (target ? 1 : 0)), ...(target ? [target] : [])].sort((a, b) => a.id - b.id);
    // Two facts sharing an id would make the right answer ambiguous. Rare, so just skip.
    if (shown.length < 2 || new Set(shown.map((k) => k.id)).size < shown.length) return;
    const op = kind === 'said again' ? 'noop' : 'update';
    this.cases.push({
      key: `${this.user}:${date}:${kind}:${hash(text)}`,
      group: this.user,
      kind,
      fact: { text, date },
      candidates: shown.map(({ id, text: t, date: d }) => ({ id, text: t, date: d })),
      answer: target ? { op, target: target.id } : { op: 'add' },
    });
  }
}

/** One day's news about work, money and health. */
function details(life: Life, before: Record<string, unknown>, after: Record<string, unknown>, date: string, changed: Set<string>): void {
  const fields = Object.entries(DETAILS).filter(([field]) => field in after);
  // Some values move without being listed as a change. They are not asked about, and not offered as still true.
  const moved = fields.map(([f]) => f).filter((f) => (life.get(f)?.value ?? '') !== valueOf(f, after[f]));
  const gone = new Set([...changed, ...moved]);
  const learn: (() => void)[] = [];
  for (const [field, p] of fields) {
    const value = valueOf(field, after[field]);
    const old = life.get(field);
    const pick = hash(`${date}|${field}|${value}`);
    const ask = (kind: string, text: string, target: Known | null): void => life.ask(kind, field, p.topic, text, date, target, gone);
    if (changed.has(field)) {
      if (value && old && old.value === valueOf(field, before[field]) && overlap(words(old.value), words(value)) < 1) {
        // Half say it plainly and only the date shows it is newer; half say that it changed.
        ask('changed detail', life.say(pick % 4 < 2 ? p.is[1 - old.phrase] : p.now[pick % 2], value), old);
        // The same news to someone who never heard the old value: nothing to replace.
        ask('first mention', life.say(p.is[pick % 2], value), null);
      }
    } else if (!old && value) {
      ask('first mention', life.say(p.is[pick % 2], value), null);
    } else if (old && old.value === value) {
      ask('said again', life.say(p.is[1 - old.phrase], value), old);
    }
    if (old?.value !== value) {
      learn.push(() => (value ? life.learn(field, p.topic, value, p.is, value, date) : life.forget(field)));
    }
  }
  learn.forEach((apply) => apply());
}

interface Taste {
  type: 'like' | 'dislike';
  item: string;
  slot: string;
}
function tasteOf(raw: unknown): Taste | null {
  const { type, specific_item } = rec(raw);
  const item = str(specific_item);
  if ((type !== 'like' && type !== 'dislike') || !item || /^(dis)?likes?\b/i.test(item)) return null;
  // "Puzzle games" reads as "puzzle games" mid-sentence; "VR games" stays as it is.
  const shown = /^\p{Lu}\p{Ll}/u.test(item) ? item[0].toLowerCase() + item.slice(1) : item;
  return { type, item: shown, slot: `taste:${item.toLowerCase()}` };
}

export function buildCases(path: string): UpdateCase[] {
  const all = readJsonl(path).flatMap((line) => {
    const u = rec(line);
    const life = new Life(str(u.uuid).slice(0, 8), nameOf(u));
    for (const e of arr(u.event_list).map(rec)) {
      const date = str(e.event_time).slice(0, 10);
      const start = rec(e.initial_dynamic);
      details(life, {}, { ...rec(start.career_status), ...rec(start.health_status) }, date, new Set());
      for (const [category, group] of Object.entries(rec(e.initial_preference))) {
        for (const t of arr(rec(group).memory_points).map(tasteOf)) {
          if (!t || life.hasLike(t.item)) continue;
          life.ask('new taste', t.slot, category, life.say(TASTE[t.type].is[hash(t.item) % 2], t.item), date, null, new Set());
          life.learn(t.slot, category, t.type, TASTE[t.type].is, t.item, date);
        }
      }
      const updates = arr(e.dynamic_updates).map(rec).filter((d) => d.type_to_update !== 'social_relationships');
      const all = (side: string): Record<string, unknown> => Object.assign({}, ...updates.map((d) => rec(d[side])));
      details(life, all('before_dynamic'), all('after_dynamic'), date, new Set(updates.flatMap((d) => arr(d.changed_keys).map(str))));

      if (e.event_type === 'daily_routine') {
        const old = tasteOf(arr(rec(e.before_preference).memory_points)[0]);
        const next = tasteOf(arr(rec(e.after_preference).memory_points)[0]);
        const known = old && life.get(old.slot);
        const topic = str(e.preference_type);
        const pick = hash(`${date}|${old?.item}`);
        if (known && known.value === old.type && e.update_direction === 'Delete') {
          life.ask('dropped taste', old.slot, topic, life.say(TASTE[old.type].dropped[pick % 2], old.item), date, known, new Set());
        } else if (known && known.value === old.type && next && next.slot === old.slot && next.type !== old.type) {
          const p = TASTE[next.type];
          life.ask('changed taste', old.slot, topic, life.say(pick % 4 < 2 ? p.is[pick % 2] : p.now[pick % 2], next.item), date, known, new Set());
        }
        // "Running" becoming "trail running" is not clearly a replacement, so it is learned but not asked.
        if (old) life.forget(old.slot);
        if (next && e.update_direction !== 'Delete' && !life.hasLike(next.item)) {
          life.learn(next.slot, topic, next.type, TASTE[next.type].is, next.item, date);
        }
      }
    }
    return life.cases;
  });
  const shuffled = [...new Map(all.map((c) => [c.key, c])).values()].sort((a, b) => hash(a.key) - hash(b.key));
  const left = { ...MIX };
  return shuffled.filter((c) => left[c.kind]-- > 0);
}
