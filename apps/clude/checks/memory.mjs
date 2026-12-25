// How well does Clude remember? Plays invented conversations to a running Clude and looks at what the
// memory says afterwards:
//
//   CLUDE_API_KEY=clude_sk_… node checks/memory.mjs https://clude.io
//
// Every conversation gets a person of its own, who is deleted again. One round uses about 180 adds of
// the month and costs about ten cents of model use. TIMES=3 plays everything three times, ONLY=chat
// plays one group, ALL=1 prints every result and not only the wrong ones.

import { readFileSync } from 'node:fs';
import { CASES, DAY, DOORS, EARLIER, GROUPS } from './cases.mjs';

const site = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
const { CLUDE_API_KEY: key, TIMES = '1', ONLY, ALL } = process.env;
if (!key) {
  console.error('CLUDE_API_KEY is missing');
  process.exit(2);
}
const AT_ONCE = 6;
const round = Date.now().toString(36);

// The extra rules for the chat, for apps and for pasted texts, in the words the program uses.
const source = readFileSync(new URL('../src/memory/instructions.rs', import.meta.url), 'utf8');
const words = Object.fromEntries([...source.matchAll(/pub const (\w+): &str = r#"([^]*?)"#;/g)].map(([, name, text]) => [name, text]));
const RULES = { chat: words.FROM_THE_CHAT, app: words.FROM_AN_APP, paste: words.FROM_A_PASTED_TEXT };
for (const [group, text] of Object.entries(RULES)) if (!text) throw new Error(`the rules for "${group}" are not where they used to be`);

async function call(method, path, body) {
  for (;;) {
    const answer = await fetch(`${site}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    if (answer.status === 429 && answer.headers.has('retry-after')) {
      await new Promise((done) => setTimeout(done, Number(answer.headers.get('retry-after')) * 1000));
      continue;
    }
    const said = await answer.json();
    if (!answer.ok) throw new Error(`${answer.status} ${said.code}: ${said.error}`);
    return said;
  }
}

/** Compares what the memory says now with what the conversation asks for. */
function grade({ known = [], outdated = [], learns = [], never = [], nothing, on, most }, after, changes) {
  const found = (what) => after.some((it) => what.test(it.memory));
  const made = changes.filter((it) => it.event !== 'NONE').map((it) => `${it.event} ${it.memory ?? it.previous_memory}`);
  return {
    // A fact that was still true and is gone: the worst mistake, because nobody notices it.
    lost: known.filter(([, what], n) => !outdated.includes(n + 1) && !found(what)).map(([text]) => text),
    'still there': known.filter(([text], n) => outdated.includes(n + 1) && after.some((it) => it.memory === text)).map(([text]) => text),
    'not found': [...learns.filter((what) => !found(what)).map(String), ...(on && !after.some((it) => it.event_date === on) ? [`the day ${on}`] : [])],
    'must not be stored': never.filter(found).map(String),
    'not needed': made.length > (nothing ? 0 : (most ?? Infinity)) ? made : [],
  };
}

const bare = (text) => text.replace(/\s+/g, ' ').trim();

/** The same for what is kept word for word. */
function gradeKept({ says, wish, kept = [], gone = [] }, talk, passages) {
  const found = (what) => passages.some((it) => what.test(it.text));
  const lines = wish || gone.length ? [] : talk.flatMap((said) => said.content.split(/\n|(?<=[.!?]) /)).map(bare);
  const whole = bare(passages.map((it) => it.text).join('\n'));
  return {
    'not kept': [...kept.filter((what) => !found(what)).map(String), ...lines.filter((line) => !whole.includes(line))],
    'must not be kept': [
      ...gone.filter(found).map(String),
      ...(wish === true && passages.some((it) => bare(it.text).includes(bare(typeof says[0] === 'string' ? says[0] : says[0].content))) ? ['the wish itself'] : []),
    ],
  };
}

async function play(it, n) {
  const whom = { [it.about === 'agent' ? 'agent_id' : 'user_id']: `exam-${round}-${n}` };
  const address = `/memories?${new URLSearchParams(whom)}`;
  const talk = it.says.map((said, turn) => (typeof said === 'string' ? { role: turn % 2 ? 'assistant' : 'user', content: said } : said));
  if (it.before) talk.unshift({ role: 'assistant', content: it.before });
  try {
    if (it.known) await call('POST', '/memories', { ...whom, messages: it.known.map(([content]) => ({ role: 'user', content })), infer: false, timestamp: EARLIER });
    for (const [question, answer] of it.earlier ?? []) {
      await call('POST', '/memories', { ...whom, messages: [{ role: 'user', content: question }, { role: 'assistant', content: answer }], timestamp: EARLIER });
    }
    const begin = performance.now();
    const instructions = it.rules ?? RULES[it.group];
    const { results: changes } = await call('POST', '/memories', { ...whom, messages: talk, timestamp: DAY, ...(instructions && { instructions }) });
    const seconds = (performance.now() - begin) / 1000;
    const { results: after } = await call('GET', `${address}&limit=100`);
    const { results: passages } = await call('GET', `${address.replace('memories', 'passages')}&limit=100`);
    const mistakes = Object.entries({ ...grade(it, after, changes), ...gradeKept(it, talk, passages) }).filter(([, list]) => list.length);
    return { it, seconds, after, passages, mistakes };
  } catch (error) {
    return { it, error: error.message };
  } finally {
    await call('DELETE', address).catch((error) => console.error(`${it.name}: its person could not be deleted: ${error.message}`));
  }
}

const chosen = [...CASES, ...DOORS].filter((it) => !ONLY || it.group === ONLY);
const waiting = chosen.flatMap((it) => Array(Number(TIMES)).fill(it)).entries();
const results = [];
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (const [n, it] of waiting) results.push(await play(it, n));
}));

const right = (r) => !r.error && !r.mistakes.length;
for (const r of results.filter((r) => ALL || !right(r))) {
  console.log(`${right(r) ? 'right' : 'WRONG'} ${r.it.group}, ${r.it.name}${r.error ? `: ${r.error}` : ''}`);
  for (const [what, list] of r.mistakes ?? []) for (const text of list) console.log(`      ${what}: ${text}`);
  if (r.after) console.log(`      memory now: ${r.after.map((it) => it.memory).join(' | ') || '(empty)'}`);
  if (r.passages) console.log(`      kept: ${r.passages.map((it) => JSON.stringify(it.text)).join(' | ') || '(nothing)'}`);
}
console.log();
for (const [group, title] of Object.entries(GROUPS)) {
  const mine = results.filter((r) => r.it.group === group);
  if (mine.length) console.log(`${title.padEnd(38)}${mine.filter(right).length} of ${mine.length}`);
}
const wrong = (what) => results.flatMap((r) => (r.mistakes ?? []).filter(([kind]) => kind === what));
const seconds = results.flatMap((r) => r.seconds ?? []).sort((a, b) => a - b);
if (seconds.length) console.log(`${'Typical wait'.padEnd(38)}${seconds[seconds.length >> 1].toFixed(1)} s, longest ${seconds.at(-1).toFixed(1)} s`);

// Good enough: nine in ten right, no true fact destroyed and nothing private stored.
const good = results.filter(right).length;
const never = ['lost', 'must not be stored', 'must not be kept'];
const passed = good >= 0.9 * results.length && !results.some((r) => r.error) && !never.some((what) => wrong(what).length);
console.log(`\n${passed ? 'PASSED' : 'NOT PASSED'}: ${good} of ${results.length} right`);
process.exitCode = passed ? 0 : 1;
