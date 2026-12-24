import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UpdateCase } from './cases';
import { buildCases, grade } from './cases';
import { loadConversations, pieces, spread, transcript } from './data';
import { nativeStyle, readFacts, shared } from './prompts';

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

const ours = nativeStyle('cludemem', '');
const asked = ours?.capture('Ada Moss', conversations[0].turns);
check('our model reads the user\'s lines only', asked?.messages[1].content === 'Ada Moss: I am a chemist at Fernhill Labs.\nAda Moss: Thanks.', asked);
check('no question when the user said nothing', ours?.capture('Ada Moss', [{ role: 'assistant', text: 'Hello', at }]) === null);
check('MemReader is skipped when MemOS is not there', nativeStyle('memreader', dir) === null);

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

process.exitCode = failed ? 1 : 0;
console.log(failed ? `\n${failed} failed` : '\nall good');
