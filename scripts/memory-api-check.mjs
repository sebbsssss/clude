/**
 * Does the Clude Memory API work on a site? Plays one made-up person from the first sentence to the
 * last deletion. Uses 4 adds and 3 searches of the key's plan and leaves nothing behind.
 *
 *   CLUDE_API_KEY=clude_sk_… node scripts/memory-api-check.mjs https://clude.io
 */
import { randomUUID } from 'node:crypto';

const site = process.argv[2]?.replace(/\/+$/, '');
const key = process.env.CLUDE_API_KEY;
if (!site || !key) {
  console.error('Usage: CLUDE_API_KEY=clude_sk_… node scripts/memory-api-check.mjs https://clude.io');
  process.exit(2);
}
const person = `check-${randomUUID()}`;
let wrong = 0;

async function call(method, path, body) {
  const begin = performance.now();
  const response = await fetch(`${site}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // a page, not an answer of the API
  }
  return { status: response.status, json, text, seconds: ((performance.now() - begin) / 1000).toFixed(1) };
}

function check(what, right, answer) {
  if (!right) wrong++;
  console.log(`${right ? 'ok   ' : 'WRONG'} ${what} (${answer.seconds} s)`);
  if (!right) console.log(`      ${answer.status} ${answer.text.slice(0, 300)}`);
}

const say = (text) => call('POST', '/api/v1/memories', { user_id: person, messages: [{ role: 'user', content: text }] });
const find = (query, who = person) => call('POST', '/api/v1/memories/search', { user_id: who, query, limit: 3 });
const has = (answer, field, what) => (answer.json?.[field] ?? []).some((m) => what.test(m.memory ?? ''));

const page = await call('GET', '/memory-api');
check('the page that sells it', page.status === 200 && page.text.includes('Pro'), page);
const offer = await call('GET', '/api/platform/plans');
check(`plans can ${offer.json?.payments ? '' : 'NOT YET '}be bought`, offer.status === 200, offer);

const usage = await call('GET', '/api/v1/usage');
check('the key opens the API', usage.status === 200, usage);
if (usage.status !== 200) process.exit(1);

try {
  const first = await say('Hi! I live in Berlin and I am allergic to peanuts.');
  check('learns two facts', has(first, 'results', /berlin/i) && has(first, 'results', /peanut/i), first);
  const moved = await say('We moved to Lisbon last month.');
  check('replaces the old city', (moved.json?.results ?? []).some((m) => m.event === 'UPDATE' && /lisbon/i.test(m.memory)), moved);
  const thanks = await say('Thanks, that was helpful!');
  check('stores nothing from a thank you', thanks.status === 200 && thanks.json?.results?.length === 0, thanks);

  const city = await find('Where does this person live?');
  check('finds the new city first', /lisbon/i.test(city.json?.results?.[0]?.memory ?? ''), city);
  const food = await find('What should I not cook for them?');
  check('finds the allergy by its meaning', has(food, 'results', /peanut/i), food);
  const other = await find('Where does this person live?', `${person}-other`);
  check('tells nobody else', other.status === 200 && other.json?.results?.length === 0, other);

  const forget = await say('Please forget that I live in Lisbon.');
  check('forgets when asked', (forget.json?.results ?? []).some((m) => m.event === 'DELETE'), forget);
} finally {
  await call('DELETE', `/api/v1/memories?user_id=${person}`);
  const left = await call('GET', `/api/v1/memories?user_id=${person}`);
  check('everything about the person is deleted', left.status === 200 && left.json?.results?.length === 0, left);
}

console.log(wrong ? `\n${wrong} wrong` : '\nAll good');
process.exitCode = wrong ? 1 : 0;
