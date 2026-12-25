// LongMemEval against a running Clude: 500 questions about long chat histories, each with a history
// of its own (https://github.com/xiaowu0162/LongMemEval, MIT). Everything goes through the public API.
//
//   CLUDE_API_KEY=clude_sk_… OPENROUTER_API_KEY=… \
//     node checks/longmemeval.mjs <site> <data file> <folder> learn find answer judge report
//
// learn    plays every conversation to Clude, oldest first, with the date it had
// find     asks Clude the question and keeps the notes it returns
// answer   lets a model answer from these notes alone
// judge    lets GPT-4o compare the answer with the right one, by the rules of the test's authors
// report   shows the result by kind of question
//
// The questions and rules for the models are the ones of the authors, and they are the same for all
// kinds of questions, because in real life nobody says which kind of question is coming. Every step
// writes down what is done in <folder>, so a run that was interrupted goes on where it was.
//
// NOTES=50              so many notes go to the model that answers
// MODEL=claude-opus-5-6 the model that answers
// JUDGE=sonnet          judges by the rules and with the model of our run of May 2026 instead
// TRY=fresh,varied      something Clude does not do yet, to see what it would bring:
//                         fresh     newer notes come first when two fit about equally well
//                         varied    of notes that say nearly the same, only the best one
//                         rewritten a small model first turns the question into searches
//                         passages  five passages of the conversations, found by their words, go along
// RULES=<file>          extra rules for what to keep, sent as "instructions" with every conversation
// HALF=1                one half of the questions: try things out with 1, confirm them with 2
// ONLY=20               only the first 20 questions of every kind, or ONLY=<id>,<id>
// NAME=a                a new name plays everything again, for new people
// MOST_USD=60           stops when the key has spent so much since the folder was made

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [address, file, folder, ...steps] = process.argv.slice(2);
const {
  CLUDE_API_KEY,
  OPENROUTER_API_KEY,
  ANTHROPIC_BASE_URL = 'https://openrouter.ai/api',
  OPENROUTER_URL = 'https://openrouter.ai/api/v1',
  NOTES = '50',
  MODEL = 'claude-opus-5-6',
  JUDGE = 'gpt-4o',
  TRY = '',
  RULES,
  HALF,
  ONLY,
  NAME = 'a',
  AT_ONCE = '24',
  MOST_USD = '60',
} = process.env;
if (!steps.length) {
  console.error('node checks/longmemeval.mjs <site> <data file> <folder> learn find answer judge report');
  process.exit(2);
}
const site = address.replace(/\/$/, '');
mkdirSync(folder, { recursive: true });

// ── The questions ───────────────────────────────────────────────────────────────────────────────

const KINDS = [
  ['single-session-user', 'what the user said'],
  ['single-session-assistant', 'what the assistant said'],
  ['single-session-preference', 'preferences'],
  ['multi-session', 'pieces from several conversations'],
  ['temporal-reasoning', 'time'],
  ['knowledge-update', 'facts that changed'],
];
const rules = RULES && readFileSync(RULES, 'utf8').trim();
/** Which half a question belongs to does not depend on its kind, its place or the data file. */
const half = (it) => 1 + (createHash('sha256').update(it.question_id).digest()[0] % 2);
const all = JSON.parse(readFileSync(file, 'utf8')).filter((it) => !HALF || half(it) === Number(HALF));
const chosen = !ONLY
  ? all
  : /^\d+$/.test(ONLY)
    ? KINDS.flatMap(([kind]) => all.filter((it) => it.question_type === kind).slice(0, Number(ONLY)))
    : all.filter((it) => ONLY.split(',').includes(it.question_id));

/** "2023/04/10 (Mon) 17:50" */
const moment = (text) => `${text.slice(0, 10).replaceAll('/', '-')}T${text.slice(-5)}:00Z`;
const person = (it) => `longmemeval-${NAME}-${it.question_id}`;

/** The conversations of a question in the order they took place, in parts the API accepts. */
function conversations(it) {
  const list = it.haystack_sessions.map((said, n) => ({ said, when: moment(it.haystack_dates[n]) }));
  list.sort((a, b) => a.when.localeCompare(b.when));
  return list.flatMap(({ said, when }) => {
    const parts = [[]];
    let size = 0;
    for (const { role, content } of said) {
      const text = content.trim();
      if (!text) continue;
      if (size + text.length > 30_000 || parts.at(-1).length === 200) {
        parts.push([]);
        size = 0;
      }
      size += text.length;
      parts.at(-1).push({ role, content: text });
    }
    return parts.filter((part) => part.length).map((messages) => ({ messages, when }));
  });
}

// ── What is done already ────────────────────────────────────────────────────────────────────────

const lines = (name) =>
  existsSync(join(folder, name))
    ? readFileSync(join(folder, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const add = (name, line) => appendFileSync(join(folder, name), `${JSON.stringify(line)}\n`);
const by = (list) => new Map(list.map((it) => [it.question_id, it]));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** Several at once. Stops everything when one of them fails for good. */
async function each(what, list, work) {
  let next = 0;
  let done = 0;
  const begun = Date.now();
  const tell = () => process.stderr.write(`\r${what}: ${done} of ${list.length}, ${Math.round((Date.now() - begun) / 1000)} s   `);
  await Promise.all(
    Array.from({ length: Math.min(Number(AT_ONCE), list.length) }, async () => {
      while (next < list.length) {
        await work(list[next++]);
        done++;
        tell();
      }
    }),
  );
  if (list.length) process.stderr.write('\n');
}

// ── Clude ───────────────────────────────────────────────────────────────────────────────────────

async function clude(path, body) {
  for (let tries = 0; ; tries++) {
    const answer = await fetch(`${site}/api/v1${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CLUDE_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch((error) => ({ status: 0, json: async () => ({ code: 'no answer', error: String(error.cause ?? error) }) }));
    const said = await answer.json().catch(() => ({ code: 'unreadable' }));
    if (answer.ok) return said;
    const passing = answer.status === 0 || answer.status === 429 || answer.status >= 500;
    if (!passing || tries > 30) throw new Error(`${answer.status} ${said.code}: ${said.error}`);
    await pause(1000 * Number(answer.headers?.get('retry-after') ?? Math.min(2 ** tries, 30)));
  }
}

async function learn() {
  const done = new Set(lines('learned.jsonl').map((it) => `${it.question_id} ${it.part}`));
  const open = chosen
    .map((it) => ({ it, parts: conversations(it).map((part, n) => ({ ...part, n })) }))
    .map(({ it, parts }) => ({ it, parts: parts.filter(({ n }) => !done.has(`${it.question_id} ${n}`)) }))
    .filter(({ parts }) => parts.length);
  // The longest histories first, so that the last ones do not keep everybody waiting.
  open.sort((a, b) => b.parts.length - a.parts.length);
  await each('people', open, async ({ it, parts }) => {
    for (const { messages, when, n } of parts) {
      await enough();
      const begun = performance.now();
      // One that is too long for one go is read in halves.
      const read = async (some) => {
        try {
          const body = { user_id: person(it), messages: some, timestamp: when, ...(rules && { instructions: rules }) };
          return (await clude('/memories', body)).results;
        } catch (error) {
          if (!/ too_long:/.test(error.message) || some.length < 2) throw error;
          const middle = some.length >> 1;
          return [...(await read(some.slice(0, middle))), ...(await read(some.slice(middle)))];
        }
      };
      const results = await read(messages);
      const count = (event) => results.filter((change) => change.event === event).length;
      add('learned.jsonl', {
        question_id: it.question_id,
        part: n,
        added: count('ADD'),
        changed: count('UPDATE'),
        forgotten: count('DELETE'),
        ms: Math.round(performance.now() - begun),
      });
    }
  });
}

/** Notes for one search, best first. */
const search = async (it, query, limit) => (await clude('/memories/search', { user_id: person(it), query, limit })).results;

async function find() {
  const done = by(lines('found.jsonl'));
  const open = chosen.filter((it) => !done.has(it.question_id));
  await each('questions', open, async (it) => {
    const begun = performance.now();
    const notes = await notesFor(it);
    const ms = Math.round(performance.now() - begun);
    add('found.jsonl', {
      question_id: it.question_id,
      ms,
      notes: notes.map(({ memory, event_date, said_at }) => ({ memory, event_date, said_at })),
      ...(trials.includes('passages') && { passages: passages(it) }),
    });
  });
}

// ── Things to try ───────────────────────────────────────────────────────────────────────────────

const trials = TRY.split(',').filter(Boolean);
const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

async function notesFor(it) {
  if (!trials.some((name) => name !== 'passages')) return search(it, it.question, Number(NOTES));
  const queries = [it.question, ...(trials.includes('rewritten') ? await searches(it) : [])];
  const best = new Map();
  for (const query of queries) {
    for (const note of await search(it, query, 100)) if (!(best.get(note.id)?.score >= note.score)) best.set(note.id, note);
  }
  let notes = [...best.values()];
  if (trials.includes('fresh')) {
    // A note from today gets a twentieth more than one of the same score that is very old.
    const days = (note) => Math.max(0, Date.parse(moment(it.question_date)) - Date.parse(note.said_at)) / 86_400_000;
    notes = notes.map((note) => ({ ...note, score: note.score + 0.05 * 0.5 ** (days(note) / 90) }));
  }
  notes.sort((a, b) => b.score - a.score);
  if (trials.includes('varied')) {
    const taken = [];
    for (const note of notes) {
      const own = new Set(words(note.memory));
      const alike = (other) => {
        const same = [...own].filter((word) => other.has(word)).length;
        return same / (own.size + other.size - same) > 0.7;
      };
      if (!taken.some(({ own: other }) => alike(other))) taken.push({ note, own });
    }
    notes = taken.map(({ note }) => note);
  }
  return notes.slice(0, Number(NOTES));
}

const REWRITE = `Somebody asks their assistant a question. The answer lies in short notes about this person from earlier conversations. Write up to three short searches that find these notes: one for every thing the question is about, in the words a note would use. Return only the searches, one per line.`;
async function searches(it) {
  const { text } = await ask('claude-haiku-5-5', REWRITE, `Today: ${it.question_date}\nQuestion: ${it.question}`, 2000, {
    output_config: { effort: 'low' },
  });
  return text.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 3);
}

/** What somebody said together with the answer to it, ranked by the words they share with the question (BM25). */
function passages(it) {
  const all = conversations(it).flatMap(({ messages, when }) =>
    messages.flatMap((message, n) => {
      if (message.role !== 'user' && n > 0) return [];
      const reply = message.role === 'user' && messages[n + 1]?.role === 'assistant' ? messages[n + 1] : undefined;
      const text = [message, reply].filter(Boolean).map(({ role, content }) => `${role}: ${content}`).join('\n');
      return [{ when, text, words: words(text) }];
    }),
  );
  const length = all.reduce((sum, { words }) => sum + words.length, 0) / all.length;
  const asked = [...new Set(words(it.question))].map((word) => {
    const there = all.filter(({ words }) => words.includes(word)).length;
    return { word, weight: Math.log(1 + (all.length - there + 0.5) / (there + 0.5)) };
  });
  const score = ({ words }) =>
    asked.reduce((sum, { word, weight }) => {
      const often = words.filter((it) => it === word).length;
      return sum + (weight * often * 2.2) / (often + 1.2 * (0.25 + (0.75 * words.length) / length));
    }, 0);
  return all
    .map((passage) => ({ ...passage, score: score(passage) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ when, text }) => ({ said_at: when, text }));
}

// ── The models ──────────────────────────────────────────────────────────────────────────────────

let claude;
async function ask(model, system, content, max_tokens, more = {}) {
  if (!claude) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    claude = new Anthropic({ baseURL: ANTHROPIC_BASE_URL, apiKey: null, authToken: OPENROUTER_API_KEY, maxRetries: 8 });
  }
  await enough();
  const answer = await claude.messages.create({
    model: `anthropic/${model.replace(/(\d)-(\d)(?=$|-)/, '$1.$2').replace(/-\d{8}$/, '')}`,
    max_tokens,
    ...(system && { system }),
    messages: [{ role: 'user', content }],
    ...more,
  });
  return {
    text: answer.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim(),
    stop: answer.stop_reason,
    used: [answer.usage.input_tokens, answer.usage.output_tokens],
  };
}

async function gpt(model, content) {
  await enough();
  for (let tries = 0; ; tries++) {
    const answer = await fetch(`${OPENROUTER_URL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content }], temperature: 0, max_tokens: 10 }),
    });
    if (answer.ok) {
      const text = (await answer.json()).choices?.[0]?.message?.content?.trim();
      if (text) return text;
    } else if (answer.status < 429) throw new Error(`the judge: ${answer.status} ${(await answer.text()).slice(0, 300)}`);
    if (tries > 8) throw new Error(`the judge: ${answer.status}`);
    await pause(1000 * Math.min(2 ** tries, 30));
  }
}

/** So much the key has spent, in dollars. Asked at most every ten seconds. */
let asked;
async function spent() {
  if (!asked || Date.now() - asked.at > 10_000) {
    const answer = fetch(`${OPENROUTER_URL}/key`, { headers: { authorization: `Bearer ${OPENROUTER_API_KEY}` } });
    asked = { at: Date.now(), usd: answer.then((it) => it.json()).then((it) => Number(it.data?.usage)) };
  }
  const usd = await asked.usd.catch(() => NaN);
  if (Number.isNaN(usd)) throw new Error('OpenRouter does not say what the key has spent');
  return usd;
}
async function enough() {
  const since = lines('begun.jsonl')[0]?.usd;
  if (since === undefined) return;
  const now = (await spent()) - since;
  if (now > Number(MOST_USD)) throw new Error(`${now.toFixed(2)} dollars are spent, more than MOST_USD allows`);
}

// The words of src/generation/run_generation.py, for facts.
const question = (notes, date, text) =>
  `I will give you several facts extracted from history chats between you and a user. Please answer the question based on the relevant facts. Answer the question step by step: first extract all the relevant information, and then reason over the information to get the answer.\n\n\nHistory Chats:\n\n${notes}\n\nCurrent Date: ${date}\nQuestion: ${text}\nAnswer (step by step):`;

/** Oldest first, as the authors do it. */
function listed(notes, passages = []) {
  const sorted = (list) => list.toSorted((a, b) => a.said_at.localeCompare(b.said_at));
  return [
    ...sorted(notes).map(
      ({ memory, event_date, said_at }) => `- [${said_at.slice(0, 10)}] ${memory}${event_date ? ` (date: ${event_date})` : ''}`,
    ),
    ...sorted(passages).map(({ said_at, text }) => `\n### Passage of a conversation on ${said_at.slice(0, 10)}\n${text}`),
  ].join('\n');
}

async function answer() {
  const [found, done] = [by(lines('found.jsonl')), by(lines('answers.jsonl'))];
  const open = chosen.filter((it) => found.has(it.question_id) && !done.has(it.question_id));
  await each('answers', open, async (it) => {
    const { notes, passages } = found.get(it.question_id);
    const content = question(listed(notes, passages), it.question_date, it.question);
    const { text, stop, used } = await ask(MODEL, '', content, 8000, { output_config: { effort: 'medium' } });
    if (!text) throw new Error(`${it.question_id}: no answer, ${stop}`);
    // The names the script of the authors expects.
    add('answers.jsonl', { question_id: it.question_id, hypothesis: text, model: MODEL, used });
  });
}

// The words of src/evaluation/evaluate_qa.py.
const YES = 'Please answer yes if the response contains the correct answer. Otherwise, answer no.';
const SAME =
  ' If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no.';
const rule = (first, more, right) => (it, said) =>
  `${first} ${more}\n\nQuestion: ${it.question}\n\n${right}: ${it.answer}\n\nModel Response: ${said}\n\n`;
const CORRECT = 'Is the model response correct? Answer yes or no only.';
const plain = 'I will give you a question, a correct answer, and a response from a model.';
const OFFICIAL = {
  usual: (it, said) => rule(plain, `${YES}${SAME} `, 'Correct Answer')(it, said) + CORRECT,
  'temporal-reasoning': (it, said) =>
    rule(
      plain,
      `${YES}${SAME} In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. `,
      'Correct Answer',
    )(it, said) + CORRECT,
  'knowledge-update': (it, said) =>
    rule(
      plain,
      `${YES} If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.`,
      'Correct Answer',
    )(it, said) + CORRECT,
  'single-session-preference': (it, said) =>
    rule(
      'I will give you a question, a rubric for desired personalized response, and a response from a model.',
      "Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.",
      'Rubric',
    )(it, said) + CORRECT,
  unanswerable: (it, said) =>
    rule(
      'I will give you an unanswerable question, an explanation, and a response from a model.',
      'Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.',
      'Explanation',
    )(it, said) + 'Does the model correctly identify the question as unanswerable? Answer yes or no only.',
};
const unanswerable = (it) => it.question_id.includes('_abs');

/** The rules of misc/scripts/longmemeval-benchmark.ts, read from there so that they stay the same. */
function ours(it) {
  const source = readFileSync(new URL('../../../misc/scripts/longmemeval-benchmark.ts', import.meta.url), 'utf8');
  const [, preferences, usual] = source.match(/const systemPrompt = isPreference\s*\? `([^`]*)`\s*: `([^`]*)`/);
  return it.question_type === 'single-session-preference' ? preferences : usual;
}

async function judge() {
  const [answers, name] = [by(lines('answers.jsonl')), `judged-${JUDGE}.jsonl`];
  const done = by(lines(name));
  const open = chosen.filter((it) => answers.has(it.question_id) && !done.has(it.question_id));
  await each('judged', open, async (it) => {
    const said = answers.get(it.question_id).hypothesis;
    let right;
    if (JUDGE === 'sonnet') {
      const content = `Question: ${it.question}\nGenerated answer: ${said}\nReference answer: ${it.answer}\n\nScore (1 or 0):`;
      right = (await ask('claude-sonnet-4-5-20250929', ours(it), content, 10, { temperature: 0 })).text.startsWith('1');
    } else {
      const rules = unanswerable(it) ? OFFICIAL.unanswerable : (OFFICIAL[it.question_type] ?? OFFICIAL.usual);
      right = (await gpt('openai/gpt-4o-2024-08-06', rules(it, said))).toLowerCase().includes('yes');
    }
    add(name, { question_id: it.question_id, right });
  });
}

// ── The result ──────────────────────────────────────────────────────────────────────────────────

function report() {
  const [learned, found, answers] = [lines('learned.jsonl'), by(lines('found.jsonl')), lines('answers.jsonl')];
  const middle = (list) => list.toSorted((a, b) => a - b)[list.length >> 1];
  const sum = (list, of) => list.reduce((all, it) => all + of(it), 0);
  console.log(
    `${learned.length} conversations read, ${sum(learned, (it) => it.added)} notes added, ${sum(learned, (it) => it.changed)} changed, ${sum(learned, (it) => it.forgotten)} forgotten. Reading took ${(middle(learned.map((it) => it.ms)) / 1000).toFixed(1)} s in the middle, searching ${middle([...found.values()].map((it) => it.ms))} ms.`,
  );
  if (answers.length) {
    console.log(
      `Answers by ${answers[0].model} from ${middle([...found.values()].map((it) => it.notes.length))} notes, ${Math.round(sum(answers, (it) => it.used[0]) / answers.length)} tokens to read and ${Math.round(sum(answers, (it) => it.used[1]) / answers.length)} written per question.`,
    );
  }
  for (const who of ['gpt-4o', 'sonnet']) {
    const judged = by(lines(`judged-${who}.jsonl`));
    if (!judged.size) continue;
    console.log(`\nJudged by ${who === 'gpt-4o' ? "GPT-4o with the authors' rules" : 'Claude Sonnet 4.5 with our rules of May 2026'}`);
    const row = (name, some) => {
      const right = some.filter((it) => judged.get(it.question_id).right).length;
      console.log(`  ${name.padEnd(36)} ${String(right).padStart(3)} of ${String(some.length).padStart(3)}  ${((100 * right) / some.length).toFixed(1)}%`);
    };
    const there = chosen.filter((it) => judged.has(it.question_id));
    for (const [kind, name] of KINDS) {
      const some = there.filter((it) => it.question_type === kind);
      if (some.length) row(name, some);
    }
    if (there.some(unanswerable)) row('of these without an answer', there.filter(unanswerable));
    row('all', there);
  }
}

const STEPS = { learn, find, answer, judge, report };
for (const it of trials) if (!['fresh', 'varied', 'rewritten', 'passages'].includes(it)) throw new Error(`Nothing to try is called "${it}"`);
for (const step of steps) if (!STEPS[step]) throw new Error(`There is no step "${step}"`);
if (!existsSync(join(folder, 'begun.jsonl')) && steps.some((step) => step !== 'report' && step !== 'find')) {
  writeFileSync(join(folder, 'begun.jsonl'), `${JSON.stringify({ at: new Date(), usd: await spent(), site, file, NOTES, MODEL, TRY, RULES, HALF, NAME })}\n`);
}
for (const step of steps) await STEPS[step]();
