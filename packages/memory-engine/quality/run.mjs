/**
 * How well does a model remember? Asks it exactly what the API asks and checks the outcome.
 *
 *   ANTHROPIC_API_KEY=… pnpm --filter @clude/memory-engine quality
 *
 * MODEL picks another Claude model, TIMES asks everything more than once, ALL=1 prints every answer.
 */
import { checkChanges, claudeFacts, DEFAULT_MODEL } from '../dist/index.js';
import { CASES, DAY, GROUPS } from '../../../apps/clude/checks/cases.mjs';
import { grade, isRight } from './grade.mjs';

const { ANTHROPIC_API_KEY: apiKey, MODEL: model = DEFAULT_MODEL, TIMES = '1', ALL } = process.env;
if (!apiKey) throw new Error('ANTHROPIC_API_KEY is missing');

/** Dollars per million tokens of the default model. */
const PRICE = { input: 0.1, output: 0.5 };
const AT_ONCE = 6;

const findFacts = claudeFacts({ apiKey, model });
const asked = CASES.flatMap((testCase) => Array.from({ length: Number(TIMES) }, () => testCase));
const results = [];

async function ask(testCase) {
  const known = (testCase.known ?? []).map(([memory], i) => ({ id: `m${i + 1}`, memory, eventDate: null }));
  const conversation = testCase.says.map((said, i) => (typeof said === 'string' ? { role: i % 2 ? 'assistant' : 'user', content: said } : said));
  const usage = { inputTokens: 0, outputTokens: 0 };
  const onTokens = (used) => { for (const kind in used) usage[kind] += used[kind]; };
  const begin = performance.now();
  try {
    const proposed = await findFacts({ conversation, known, day: DAY, about: testCase.about ?? 'person', instructions: testCase.rules, onTokens });
    const changes = checkChanges(proposed, known);
    results.push({ testCase, changes, usage, seconds: (performance.now() - begin) / 1000, ...grade(testCase, changes) });
  } catch (err) {
    results.push({ testCase, error: `${err.message}${err.cause ? `: ${err.cause.message}` : ''}` });
  }
}

const waiting = [...asked];
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let next = waiting.shift(); next; next = waiting.shift()) await ask(next);
}));

const answered = results.filter((r) => !r.error);
for (const r of results.filter((r) => r.error)) console.log(`NO ANSWER  ${r.testCase.name}: ${r.error}`);
for (const r of answered) {
  const right = isRight(r);
  if (right && !ALL) continue;
  console.log(`${right ? 'right' : 'WRONG'}  ${r.testCase.group}, ${r.testCase.name}`);
  for (const [what, list] of [['lost', r.lost], ['still there', r.stale], ['not found', r.missed], ['should not be stored', r.stored], ['not needed', r.extra]]) {
    for (const text of list) console.log(`       ${what}: ${text}`);
  }
  console.log(`       memory now: ${r.after.join(' | ') || '(empty)'}`);
}

console.log(`\n${model}`);
for (const [group, title] of Object.entries(GROUPS)) {
  const mine = answered.filter((r) => r.testCase.group === group);
  console.log(`${title.padEnd(36)}${mine.filter(isRight).length} of ${mine.length}`);
}
const toKeep = answered.reduce((n, r) => n + (r.testCase.known?.length ?? 0) - (r.testCase.outdated?.length ?? 0), 0);
const lost = answered.reduce((n, r) => n + r.lost.length, 0);
const sum = (pick) => answered.reduce((n, r) => n + pick(r), 0);
const dollars = (sum((r) => r.usage.inputTokens) * PRICE.input + sum((r) => r.usage.outputTokens) * PRICE.output) / 1e6;
const seconds = answered.map((r) => r.seconds).sort((a, b) => a - b);
console.log(`${'True facts destroyed'.padEnd(36)}${lost} of ${toKeep}`);
if (answered.length > 0) {
  console.log(`${'Typical wait'.padEnd(36)}${seconds[Math.floor(seconds.length / 2)].toFixed(1)} s, slowest ${seconds.at(-1).toFixed(1)} s`);
  if (model === DEFAULT_MODEL) console.log(`${'Cost of one add, without cache'.padEnd(36)}$${(dollars / answered.length).toFixed(5)}`);
}

// Good enough to sell: nine in ten right, nothing private stored, and no true fact destroyed.
const good = answered.filter(isRight).length;
const pass = results.length === answered.length && good >= 0.9 * answered.length && lost === 0 && answered.every((r) => r.stored.length === 0);
console.log(`\n${pass ? 'PASSED' : 'NOT PASSED'}: ${good} of ${results.length} right`);
process.exitCode = pass ? 0 : 1;
