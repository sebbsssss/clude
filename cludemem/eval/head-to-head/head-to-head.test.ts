import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UpdateCase } from './cases';
import { buildCases, grade } from './cases';
import { arr, loadConversations, pieces, rec, spread, str, transcript } from './data';
import type { Given } from './own';
import { ownCases, settle } from './own';
import { native, readFacts, shared } from './prompts';
import { atMost, count, gap } from './report';

// Checks the comparison itself, on a made-up person. No model, no network, no benchmark data:
//   npx tsx cludemem/eval/head-to-head/head-to-head.test.ts

let failed = 0;
function check(what: string, ok: boolean, detail: unknown = ''): void {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${JSON.stringify(detail)}`}`);
}
const dir = mkdtempSync(join(tmpdir(), 'head-to-head-'));
const save = (name: string, ...lines: object[]): string => {
  const path = join(dir, name);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
};

// ── A made-up person, in the benchmark's own layout ─────────

const said = (at: string, user: string, assistant: string): object[] => [
  { role: 'user', content: user },
  { role: 'assistant', content: assistant },
  { timestamp: at },
];
const taste = (type: string, specific_item: string): object => ({ type, specific_item, reason: 'made up' });
const chat = (at: string, user: string): object => ({
  start_time_point: at,
  dialogue: { dialogue_turn_1: said(at, user, 'Noted.'), dialogue_turn_2: said(at, 'Thanks.', 'Any time.') },
  memory_points: [
    { memory_content: user, memory_source: 'secondary', importance: 0.8 },
    { memory_content: 'Ada owns a boat.', memory_source: 'interference', importance: 0.5 },
  ],
});
const job = { employment_status: 'employed', company_name: 'Fernhill Labs', job_title: 'Chemist', industry: 'N/A', monthly_income: '5000', savings_amount: '20000' };
const ada = {
  uuid: 'ada00000-made-up',
  persona_info: 'Name: Ada Moss; Gender: Female',
  event_list: [
    {
      event_type: 'init_information',
      event_time: '2025-01-01',
      initial_dynamic: { career_status: job, health_status: { physical_health: 'Good', mental_health: 'Calm' } },
      dialogue_info: chat('Jan 01, 2025, 09:00:00', 'I am a chemist at Fernhill Labs.'),
    },
    {
      event_type: 'init_information',
      event_time: '2025-01-02',
      initial_preference: {
        'Sports Preference': { memory_points: [taste('like', 'Rowing'), taste('dislike', 'Boxing')] },
        'Beverage Preference': { memory_points: [taste('dislike', 'Black tea'), taste('like', 'Black tea with milk')] },
      },
      dialogue_info: chat('Jan 02, 2025, 09:00:00', 'I row at weekends.'),
    },
    {
      event_type: 'career_event',
      event_time: '2026-03-01',
      dynamic_updates: [
        {
          type_to_update: 'career_status',
          before_dynamic: job,
          // Savings move without being listed, as happens in the real file.
          after_dynamic: { ...job, monthly_income: '6500', savings_amount: '18000' },
          changed_keys: ['monthly_income'],
        },
      ],
      dialogue_info: chat('Mar 01, 2026, 09:00:00', 'I got a raise.'),
    },
    {
      event_type: 'daily_routine',
      event_time: '2026-05-01',
      preference_type: 'Sports Preference',
      update_direction: 'Delete',
      before_preference: { memory_points: [taste('dislike', 'Boxing')] },
      after_preference: { memory_points: [taste('dislike', 'Boxing')] },
      dialogue_info: chat('May 01, 2026, 09:00:00', 'Boxing is fine after all.'),
    },
    {
      event_type: 'daily_routine',
      event_time: '2026-06-01',
      preference_type: 'Beverage Preference',
      update_direction: 'Modify',
      before_preference: { memory_points: [taste('dislike', 'Black tea')] },
      after_preference: { memory_points: [taste('like', 'Black tea')] },
      dialogue_info: chat('Jun 01, 2026, 09:00:00', 'I drink black tea now.'),
    },
  ],
};

// ── Conversations ───────────────────────────────────────────

const conversations = loadConversations(save('github.jsonl', ada));
const released = loadConversations(
  save('released.jsonl', {
    uuid: ada.uuid,
    user_name: 'Ada Moss',
    sessions: conversations.map((c) => ({
      start_time: c.date,
      dialogue: c.turns.map((t) => ({ role: t.role, content: t.text, timestamp: t.at })),
      memory_points: c.gold.map((g) => ({ memory_content: g.text, memory_source: g.decoy ? 'interference' : 'secondary', importance: g.importance })),
    })),
  }),
);
check('reads the benchmark as it sits on GitHub', conversations.length === 5 && conversations[0].turns.length === 4 && conversations[0].name === 'Ada Moss');
check('reads the released layout to the same conversations', JSON.stringify(released) === JSON.stringify(conversations));
check('keeps false claims apart from real facts', conversations[0].gold.map((g) => g.decoy).join() === 'false,true');
check('writes a conversation the way the official scorer does', transcript(conversations[0]).startsWith('[Jan 01, 2025, 09:00:00]user: I am a chemist at Fernhill Labs.\n[Jan 01, 2025, 09:00:00]assistant: Noted.\n\n['));
check('samples evenly', spread([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 5).join() === '1,3,5,7,9');

const at = 'now';
const long = [
  { role: 'user' as const, text: 'a'.repeat(30), at },
  { role: 'assistant' as const, text: 'b'.repeat(250), at },
  { role: 'user' as const, text: 'c'.repeat(60), at },
  { role: 'assistant' as const, text: 'd'.repeat(30), at },
];
const cut = pieces(long, 100);
check('cutting a long conversation loses nothing', cut.flat().map((t) => t.text).join('') === long.map((t) => t.text).join(''));
check('no piece is too long', cut.every((p) => p.reduce((n, t) => n + t.text.length, 0) <= 100), cut);
check('a message stays with its reply', cut[cut.length - 1].map((t) => t.text[0]).join('') === 'cd', cut);

// ── Right answers ───────────────────────────────────────────

const cases = buildCases(join(dir, 'github.jsonl'));
const find = (kind: string, words: string): UpdateCase | undefined => cases.find((c) => c.kind === kind && c.fact.text.includes(words));
const replaced = (c: UpdateCase | undefined): string | undefined => {
  const a = c?.answer;
  return a && a.op !== 'add' ? c.candidates.find((k) => k.id === a.target)?.text : undefined;
};
const raise = find('changed detail', '6,500');
check('a raise replaces the old income', raise?.answer?.op === 'update' && replaced(raise)?.includes('5,000') === true, raise);
check('the same raise with no old income on file replaces nothing', find('first mention', '6,500')?.answer?.op === 'add');
check('an unchanged job is already known', find('said again', 'Chemist')?.answer?.op === 'noop');
check('a dropped dislike replaces the dislike', replaced(find('dropped taste', 'boxing'))?.includes('boxing') === true);
check('a changed mind replaces the old view', replaced(find('changed taste', 'black tea'))?.includes('black tea') === true);
check('a value that moved unlisted is neither asked about nor offered', !cases.some((c) => c.fact.date === '2026-03-01' && JSON.stringify(c).includes('savings')));
check('"employed" is never shown beside a job it might end', !cases.some((c) => /work situation|employment status/.test(c.fact.text) && c.candidates.some((k) => /Fernhill|Chemist|a month|income/.test(k.text))));
check('empty values and near-identical tastes are left out', !JSON.stringify(cases).includes('N/A') && !JSON.stringify(cases).includes('with milk'));
check('the list order gives nothing away', cases.every((c) => c.candidates.every((k, i) => !i || k.id > c.candidates[i - 1].id)));

const yes = { op: 'update', target: 7 } as const;
const grades = [
  grade(yes, { op: 'update', target: 7 }), grade(yes, { op: 'update', target: 8 }), grade(yes, { op: 'add', target: null }), grade(yes, { op: 'noop', target: 7 }),
  grade({ op: 'add' }, { op: 'update', target: 7 }), grade({ op: 'add' }, { op: 'add', target: null }), grade({ op: 'noop', target: 7 }, { op: 'add', target: null }),
];
check('grades each kind of mistake', grades.join() === 'right,wrong overwrite,missed change,lost new fact,wrong overwrite,right,kept a double', grades);

// ── Asking and reading ──────────────────────────────────────

const ours = native.cludemem;
const [asked] = ours.capture('Ada Moss', [conversations[0].turns]).questions;
check('our model reads the user\'s lines only', asked.messages[1].content === 'Ada Moss: I am a chemist at Fernhill Labs.\nAda Moss: Thanks.', asked);
check('no question when the user said nothing', !ours.capture('Ada Moss', [[{ role: 'assistant', text: 'Hello', at }]]).questions.length);

const call = (name: string, args: object): string => `<think>\nHm.\n</think>\n\n<tool_call>\n${JSON.stringify({ name, arguments: args })}\n</tool_call>`;
const adds = call('add_memory', { memory_list: [{ key: 'boat', memory_type: 'UserMemory', value: 'Ada sails a boat', tags: [] }], summary: '' });
const [holds, searches] = [call('buffer_memory', { reason: '' }), call('search_memory', { query: 'boat' })];
const { next } = native.memreader.capture('Ada', ['one', 'two', 'three'].map((said) => [{ role: 'user', text: said, at }]));
/** Everything MemReader has in front of it after these replies. */
const sees = (...replies: string[]): string => next?.(replies)?.messages.slice(1).map((m) => m.content).join('\n') ?? 'finished';
check('MemReader reads one piece at a time', sees().endsWith('store:\n\n[user]: one') && sees(adds).endsWith('store:\n\n[user]: two') && sees(adds, adds, adds) === 'finished', sees(adds));
check('its look-ups find what it wrote down before', sees(adds, searches).endsWith('{"memories":["Ada sails a boat"]}') && sees(searches).includes('{"memories":[]}'), sees(adds, searches));
check('a piece it holds back comes again with the next', sees(adds, holds).endsWith('store:\n\n[user]: two\n[user]: three') && sees(adds, holds, adds) === 'finished', sees(adds, holds));
check('holding back the last piece gets one more chance', sees(adds, adds, holds).includes('The conversation has ended') && sees(adds, adds, holds, holds) === 'finished', sees(adds, adds, holds));
check('looking things up for ever is cut short', sees(searches, searches, searches).includes('[user]: one') && sees(searches, searches, searches, searches).endsWith('[user]: two'));
check('only what it adds counts as written down', readFacts(adds).facts.join() === 'Ada sails a boat' && !readFacts(holds).facts.length && !readFacts(holds).broken && readFacts('<tool_call>\n{"name": "add_memory", "arguments": {}}\n</tool_call>').broken);

check('reads plain JSON', readFacts('{"memories":[{"content":"A"},{"content":"B"}]}').facts.join() === 'A,B');
check('reads MemReader\'s layout after its thinking', readFacts('<think>{"memories":[]}</think>```json\n{"memory list":[{"key":"k","value":"A"}]}\n```').facts.join() === 'A');
check('nothing to keep is a valid reply', !readFacts('{"memories":[]}').broken);
const half = readFacts('{"memories":[{"content":"say \\"hi\\""},{"content":"cut o');
check('a cut-off reply keeps what it finished and counts as broken', half.broken && half.facts.join() === 'say "hi"', half);
check('a thought that never ends is a broken reply', readFacts('<think>{"memories":[{"content":"A"}]}').broken);

if (raise) {
  const target = raise.answer && raise.answer.op !== 'add' ? raise.answer.target : 0;
  const plain = shared.decide?.(raise);
  const good = plain?.read([`{"op":"update","targetId":${target},"reason":"raise"}`]);
  check('reads a decision with the product\'s own check', good?.op === 'update' && good.target === target && !good.broken, good);
  check('a made-up id is a broken reply and falls back to keeping both', JSON.stringify(plain?.read(['{"op":"update","targetId":1,"reason":""}'])) === '{"op":"add","target":null,"broken":true}');
  const two = ours?.decide?.(raise);
  const verdicts = raise.candidates.map((k) => `{"verdict":"${k.id === target ? 'supersedes' : 'consistent'}","resolution":"","weaker_id":${k.id === target ? '"f1"' : 'null'},"confidence":0.9}`);
  check('puts two-at-a-time verdicts together', two?.questions.length === raise.candidates.length && two.read(verdicts).target === target);
}

// ── Numbers ─────────────────────────────────────────────────

check('0 in 188 is just enough to prove "under 2%"', atMost(0, 188) < 0.0201 && atMost(0, 180) > 0.02);
const people = Array.from({ length: 20 }, (_, i) => `p${i}`);
const scored = (hits: (i: number) => number): ReturnType<typeof count> => count(people.map((group, i) => ({ group, hit: hits(i), of: 10 })));
check('a steady lead is called clear', gap(scored((i) => 7 + (i % 2)), scored((i) => 5 + (i % 2))).clear === 'better');
check('a lead that comes and goes is not', gap(scored((i) => (i % 2 ? 9 : 3)), scored((i) => (i % 2 ? 4 : 7))).clear === null);

// ── Your own conversations ──────────────────────────────────

const facts: Record<string, string[]> = { 'a:0': ['Sam runs a bakery in Leeds'], 'b:0': ['Sam runs a bakery in York', 'Sam has a dog'], 'c:0': ['Sam runs a bakery in York'] };
const chats = Object.keys(facts).map((key, i) => ({ key, user: key[0], name: 'Sam', date: `2026-0${i + 1}-01 10:00`, turns: [], gold: [] }));
const mine = ownCases(chats, (key) => facts[key] ?? [], 10);
check('only facts close to an earlier one become questions, exact repeats do not', mine.length === 1 && mine[0].fact.text.includes('York') && mine[0].candidates.length === 1, mine);
const csv = join(dir, 'to-settle.csv');
const vote = (model: string, given: Given): { label: string; model: string; of: Map<string, Given> } => ({ label: model, model, of: new Map([[mine[0].key, given]]) });
const isNew: Given = { op: 'add', target: null };
const splitVote = [vote('one', isNew), vote('two', { op: 'update', target: mine[0].candidates[0].id })];
check('a disagreement waits for a person', settle(csv, mine, splitVote).open === 1);
writeFileSync(csv, readFileSync(csv, 'utf8').replace(/""\n$/, '"Replaces 1"\n'));
const byHand = settle(csv, mine, splitVote);
check('their answer is read back and kept', byHand.open === 0 && byHand.cases[0].answer?.op === 'update' && readFileSync(csv, 'utf8').includes('Replaces 1'), byHand);
const settled = (...votes: Given[]): string | undefined => settle(join(dir, 'other.csv'), mine, votes.map((g, i) => vote(`model ${i}`, g))).cases[0]?.answer?.op;
check('what every model agrees on needs nobody', settled(isNew, isNew) === 'add');
check('an unreadable reply has no vote', settled(isNew, { ...isNew, broken: true }) === undefined && settled(isNew, isNew, { op: 'update', target: 1, broken: true }) === 'add');
check('one model asked two ways cannot agree with itself', settle(join(dir, 'other.csv'), mine, [vote('one', isNew), vote('one', isNew)]).open === 1);

// ── The whole run, with stand-ins for the models ────────────

const work = join(dir, 'work');
mkdirSync(join(work, 'halumem/data'), { recursive: true });
mkdirSync(join(work, 'halumem/eval'), { recursive: true });
writeFileSync(join(work, 'halumem/data/stage5_2_token_calculation.jsonl'), JSON.stringify(ada));
writeFileSync(
  join(work, 'halumem/eval/eval_tools.py'),
  'EVALUATION_PROMPT_FOR_MEMORY_INTEGRITY = """CAUGHT|{memories}|{expected_memory_point}"""\n\nEVALUATION_PROMPT_FOR_MEMORY_ACCURACY = """CORRECT|{dialogue}|{golden_memories}|{candidate_memory}"""\n',
);

/** One model that is always right, one that always overwrites and believes false claims, one that never does anything. */
function answerAs(model: string, system: string, user: string): string {
  if (model === 'openai/gpt-4o') {
    const parts = user.split('|');
    const found = parts[1 + Number(parts[0] === 'CORRECT')].split('\n').includes(parts[parts.length - 1]);
    return `\`\`\`json\n${JSON.stringify(parts[0] === 'CORRECT' ? { accuracy_score: found ? '2' : '0' } : { score: found ? '2' : '0' })}\n\`\`\``;
  }
  const remember = system.startsWith('Extract atomic') || system.startsWith('You keep');
  if (model === 'cludemem-e4b') {
    if (remember) return JSON.stringify({ memories: [...user.matchAll(/Ada Moss: (.+)/g)].map((m) => ({ content: m[1] })).filter((m) => m.content !== 'Thanks.') });
    const of = cases.find((c) => user.includes(c.fact.text) && c.candidates.every((k) => user.includes(`[id ${k.id}]`)));
    if (of?.answer) return JSON.stringify({ op: of.answer.op, targetId: of.answer.op === 'add' ? null : of.answer.target, reason: '' });
    const [, older, newer] = /^Memory A \[f1\]: (.*)\nMemory B \[f2\]: (.*)$/.exec(user) ?? [];
    const replaces = cases.some((c) => c.fact.text === newer && replaced(c) === older && c.answer?.op === 'update');
    return JSON.stringify({ verdict: replaces ? 'supersedes' : 'consistent', resolution: '', weaker_id: replaces ? 'f1' : null, confidence: 0.9 });
  }
  if (model.startsWith('gemma')) return remember ? '{"memories":[{"content":"Ada owns a boat."}]}' : `{"op":"update","targetId":${/\[id (\d+)\]/.exec(user)?.[1]},"reason":""}`;
  return remember ? '{"memories":[]}' : '{"op":"add","targetId":null,"reason":""}';
}

async function wholeRun(): Promise<void> {
  const asked: Record<string, number> = {};
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      const send = (code: number, o: object): void => void res.writeHead(code).end(JSON.stringify(o));
      if (req.url === '/v1/models') return send(200, { data: ['cludemem-e4b:latest', 'gemma4:e4b-it-q8_0', 'anthropic/claude-haiku-5.5', 'openai/gpt-4o'].map((id) => ({ id })) });
      const q = rec(JSON.parse(body));
      const [model, messages] = [str(q.model), arr(q.messages).map(rec)];
      if (++requests % 5 === 0) return send(503, { error: 'busy' }); // has to be asked again
      if (model.includes('haiku') && 'temperature' in q) return send(400, { error: 'no temperature' });
      asked[model] = (asked[model] ?? 0) + 1;
      const content = answerAs(model, messages.length > 1 ? str(messages[0].content) : '', str(messages[messages.length - 1].content));
      send(200, { choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const url = `http://localhost:${(server.address() as AddressInfo).port}/v1`;
  const run = (args: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> =>
    new Promise((done) => {
      const child = spawn('npx', ['tsx', join(__dirname, 'run.ts'), ...args.split(' ')], {
        env: { ...process.env, WORK_DIR: work, LOCAL_URL: url, HOSTED_URL: url, OPENROUTER_API_KEY: 'stand-in', RETRY_SECONDS: '0.01,0.01', NO_PROXY: 'localhost', ...env },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => done({ code, out }));
    });
  try {
    const three = '--only ours,gemma,haiku';
    const down = await run(`capture halumem ${three}`, { LOCAL_URL: 'http://localhost:1/v1' });
    check('a model server that is not there stops the run at once', down.code === 1 && down.out.includes('Nothing answers at'), down);
    const missing = await run(`capture halumem ${three}`, { GEMMA_MODEL: 'gemma4:other' });
    check('a wrong model name is caught before the run, with the right one suggested', missing.code === 1 && missing.out.includes('gemma4:e4b-it-q8_0'), missing);
    const [one, two] = await Promise.all([run(`capture halumem ${three}`), run(`update halumem ${three}`)]);
    check('every model is asked everything, through failures that pass', one.code === 0 && two.code === 0, [one, two]);
    const before = { ...asked };
    const again = await run(`update halumem ${three}`);
    check('running again asks nothing twice', again.code === 0 && JSON.stringify(asked) === JSON.stringify(before), asked);
    const price = await run(`judge halumem ${three}`);
    check('the judge shows its price and waits for a yes', price.out.includes('Nothing spent') && !asked['openai/gpt-4o'], price);
    const judged = await run(`judge halumem ${three} --yes`);
    const report = await run(`report ${three}`);
    check('scores and report finish', judged.code === 0 && report.code === 0, [judged, report]);
    const says = (start: string): string[] => report.out.split('\n').filter((l) => l.startsWith(`| ${start}`)).map((l) => l.replace(/\s+/g, ' '));
    const n = cases.filter((c) => c.answer?.op !== 'update').length;
    check('the model that is always right gets full marks', says('CludeMem-E4B').length === 4 && says('CludeMem-E4B').every((l) => l.includes('| 100% |')) && says('CludeMem-E4B')[2].includes(`0 of ${n}`), report.out);
    check('the one that believes false claims catches nothing and keeps none out', says('plain Gemma')[0].startsWith('| plain Gemma 4 E4B | 0% | 0% to 0% | 0% | 0% |'), says('plain Gemma'));
    check('the one that always overwrites is caught doing it', !says('plain Gemma')[1].includes(`| 0 of ${n}`), says('plain Gemma'));
    check('the one that writes nothing down scores 0 and stays in the table', says('Claude Haiku')[0].startsWith('| Claude Haiku 5.5 | 0% | 0% to 0% | 0% | 100% |'), says('Claude Haiku'));
    mkdirSync(join(work, 'own'), { recursive: true });
    writeFileSync(join(work, 'own/conversations.jsonl'), JSON.stringify(ada));
    await run('capture own --only haiku');
    const spent = asked['openai/gpt-4o'];
    const alone = await run(`judge own ${three} --yes`);
    check('one model alone is never the measure of your own conversations', alone.out.includes('waits for CludeMem-E4B, plain Gemma 4 E4B') && asked['openai/gpt-4o'] === spent, alone);
    const silent = await run('capture halumem --try --only haiku');
    check('a trial run stops when a model writes down nothing at all', silent.code === 1 && silent.out.includes('Claude Haiku 5.5 wrote down nothing at all'), silent);
    const renamed = await run(`report ${three}`, { GEMMA_MODEL: 'gemma4:other' });
    check('old replies are never mixed with a changed question or model', renamed.code === 0 && renamed.out.includes('plain Gemma 4 E4B: left out') && !renamed.out.includes('| plain Gemma'), renamed);
    check('too few questions prove nothing', report.out.includes('it could still be luck') && report.out.includes('does not pass yet'), report.out);
  } finally {
    server.close();
  }
}

wholeRun()
  .catch((e: unknown) => check('the whole run finishes', false, String(e)))
  .finally(() => {
    console.log(failed ? `\n${failed} failed` : '\nall good');
    process.exitCode = failed ? 1 : 0;
  });
