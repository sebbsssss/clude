import { readFileSync } from 'node:fs';
import type { Item, Saved } from './ask';
import { JUDGE, replyTo } from './ask';
import { hash } from './cases';
import type { Conversation, GoldFact } from './data';
import { rec, spread, str, transcript } from './data';
import type { Question } from './prompts';
import { parseJson, readFacts } from './prompts';

// ============================================================
// How well were the facts in a conversation caught?
//
// HaluMem's own two scoring prompts, read from its checkout as they are, and
// its own rules for adding up the scores (eval/evaluation.py):
//   caught   a real fact the judge finds complete in what the model wrote down (2 of 2)
//   correct  how much of what the model wrote down the conversation supports
//   resisted a false claim by the assistant that did not end up in memory
// ============================================================

export interface JudgePrompts {
  integrity: string;
  accuracy: string;
}

export function judgePrompts(halumemDir: string): JudgePrompts {
  const source = readFileSync(`${halumemDir}/eval/eval_tools.py`, 'utf8');
  const find = (name: string): string => {
    const found = new RegExp(`^EVALUATION_PROMPT_FOR_${name} = """([\\s\\S]*?)"""`, 'm').exec(source)?.[1];
    if (!found) throw new Error(`HaluMem's ${name} prompt is not where it was. Has its eval_tools.py changed?`);
    return found;
  };
  return { integrity: find('MEMORY_INTEGRITY'), accuracy: find('MEMORY_ACCURACY') };
}

/** Python's str.format, as far as these prompts use it. */
export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{|\}\}|\{(\w+)\}/g, (found, name: string) => (found === '{{' ? '{' : found === '}}' ? '}' : values[name]));
}

const ask = (prompt: string): Question => ({ messages: [{ role: 'user', content: prompt }], schema: {} });

/** Is this true fact, or this false claim, in what the model wrote down? */
const caughtItem = (p: JudgePrompts, c: Conversation, facts: string[], i: number): Item => ({
  key: `${c.key}|gold|${i}`,
  questions: [ask(fill(p.integrity, { memories: facts.join('\n'), expected_memory_point: c.gold[i].text }))],
});
/** Does the conversation support this fact the model wrote down? */
function correctItem(p: JudgePrompts, c: Conversation, fact: string): Item {
  const golden_memories = c.gold.filter((g) => !g.decoy).map((g) => g.text).join('\n');
  return { key: `${c.key}|fact|${hash(fact)}`, questions: [ask(fill(p.accuracy, { dialogue: transcript(c), golden_memories, candidate_memory: fact }))] };
}

/** Everything the judge has to look at for one conversation. `check` caps how many written-down facts are checked. */
export function judgeItems(p: JudgePrompts, c: Conversation, facts: string[], check: number): Item[] {
  if (!facts.length) return []; // nothing written down: nothing caught, nothing false let in
  return [...c.gold.map((_, i) => caughtItem(p, c, facts, i)), ...spread(facts, check).map((f) => correctItem(p, c, f))];
}

/** Counts for one conversation, ready to add up. */
export interface Tally {
  group: string;
  caught: number;
  facts: number;
  resisted: number;
  decoys: number;
  correct: number;
  checked: number;
  unreadable: number;
}

/** null while the judge has not read what this model has written down now for this conversation. */
export function tally(p: JudgePrompts, c: Conversation, facts: string[], judged: Map<string, Saved>): Tally | null {
  let unreadable = 0;
  const read = (item: Item, field: string): number | null => {
    const saved = replyTo(judged, JUDGE, item);
    if (!saved) return null;
    const said = rec(parseJson(saved.replies[0] ?? ''))[field];
    const score = Number(typeof said === 'number' ? said : str(said) || NaN);
    if (Number.isNaN(score)) unreadable++;
    return score || 0;
  };
  const gold = c.gold.map((g, i) => ({ decoy: g.decoy, score: facts.length ? read(caughtItem(p, c, facts, i), 'score') : 0 }));
  if (gold.some((g) => g.score === null)) return null;
  const checked = facts.flatMap((f) => read(correctItem(p, c, f), 'accuracy_score') ?? []);
  return {
    group: c.user,
    caught: gold.filter((g) => !g.decoy && g.score === 2).length,
    facts: gold.filter((g) => !g.decoy).length,
    resisted: gold.filter((g) => g.decoy && g.score === 0).length,
    decoys: gold.filter((g) => g.decoy).length,
    correct: checked.reduce((sum, s) => sum + s / 2, 0),
    checked: checked.length,
    unreadable,
  };
}

// ── Your own conversations have no answer key, so the judge writes one ──

const REFERENCE = `Below is a conversation, and notes that several note-takers made about the user, in no particular order.
Write the full list of lasting facts about the user that the conversation supports.
- Merge notes that say the same thing into one.
- Drop anything the conversation does not support, anything only the assistant claimed, and anything that will not matter after today.
- Add any lasting fact that every note-taker missed.
- One fact per entry, each understandable on its own.
Reply with one JSON block and nothing else:
\`\`\`json
{"memories":[{"content":"..."}]}
\`\`\``;

/** One question per conversation. The notes are shuffled, so the judge cannot tell whose is whose. */
export function referenceItem(c: Conversation, notes: string[]): Item {
  const shuffled = [...new Set(notes)].sort((a, b) => hash(a) - hash(b));
  return { key: c.key, questions: [ask(`${REFERENCE}\n\nCONVERSATION\n${transcript(c)}\n\nNOTES\n${shuffled.map((n) => `- ${n}`).join('\n')}`)] };
}
/** null when the judge did not write a usable key: better to leave the conversation out than to call it empty. */
export function referenceFacts(saved: Saved | undefined): GoldFact[] | null {
  const { facts, broken } = readFacts(saved?.replies[0] ?? '');
  return broken ? null : facts.map((text) => ({ text, decoy: false, importance: 1 }));
}
