// Runs what the docs show, against a real server:
//
//   CLUDE_API_KEY=clude_sk_… node checks/docs.mjs https://clude.io
//
// It works with a person of its own and deletes everything about them at the end. It uses about eight
// adds and five searches of the month. The Python example is skipped where `requests` is missing.

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const site = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
const key = process.env.CLUDE_API_KEY;
if (!key) {
  console.error('CLUDE_API_KEY is missing');
  process.exit(2);
}
const run = promisify(execFile);
const folder = mkdtempSync(join(tmpdir(), 'clude-docs-'));
const person = `docs-${Date.now()}`;
let failed = 0;

async function check(name, work) {
  try {
    const said = await work();
    console.log(`ok    ${name}${said ? `: ${said}` : ''}`);
  } catch (error) {
    failed++;
    console.log(`WRONG ${name}\n      ${String(error.stderr || error.message || error).trim().replaceAll('\n', '\n      ')}`);
  }
}
const must = (it, what) => {
  if (!it) throw new Error(what);
  return it;
};
async function call(method, path, body, headers = {}) {
  const answer = await fetch(`${site}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const text = await answer.text();
  return { status: answer.status, headers: answer.headers, body: text ? JSON.parse(text) : null };
}

const docs = await (await fetch(`${site}/docs.md`)).text();
const blocks = [...docs.matchAll(/^```(\w+)?\n([\s\S]*?)^```$/gm)].map(([, language, code]) => ({ language, code: code.replaceAll('mia', person) }));
const of = (language) => blocks.filter((it) => it.language === language).map((it) => it.code);

// Every example for the command line, in the order of the page. The one that deletes comes last.
const lines = of('sh').flatMap((it) => it.split(/\n\n(?=curl)/));
for (const line of lines.filter((it) => !it.includes('-X DELETE'))) {
  await check(line.trim().split('\n')[0].slice(0, 90), async () => {
    const { stdout } = await run('bash', ['-c', line], { env: { ...process.env, CLUDE_API_KEY: key } });
    const { results, error } = JSON.parse(stdout);
    must(!error, error);
    must(results.length > 0, 'nothing came back');
    return results.map((it) => it.memory).join(' | ');
  });
}

const question = 'I am allergic to nuts. What can I eat today?';
await check('JavaScript', async () => {
  const file = join(folder, 'example.mjs');
  const model = 'const askYourModel = async (known, question) => `${known}\\nAnswer to: ${question}`;\n';
  writeFileSync(file, `${model}${of('js')[0]}\nconsole.log(await reply(${JSON.stringify(person)}, ${JSON.stringify(question)}));\n`);
  const { stdout, stderr } = await run('node', [file], { env: { ...process.env, CLUDE_API_KEY: key } });
  must(!stderr.includes('Not remembered'), stderr);
  must(/^- .*peanut/im.test(stdout), `the model was not told about the peanuts: ${stdout}`);
});
await check('Python', async () => {
  const known = await run('python3', ['-c', 'import requests']).then(() => true, () => false);
  if (!known) return 'skipped, "requests" is not installed';
  const file = join(folder, 'example.py');
  const model = 'def ask_your_model(known, question):\n    return f"{known}\\nAnswer to: {question}"\n\n';
  writeFileSync(file, `${model}${of('python')[0]}\nprint(reply(${JSON.stringify(person)}, ${JSON.stringify(question)}))\n`);
  const { stdout } = await run('python3', [file], { env: { ...process.env, CLUDE_API_KEY: key } });
  must(/^- .*peanut/im.test(stdout), `the model was not told about the peanuts: ${stdout}`);
  must(/^\[\d{4}-\d\d-\d\d\] user: .*nuts/m.test(stdout), `the model was not told what was said before: ${stdout}`);
});

const bodies = of('json').map((it) => JSON.parse(it));
await check('the example that says what matters', async () => {
  const answer = await call('POST', '/memories', bodies.find((it) => it.instructions));
  must(answer.status === 200, JSON.stringify(answer.body));
});
const like = (shown, real) => {
  const [a, b] = [shown, real].map((it) => Object.keys(it).sort().join(', '));
  must(a === b, `the docs show ${a}\nthe server sends ${b}`);
};
await check('what an add answers', async () => {
  const other = await call('POST', '/memories', { user_id: person, messages: 'I live in Lisbon now' });
  const changed = must(other.body.results?.find((it) => it.event === 'UPDATE'), `nothing was replaced: ${JSON.stringify(other.body)}`);
  like(bodies.find((it) => it.results?.[0].event)?.results[0], changed);
  for (const name of docs.match(/clude-monthly-\w+/g)) must(other.headers.get(name), `${name} is missing`);
  return `${changed.previous_memory} → ${changed.memory}`;
});
let one;
await check('what a search answers', async () => {
  const found = await call('POST', '/memories/search', { user_id: person, query: 'Where does this person live?' });
  one = must(found.body.results?.[0], JSON.stringify(found.body));
  const shown = bodies.find((it) => it.results?.[0].score);
  like(shown.results[0], one);
  like(shown.passages[0], must(found.body.passages?.[0], 'no passage came back'));
});

// The calls of the table, in its order. What deletes everything about a person comes last.
const calls = [...docs.matchAll(/^\| `(GET|PATCH|DELETE) ([^`]+)` \|/gm)].map(([, method, path]) => [method, path]);
must(calls.length === 11, 'the table of calls has changed');
let said;
for (const [method, path] of calls) {
  await check(`${method} ${path}`, async () => {
    const body = method === 'PATCH' ? { metadata: { checked: true } } : undefined;
    const id = path.startsWith('/passages') ? said : one?.id;
    const answer = await call(method, path.replace('{id}', id).replaceAll('mia', person), body);
    if (method === 'GET' && path.startsWith('/passages')) said = must(answer.body.results?.[0], 'there is no passage').id;
    must(answer.status === (method === 'DELETE' ? 204 : 200) || answer.status === 200, `${answer.status} ${JSON.stringify(answer.body)}`);
    return JSON.stringify(answer.body)?.slice(0, 110);
  });
}

// The errors that can be brought about from here.
const errors = new Map([...docs.matchAll(/^\| (\d{3}) \| ([^|]+) \|/gm)].flatMap(([, status, codes]) => codes.match(/\w+/g).map((code) => [code, Number(status)])));
const bad = { authorization: 'Bearer clude_sk_wrong' };
for (const [code, ...what] of [
  ['invalid_request', 'POST', '/memories', { user_id: person, message: 'typing mistake' }],
  ['invalid_key', 'GET', '/usage', undefined, bad],
  ['not_found', 'GET', '/memories/3f0c5d0e-5c7e-4b54-9a55-1f7b4f1d6f0a'],
  ['too_large', 'POST', '/memories', { user_id: person, messages: 'a '.repeat(17_000) }],
]) {
  await check(`the error ${code}`, async () => {
    const answer = await call(...what);
    must(answer.body?.code === code && answer.status === errors.get(code), `${answer.status} ${JSON.stringify(answer.body)}`);
    must(answer.headers.get('clude-request-id'), 'clude-request-id is missing');
    return answer.body.error;
  });
}

await check('deleting everything about a person', async () => {
  await call('POST', '/memories', { user_id: person, messages: 'Drinks green tea', infer: false });
  await run('bash', ['-c', lines.find((it) => it.includes('-X DELETE'))], { env: { ...process.env, CLUDE_API_KEY: key } });
  const left = await call('GET', `/memories?user_id=${person}`);
  must(left.body.results.length === 0, `${left.body.results.length} are left`);
});

rmSync(folder, { recursive: true });
console.log(failed ? `${failed} wrong` : 'The docs are right');
process.exit(failed ? 1 : 0);
