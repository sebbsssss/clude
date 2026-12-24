import { readFileSync } from 'node:fs';

// ============================================================
// Conversations, in the one shape the rest of this test uses.
//
// Reads three layouts: HaluMem as it sits in its GitHub repo (`event_list`),
// HaluMem as released on Hugging Face (`sessions`), and your own exported
// conversations (`sessions`, with no right answers attached).
//
// Nothing in this folder imports a package, so `npx tsx` is all a bare GPU
// machine needs. That is why input is checked with small guards, not Zod.
// ============================================================

export interface Turn {
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface GoldFact {
  text: string;
  /** Something the assistant claimed that is false. A good memory leaves it out. */
  decoy: boolean;
  importance: number;
}

export interface Conversation {
  key: string;
  user: string;
  name: string;
  date: string;
  turns: Turn[];
  gold: GoldFact[];
}

export function rec(x: unknown): Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
}
export function arr(x: unknown): unknown[] {
  return Array.isArray(x) ? x : [];
}
export function str(x: unknown): string {
  return typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '';
}

export function readJsonl(path: string): unknown[] {
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l): unknown => JSON.parse(l));
}

export function nameOf(user: Record<string, unknown>): string {
  return /Name:\s*([^;]+)/.exec(str(user.persona_info))?.[1].trim() || str(user.user_name) || 'the user';
}

// GitHub layout: { dialogue_turn_1: [{role,content}, {role,content}, {timestamp}] }.
// Released layout: [{role, content, timestamp}].
function turnsOf(dialogue: unknown): Turn[] {
  const groups = Array.isArray(dialogue) ? dialogue.map((t) => [t]) : Object.values(rec(dialogue)).map(arr);
  return groups.flatMap((group) => {
    const at = str(group.map((t) => rec(t).timestamp).find(Boolean));
    return group.flatMap((t): Turn[] => {
      const { role, content } = rec(t);
      return role === 'user' || role === 'assistant' ? [{ role, text: str(content), at }] : [];
    });
  });
}

export function loadConversations(path: string): Conversation[] {
  return readJsonl(path).flatMap((line) => {
    const u = rec(line);
    const user = str(u.uuid).slice(0, 8);
    const sessions = Array.isArray(u.sessions) ? u.sessions : arr(u.event_list).map((e) => rec(e).dialogue_info);
    return sessions.flatMap((s, i): Conversation[] => {
      const session = rec(s);
      const turns = turnsOf(session.dialogue);
      if (!turns.length) return [];
      const gold = arr(session.memory_points).map(rec).map((m) => ({
        text: str(m.memory_content),
        decoy: m.memory_source === 'interference',
        importance: Number(m.importance) || 0,
      }));
      const date = str(session.start_time) || str(session.start_time_point) || turns[0].at;
      return [{ key: `${user}:${i}`, user, name: nameOf(u), date, turns, gold }];
    });
  });
}

/** `n` conversations spread evenly over every person and over their whole timeline. */
export function spread<T>(all: T[], n: number): T[] {
  if (n <= 0 || n >= all.length) return all;
  return Array.from({ length: n }, (_, i) => all[Math.floor(((i + 0.5) * all.length) / n)]);
}

/**
 * Cut a conversation into pieces of at most `max` characters. A message and its reply stay together
 * when they fit. Nothing is dropped: a longer message is itself cut up.
 */
export function pieces(turns: Turn[], max: number): Turn[][] {
  const parts = turns.flatMap((t) => {
    const cuts = Math.ceil(t.text.length / max);
    return Array.from({ length: cuts }, (_, i) => ({ ...t, text: t.text.slice(i * max, (i + 1) * max) }));
  });
  const out: Turn[][] = [];
  let size = 0;
  parts.forEach((t, i) => {
    const reply = t.role === 'user' && parts[i + 1]?.role === 'assistant' ? parts[i + 1].text.length : 0;
    if (!out.length || size + t.text.length > max || (reply && size + t.text.length + reply > max)) {
      out.push([]);
      size = 0;
    }
    out[out.length - 1].push(t);
    size += t.text.length;
  });
  return out;
}

/** The text layout HaluMem's own scorer uses. */
export function transcript(c: Conversation): string {
  return c.turns.map((t) => `[${t.at}]${t.role}: ${t.text}${t.role === 'assistant' ? '\n' : ''}`).join('\n');
}
