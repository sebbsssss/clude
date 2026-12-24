import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Item, Model, Saved } from './ask';
import { JUDGE, MODELS, Stop, askAll, checkReady, load, replyTo, unasked } from './ask';
import type { UpdateCase } from './cases';
import { buildCases, grade } from './cases';
import type { Conversation } from './data';
import { loadConversations, pieces, spread } from './data';
import type { Given } from './own';
import { fetchOwn, ownCases, settle } from './own';
import type { Style } from './prompts';
import { nativeStyle, parseJson, readFacts, shared } from './prompts';
import type { CaptureResult, UpdateResult } from './report';
import { captureTable, count, updateTable, verdict } from './report';
import type { Tally } from './score';
import { judgeItems, judgePrompts, referenceFacts, referenceItem, tally } from './score';

const HELP = `Which model should do Clude's remembering? See README.md beside this file.

  npx tsx cludemem/eval/head-to-head/run.ts <step> [halumem|own] [options]

  fetch            save your own conversations here (needs CLUDE_API_KEY)
  capture <set>    each model writes down the facts in every conversation
  update  <set>    each model decides whether a new fact replaces an old one
  judge   <set>    GPT-4o scores what was caught. Shows the price; add --yes to spend it
  report           put everything finished so far into work/report.md

  --only ours,gemma   just these models: ${MODELS.map((m) => m.id).join(', ')}
  --try               two conversations and five questions each, to see that it all works
  --n 100             how many HaluMem conversations (fetch: how many of yours)
  --check 5           how many written-down facts per conversation the judge checks; 0 for all
  --parallel 4        questions in flight at once
  --name Ada          what the models should call you in your own conversations`;

const [step = '', ...rest] = process.argv.slice(2);
const flag = (name: string): boolean => rest.includes(`--${name}`);
const option = (name: string, usual: string): string => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? (rest[i + 1] ?? usual) : usual;
};
const number = (name: string, usual: number): number => {
  const n = Number(option(name, String(usual)));
  if (!Number.isInteger(n) || n < 0) throw new Stop(`--${name} needs a whole number.`);
  return n;
};

type SetName = 'halumem' | 'own';
const WORK = process.env.WORK_DIR ?? fileURLToPath(new URL('./work', import.meta.url));
const HALUMEM = `${WORK}/halumem/data/stage5_2_token_calculation.jsonl`;
const OWN = `${WORK}/own/conversations.jsonl`;
const TO_SETTLE = `${WORK}/own/to-settle.csv`;
const results = (set: SetName, name: string): string => `${WORK}/results/${set}/${name}.jsonl`;

/** Every model reads the same pieces: whole exchanges, about the 1,024 tokens MemReader's makers use. */
const PIECE = 4000;
const OWN_QUESTIONS = 120;

// ── Who takes part, and what they are asked ─────────────────

interface Entry {
  id: string;
  label: string;
  model: Model;
  style: Style;
}
function lineup(chosen = option('only', '')): Entry[] {
  const only = chosen.split(',').filter(Boolean);
  const unknown = only.filter((id) => !MODELS.some((m) => m.id === id));
  if (unknown.length) throw new Stop(`No model called ${unknown.join(', ')}. There are: ${MODELS.map((m) => m.id).join(', ')}.`);
  return MODELS.filter((m) => !only.length || only.includes(m.id)).flatMap((model) => {
    const native = model.native ? nativeStyle(model.native, `${WORK}/memos`) : null;
    if (model.native && !native) console.log(`${model.label} is only asked the shared way: its own prompt needs MemOS in ${WORK}/memos.`);
    const plain = { id: model.id, label: native ? `${model.label} (shared question)` : model.label, model, style: shared };
    return native ? [{ id: `${model.id}-native`, label: `${model.label} (its own format)`, model, style: native }, plain] : [plain];
  });
}

function conversationsIn(set: SetName): Conversation[] {
  const file = set === 'halumem' ? HALUMEM : OWN;
  if (existsSync(file)) return loadConversations(file);
  throw new Stop(set === 'halumem' ? `HaluMem is not in ${WORK}/halumem. README.md says how to get it.` : 'Run the fetch step first to get your own conversations.');
}
const caughtIn = (saved: Saved | undefined): string[] => [...new Set((saved?.replies ?? []).flatMap((r) => readFacts(r).facts))];

function questionsIn(set: SetName): UpdateCase[] {
  if (set === 'halumem') return buildCases(HALUMEM);
  const haiku = load(results(set, 'capture.haiku'));
  if (!haiku.size) throw new Stop('Run "capture own" with haiku first: these questions are made from the facts it caught.');
  return ownCases(conversationsIn(set), (key) => caughtIn(haiku.get(key)), OWN_QUESTIONS);
}

const captureItems = (e: Entry, list: Conversation[]): Item[] =>
  list.map((c) => ({ key: c.key, questions: pieces(c.turns, PIECE).flatMap((p) => e.style.capture(c.name, p) ?? []) }));
const updateItems = (e: Entry, list: UpdateCase[]): Item[] => list.flatMap((c) => (e.style.decide ? [{ key: c.key, questions: e.style.decide(c).questions }] : []));

// ── The steps ───────────────────────────────────────────────

async function ask(job: 'capture' | 'update', set: SetName): Promise<void> {
  const entries = lineup();
  await checkReady([...entries.map((e) => e.model), ...(flag('try') && process.env.OPENROUTER_API_KEY ? [JUDGE] : [])]);
  const items = ((): ((e: Entry) => Item[]) => {
    if (job === 'update') {
      const list = flag('try') ? questionsIn(set).slice(0, 5) : questionsIn(set);
      return (e) => updateItems(e, list);
    }
    const sample = spread(conversationsIn(set), set === 'halumem' ? number('n', 100) : 0);
    const list = flag('try') ? sample.slice(0, 2) : sample;
    return (e) => captureItems(e, list);
  })();
  const caught = new Map<string, number>();
  for (const e of entries) {
    const list = items(e);
    if (!list.length) continue;
    console.log(`${e.label}: ${list.length.toLocaleString('en-US')} ${job === 'capture' ? 'conversations' : 'questions'}`);
    const saved = await askAll(results(set, `${job}.${e.id}`), e.model, list, number('parallel', 4));
    if (!flag('try')) continue;
    const replies = list.flatMap((i) => saved.get(i.key)?.replies ?? []);
    const unreadable = replies.filter((r) => parseJson(r) === undefined);
    const example = (unreadable[0] ?? replies[0] ?? '').replace(/\s+/g, ' ').slice(0, 300);
    console.log(`  ${replies.length - unreadable.length} of ${replies.length} replies can be read. ${unreadable.length ? 'One that cannot' : 'For example'}: ${example || '(empty)'}`);
    caught.set(e.model.label, (caught.get(e.model.label) ?? 0) + list.flatMap((i) => caughtIn(saved.get(i.key))).length);
  }
  const silent = [...caught].filter(([, n]) => !n).map(([label]) => label);
  if (job === 'capture' && silent.length) throw new Stop(`${silent.join(' and ')} wrote down nothing at all. Check the setup before the long run.`);
}

interface Run {
  e: Entry;
  saved: Map<string, Saved>;
}
/** What each model has answered so far, to the questions as they are now. */
function answered(set: SetName, job: 'capture' | 'update', entries = lineup()): Run[] {
  const everything = entries.map((e) => ({ e, saved: load(results(set, `${job}.${e.id}`)) })).filter((x) => x.saved.size);
  if (!everything.length) return [];
  const asked = <T extends { key: string }>(all: T[], saved: Map<string, Saved>): T[] => all.filter((x) => saved.has(x.key));
  const [conversations, questions] = job === 'capture' ? [conversationsIn(set), []] : [[], questionsIn(set)];
  const runs = everything.flatMap(({ e, saved }): Run[] => {
    const items = [...captureItems(e, asked(conversations, saved)), ...updateItems(e, asked(questions, saved))];
    const now = new Map(items.flatMap((i): [string, Saved][] => { const s = replyTo(saved, e.model, i); return s ? [[i.key, s]] : []; }));
    if (now.size < saved.size) console.log(`${e.label}: left out ${saved.size - now.size} saved replies (${job}, ${set}). The question, the settings or the model's name has changed since.`);
    return now.size ? [{ e, saved: now }] : [];
  });
  const most = Math.max(0, ...runs.map((r) => r.saved.size));
  for (const { e, saved } of runs) {
    if (saved.size < most) console.log(`${e.label} has finished ${saved.size} of ${most} (${job}, ${set}). Only what every model has finished is counted.`);
  }
  return runs;
}

/**
 * Whose answers count, and whose get a row. Nobody has the answers to your own conversations: they come from
 * comparing the models. So everyone has to be in first, and --only never shortens that comparison.
 */
function contenders(set: SetName, job: 'capture' | 'update'): { everyone: Run[]; shown: Run[] } {
  const chosen = lineup();
  const everyone = answered(set, job, set === 'own' ? lineup('') : chosen);
  const shown = everyone.filter((r) => chosen.some((e) => e.id === r.e.id));
  if (set === 'halumem') return { everyone, shown };
  const models = new Set(everyone.map((r) => r.e.model.label));
  const missing = [...new Set(chosen.map((e) => e.model.label))].filter((label) => !models.has(label));
  if (models.size > 1 && !missing.length) return { everyone, shown };
  console.log(`Your own conversations are scored by comparing the models. That waits for ${missing.join(', ') || 'a second model'} (${job}).`);
  return { everyone: [], shown: [] };
}

const readByAll = (set: SetName, runs: { saved: Map<string, Saved> }[]): Conversation[] =>
  conversationsIn(set).filter((c) => runs.every((r) => r.saved.has(c.key)));

/** HaluMem comes with its answers. Your own conversations get theirs from the judge. */
function withAnswers(set: SetName, list: Conversation[]): Conversation[] {
  if (set === 'halumem') return list;
  const reference = load(results(set, 'reference'));
  return list.flatMap((c) => {
    const gold = referenceFacts(reference.get(c.key));
    return gold ? [{ ...c, gold }] : [];
  });
}

async function judge(set: SetName): Promise<void> {
  const { everyone, shown: runs } = contenders(set, 'capture');
  if (!runs.length) {
    if (set === 'halumem') throw new Stop('Nothing to score yet. Run "capture halumem" first.');
    return; // said why already
  }
  await checkReady([JUDGE]);
  const pay = async (what: string, jobs: { file: string; items: Item[] }[]): Promise<boolean> => {
    const due = jobs.flatMap((j) => unasked(load(j.file), JUDGE, j.items));
    const tokens = due.flatMap((i) => i.questions).reduce((n, q) => n + q.messages[0].content.length / 4, 0);
    const dollars = (tokens * (JUDGE.price?.in ?? 0) + due.length * 150 * (JUDGE.price?.out ?? 0)) / 1e6;
    if (due.length) console.log(`${what}: ${due.length.toLocaleString('en-US')} questions for ${JUDGE.label}, at most about $${dollars.toFixed(2)}`);
    if (due.length && !flag('yes')) {
      console.log('Nothing spent. Add --yes to go ahead.');
      return false;
    }
    for (const j of jobs) await askAll(j.file, JUDGE, j.items, number('parallel', 4));
    return true;
  };
  if (set === 'own') {
    const items = readByAll(set, runs).map((c) => referenceItem(c, everyone.flatMap((r) => caughtIn(r.saved.get(c.key)))));
    if (!(await pay('Writing the answer key', [{ file: results(set, 'reference'), items }]))) return;
  }
  const prompts = judgePrompts(`${WORK}/halumem`);
  const list = withAnswers(set, readByAll(set, runs));
  await pay('Scoring', runs.map((r) => ({
    file: results(set, `judge.${r.e.id}`),
    items: list.flatMap((c) => judgeItems(prompts, c, caughtIn(r.saved.get(c.key)), number('check', 5))),
  })));
}

const sum = (list: Saved[], of: (s: Saved) => number): number => list.reduce((n, s) => n + of(s), 0);
function effort(model: Model, list: Saved[]): { seconds: number; dollars: number | null } {
  const { price } = model;
  return {
    seconds: sum(list, (s) => s.seconds),
    dollars: price ? (sum(list, (s) => s.tokensIn) * price.in + sum(list, (s) => s.tokensOut) * price.out) / 1e6 : null,
  };
}

function captureResults(set: SetName): { rows: CaptureResult[]; conversations: number; facts: number } {
  const every = answered(set, 'capture').map((r) => ({ ...r, judged: load(results(set, `judge.${r.e.id}`)) }));
  // Before the judge has been asked anything, there is nothing to show.
  if (!every.some((r) => r.judged.size)) return { rows: [], conversations: 0, facts: 0 };
  const prompts = judgePrompts(`${WORK}/halumem`);
  const score = (r: (typeof every)[number], c: Conversation): Tally | null => tally(prompts, c, caughtIn(r.saved.get(c.key)), r.judged);
  const runs = every.filter((r) => withAnswers(set, readByAll(set, [r])).some((c) => score(r, c)));
  for (const r of every) if (!runs.includes(r)) console.log(`${r.e.label}: facts not scored yet.`);
  const scored = withAnswers(set, readByAll(set, runs)).flatMap((c): { c: Conversation; tallies: Tally[] }[] => {
    const tallies = runs.flatMap((r) => score(r, c) ?? []);
    return tallies.length === runs.length && runs.length ? [{ c, tallies }] : [];
  });
  const facts = scored.reduce((n, s) => n + (s.tallies[0]?.facts ?? 0), 0);
  if (!facts) return { rows: [], conversations: 0, facts };
  const rows = runs.map(({ e, saved }, i): CaptureResult => {
    const mine = scored.map((s) => s.tallies[i]);
    const used = scored.flatMap(({ c }) => saved.get(c.key) ?? []);
    const replies = used.flatMap((s) => s.replies);
    const { seconds, dollars } = effort(e.model, used);
    const share = (hit: (t: Tally) => number, of: (t: Tally) => number): CaptureResult['caught'] => count(mine.map((t) => ({ group: t.group, hit: hit(t), of: of(t) })));
    const unreadable = mine.reduce((n, t) => n + t.unreadable, 0);
    if (unreadable) console.log(`${e.label}: ${unreadable} of the judge's replies could not be read and count as not caught.`);
    return {
      model: e.model.id,
      label: e.label,
      caught: share((t) => t.caught, (t) => t.facts),
      correct: share((t) => t.correct, (t) => t.checked),
      resisted: share((t) => t.resisted, (t) => t.decoys),
      brokenShare: replies.filter((r) => readFacts(r).broken).length / Math.max(1, replies.length),
      seconds: seconds / Math.max(1, replies.length),
      dollars,
    };
  });
  return { rows, conversations: scored.length, facts };
}

function updateResults(set: SetName): { rows: UpdateResult[]; questions: number; open: number } {
  const { everyone: runs, shown } = contenders(set, 'update');
  if (!runs.length) return { rows: [], questions: 0, open: 0 };
  const every = questionsIn(set).filter((c) => runs.every((r) => r.saved.has(c.key)));
  const read = runs.map(({ e, saved }) => ({
    e,
    label: e.label,
    used: every.flatMap((c) => saved.get(c.key) ?? []),
    of: new Map(every.map((c): [string, Given] => [c.key, e.style.decide?.(c).read(saved.get(c.key)?.replies ?? []) ?? { op: 'add', target: null, broken: true }])),
  }));
  const { cases, open } = set === 'own' ? settle(TO_SETTLE, every, read.map(({ e, label, of }) => ({ label, model: e.model.id, of }))) : { cases: every, open: 0 };
  if (!cases.length) return { rows: [], questions: 0, open };
  const rows = read.filter(({ e }) => shown.some((r) => r.e.id === e.id)).map(({ e, label, used, of }): UpdateResult => {
    const { seconds, dollars } = effort(e.model, used);
    const grades = cases.flatMap((c) => {
      const given = of.get(c.key);
      return c.answer && given ? [{ group: c.group, change: c.answer.op === 'update', grade: grade(c.answer, given) }] : [];
    });
    const broken = [...of.values()].filter((d) => d.broken).length;
    return { model: e.model.id, label, grades, brokenShare: broken / Math.max(1, of.size), seconds: seconds / Math.max(1, used.length), dollars };
  });
  return { rows, questions: cases.length, open };
}

function report(): void {
  const out = ['# Which model should do Clude\'s remembering?'];
  for (const set of ['halumem', 'own'] as const) {
    if (set === 'own' && !existsSync(OWN)) continue;
    const capture = captureResults(set);
    const update = updateResults(set);
    if (!capture.rows.length && !update.rows.length && !update.open) continue;
    out.push(`## ${set === 'halumem' ? 'On HaluMem' : 'On your own conversations'}`);
    if (capture.rows.length) out.push('### Catching every fact', `${capture.facts.toLocaleString('en-US')} facts in ${capture.conversations} conversations, scored by ${JUDGE.label} with HaluMem's own prompts.`, captureTable(capture.rows));
    if (update.rows.length) out.push('### Knowing when a new fact replaces an old one', `${update.questions.toLocaleString('en-US')} questions with a known right answer.`, updateTable(update.rows));
    if (update.open) out.push(`${update.open} more questions are waiting for you: the models disagree on them. Fill in the last column of ${TO_SETTLE} and run the report again.`);
    const says = verdict(capture.rows, update.rows, set === 'halumem');
    if (says.length) out.push('### What this says', ...says);
  }
  if (out.length === 1) throw new Stop('Nothing finished yet.');
  mkdirSync(WORK, { recursive: true });
  writeFileSync(`${WORK}/report.md`, `${out.join('\n\n')}\n`);
  console.log(`${out.join('\n\n')}\n\nSaved to ${WORK}/report.md`);
}

async function main(): Promise<void> {
  const set = rest[0];
  if (step === 'report') return report();
  if (step === 'fetch') {
    const saved = await fetchOwn(OWN, option('name', 'the user'), number('n', 60));
    return console.log(`${saved} of your conversations saved to ${OWN}. The next steps send them to OpenRouter, for ${MODELS.filter((m) => m.hosted).map((m) => m.label).join(' and ')} and for the judge.`);
  }
  if ((set !== 'halumem' && set !== 'own') || !['capture', 'update', 'judge'].includes(step)) {
    if (step) process.exitCode = 1;
    return console.log(HELP);
  }
  await (step === 'judge' ? judge(set) : ask(step === 'capture' ? 'capture' : 'update', set));
}

main().catch((e: unknown) => {
  console.error(e instanceof Stop ? e.message : e);
  process.exitCode = 1;
});
