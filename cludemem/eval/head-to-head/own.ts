import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Stop } from './ask';
import type { Answer, Fact, UpdateCase } from './cases';
import { MAX_CANDIDATES, hash, overlap, words } from './cases';
import type { Conversation } from './data';
import { arr, rec, str } from './data';

// ============================================================
// Your own conversations. They are fetched with your own Clude key, which can
// open nobody else's, and stay in work/, which git ignores.
// ============================================================

async function get(path: string): Promise<unknown> {
  const site = process.env.CLUDE_URL ?? 'https://clude.io';
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${site}/api/chat${path}`, { headers: { authorization: `Bearer ${process.env.CLUDE_API_KEY ?? ''}` }, signal: AbortSignal.timeout(60_000) });
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt === 3) throw new Stop(`Clude answered ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 30_000));
  }
}

/** Save up to `most` of your latest conversations in which you said enough to be worth remembering. */
export async function fetchOwn(file: string, name: string, most: number): Promise<number> {
  if (!process.env.CLUDE_API_KEY?.startsWith('clk_')) throw new Stop('Set CLUDE_API_KEY to your own Clude key (it starts with clk_).');
  const lines: string[] = [];
  for (let offset = 0; lines.length < most; offset += 100) {
    const page = arr(await get(`/conversations?limit=100&offset=${offset}`)).map(rec);
    for (const { id } of page) {
      let messages: Record<string, unknown>[] = [];
      for (let more = true, before = ''; more; ) {
        const part = rec(await get(`/conversations/${str(id)}${before ? `?before=${encodeURIComponent(before)}` : ''}`));
        const batch = arr(part.messages).map(rec);
        messages = [...batch, ...messages];
        before = str(batch[0]?.created_at);
        more = part.hasMore === true && before !== '';
      }
      const dialogue = messages.map((m) => ({ role: m.role, content: m.content, timestamp: str(m.created_at).slice(0, 16).replace('T', ' ') }));
      const spoken = dialogue.filter((m) => m.role === 'user').map((m) => str(m.content)).join(' ');
      if (spoken.split(/\s+/).length < 20) continue;
      lines.push(JSON.stringify({ uuid: str(id), user_name: name, sessions: [{ start_time: dialogue[0].timestamp, dialogue, memory_points: [] }] }));
      if (lines.length === most) break;
    }
    if (page.length < 100) break;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
  return lines.length;
}

/**
 * Real "does this replace that?" questions: each fact caught in your conversations, next to the
 * earlier facts closest to it. Only questions with a close earlier fact are kept, closest first.
 */
export function ownCases(conversations: Conversation[], factsOf: (key: string) => string[], most: number): UpdateCase[] {
  const known: Fact[] = [];
  const asked: { near: number; c: UpdateCase }[] = [];
  for (const conv of [...conversations].sort((a, b) => a.date.localeCompare(b.date))) {
    const date = conv.date.slice(0, 10);
    for (const text of factsOf(conv.key)) {
      const w = words(text, conv.name);
      const close = known
        .map((k) => ({ k, near: overlap(w, words(k.text, conv.name)) }))
        .filter((x) => x.near >= 0.2)
        .sort((a, b) => b.near - a.near)
        .slice(0, MAX_CANDIDATES);
      if (close.length && close[0].near < 1) {
        const candidates = close.map((x) => x.k).sort((a, b) => a.id - b.id);
        asked.push({ near: close[0].near, c: { key: `${conv.key}:${hash(text)}`, group: conv.user, kind: 'own', fact: { text, date }, candidates, answer: null } });
      }
      let id = 10_000 + (hash(`${conv.key}|${text}`) % 90_000);
      while (known.some((k) => k.id === id)) id++;
      known.push({ id, text, date });
    }
  }
  return asked.sort((a, b) => b.near - a.near).slice(0, most).map((x) => x.c);
}

// ── A person settles what the models disagree on ────────────

export interface Given {
  op: 'add' | 'update' | 'noop';
  target: number | null;
  /** The reply could not be read. Clude would then store the fact as new, but it is nobody's opinion. */
  broken?: boolean;
}
const inWords = (c: UpdateCase, g: Given): string =>
  g.op === 'add' ? 'new' : `${g.op === 'update' ? 'replaces' : 'same as'} ${c.candidates.findIndex((k) => k.id === g.target) + 1}`;

function fromWords(c: UpdateCase, said: string): Answer | null {
  const [, kind, place] = /^\s*(new|replaces|same as)\s*(\d*)\s*$/i.exec(said) ?? [];
  if (!kind) return null;
  if (kind.toLowerCase() === 'new') return { op: 'add' };
  const target = c.candidates[Number(place) - 1]?.id;
  return target === undefined ? null : { op: kind.toLowerCase() === 'replaces' ? 'update' : 'noop', target };
}

function readCsv(file: string): string[][] {
  if (!existsSync(file)) return [];
  const rows: string[][] = [[]];
  for (const [, quoted, plain, end] of readFileSync(file, 'utf8').matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/g)) {
    rows[rows.length - 1].push(quoted !== undefined ? quoted.replace(/""/g, '"') : plain);
    if (end !== ',') rows.push([]);
  }
  return rows;
}

/**
 * Give each question its right answer: the one every readable reply gives, from at least two models, or else
 * the one a person wrote in the file's last column. Rewrites the file with the disagreements. Nothing written
 * by hand is lost.
 */
export function settle(file: string, cases: UpdateCase[], given: { label: string; model: string; of: Map<string, Given> }[]): { cases: UpdateCase[]; open: number } {
  const [head = [], ...rows] = readCsv(file);
  const byHand = new Map(rows.map((r) => [r[0], { row: r, said: (r[head.length - 1] ?? '').trim() }]));
  const table: string[][] = [];
  let open = 0;
  const settled = cases.flatMap((c): UpdateCase[] => {
    const replies = given.flatMap(({ model, of }) => {
      const g = of.get(c.key);
      return g ? [{ model, said: g.broken ? 'unreadable' : inWords(c, g), counts: !g.broken }] : [];
    });
    if (replies.length < given.length) return []; // not every model has been asked yet
    const votes = replies.filter((r) => r.counts);
    if (new Set(votes.map((v) => v.said)).size === 1 && new Set(votes.map((v) => v.model)).size > 1) return [{ ...c, answer: fromWords(c, votes[0].said) }];
    const said = byHand.get(c.key)?.said ?? '';
    byHand.delete(c.key);
    table.push([c.key, c.fact.date, c.fact.text, c.candidates.map((k, i) => `${i + 1}) ${k.date}: ${k.text}`).join('\n'), ...replies.map((r) => r.said), said]);
    const answer = fromWords(c, said);
    if (!answer) open++;
    return answer ? [{ ...c, answer }] : [];
  });
  for (const { row, said } of byHand.values()) if (said) table.push([...row.slice(0, 4), ...given.map(() => ''), said]);
  const cell = (s: string): string => `"${s.replace(/"/g, '""')}"`;
  const top = ['question', 'date', 'new fact', 'old facts', ...given.map((g) => g.label), 'right answer: new, replaces 1, or same as 1'];
  if (table.length) writeFileSync(file, [top, ...table].map((r) => r.map(cell).join(',')).join('\n') + '\n');
  return { cases: settled, open };
}
