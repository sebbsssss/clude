import { existsSync, readFileSync } from 'node:fs';
import { ROUTER_SYSTEM, buildRouterPayload, parseRouterReply } from '../../../packages/brain/src/memory/reconcile-prompt';
import type { UpdateCase } from './cases';
import type { Turn } from './data';
import { arr, rec, str } from './data';

// ============================================================
// How each model is asked, and how its reply is read.
//
// Every model gets the same plain question ("shared"). Models that were trained
// on a format of their own are also asked in that format ("native"), so nobody
// loses for being asked the wrong way.
// ============================================================

export interface Message {
  role: 'system' | 'user';
  content: string;
}
export interface Question {
  messages: Message[];
  /** The reply format. Only sent to models whose settings ask for it. */
  schema: object;
}
export interface Facts {
  facts: string[];
  broken: boolean;
}
export interface Decision {
  op: 'add' | 'update' | 'noop';
  target: number | null;
  broken: boolean;
}
export interface Style {
  /** null when the piece holds nothing this model reads. */
  capture(name: string, turns: Turn[]): Question | null;
  /** Missing when the model has no format of its own for this job. */
  decide?: (c: UpdateCase) => { questions: Question[]; read: (replies: string[]) => Decision };
}

const text = { type: 'string' };
const object = (properties: Record<string, object>): object => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const listOf = (key: string, item: Record<string, object>): object => object({ [key]: { type: 'array', items: object(item) } });

function question(system: string, user: string, schema: object): Question {
  return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], schema };
}

// ── Reading replies ─────────────────────────────────────────

/** Thinking out loud is not part of the answer. An unfinished thought means there is no answer. */
function answerOf(reply: string): string {
  return reply.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
}

export function parseJson(reply: string): unknown {
  const body = answerOf(reply);
  for (const candidate of [body, /[{[][\s\S]*[}\]]/.exec(body)?.[0]]) {
    try {
      return JSON.parse(candidate ?? '');
    } catch {
      // try the next reading
    }
  }
  return undefined;
}

const LISTS = ['memories', 'memory list', 'memory_list', 'facts'];
const FACT = ['content', 'value', 'text', 'memory', 'fact'];

/** The facts in a reply, whichever of the known layouts it uses. A cut-off reply keeps what it finished. */
export function readFacts(reply: string): Facts {
  const json = parseJson(reply);
  const list = Array.isArray(json) ? json : LISTS.map((k) => rec(json)[k]).find(Array.isArray);
  if (list) {
    const facts = arr(list).map((m) => str(m) || FACT.map((k) => str(rec(m)[k])).find(Boolean) || '');
    return { facts: facts.filter(Boolean), broken: false };
  }
  const finished = answerOf(reply).matchAll(/"(?:content|value)"\s*:\s*("(?:[^"\\]|\\.)*")/g);
  return { facts: [...finished].map((m) => str(parseJson(m[1]))).filter(Boolean), broken: true };
}

// ── The shared question ─────────────────────────────────────

const CAPTURE = `You keep the long-term memory of an AI assistant. Read the conversation and write down every lasting fact about the user: who they are, their work, money, health, relationships, plans, likes and dislikes, what happened to them, and anything that changed.
- One fact per entry. Each must make sense on its own: use the user's name, and give dates, amounts and reasons when they are stated.
- Miss nothing the user said about themselves, even in passing.
- Leave out anything only the assistant claimed and the user did not confirm.
Reply with JSON only: {"memories":[{"content":"..."}]}. If there is nothing to keep, reply {"memories":[]}.`;

export const shared: Style = {
  capture: (name, turns) =>
    question(
      CAPTURE,
      turns.map((t) => `[${t.at}] ${t.role === 'user' ? name : 'Assistant'}: ${t.text}`).join('\n'),
      listOf('memories', { content: text }),
    ),

  // Word for word what the product asks (packages/brain/src/memory/reconcile-prompt.ts), read by the product's own check.
  decide: (c) => ({
    questions: [
      question(
        ROUTER_SYSTEM,
        buildRouterPayload(
          { summary: c.fact.text, eventDate: c.fact.date },
          c.candidates.map((k) => ({ id: k.id, summary: k.text, eventDate: k.date })),
        ),
        object({ op: { type: 'string', enum: ['add', 'update', 'noop'] }, targetId: { type: ['integer', 'null'] }, reason: text }),
      ),
    ],
    read: ([reply]) => {
      const d = parseRouterReply(answerOf(reply), new Set(c.candidates.map((k) => k.id)), '');
      return { op: d.op, target: d.targetId, broken: d.reason.startsWith('router_') };
    },
  }),
};

// ── CludeMem's own format: cludemem/data-engine ─────────────

/**
 * CHECK BEFORE A RUN THAT COUNTS: this is the pair layout in data-engine/derive.ts, older memory
 * first and no dates. Compare it with one real training row and match that row exactly.
 */
const pair = (older: string, newer: string): string => `Memory A [f1]: ${older}\nMemory B [f2]: ${newer}`;

const cludemem: Style = {
  capture: (name, turns) => {
    const said = turns.filter((t) => t.role === 'user').map((t) => `${name}: ${t.text.replace(/\s+/g, ' ')}`);
    if (!said.length) return null;
    return question(
      'Extract atomic memories from the text. Output JSON: {memories:[{content, summary, type}]}.',
      said.join('\n'),
      listOf('memories', { content: text, summary: text, type: text }),
    );
  },

  // Trained on two memories at a time, so each old fact is its own question. The surest "it is replaced" wins.
  decide: (c) => ({
    questions: c.candidates.map((k) =>
      question(
        'Decide how the two memories relate. Output JSON: {verdict, resolution, weaker_id, confidence}.',
        pair(k.text, c.fact.text),
        object({
          verdict: { type: 'string', enum: ['supersedes', 'contradicts', 'duplicate', 'consistent'] },
          resolution: text,
          weaker_id: { type: ['string', 'null'] },
          confidence: { type: 'number' },
        }),
      ),
    ),
    read: (replies) => {
      const verdicts = replies.map((reply, i) => {
        const v = rec(parseJson(reply));
        return { id: c.candidates[i].id, says: str(v.verdict), weaker: v.weaker_id, sure: Number(v.confidence) || 0 };
      });
      const broken = verdicts.some((v) => !v.says);
      const [replaced] = verdicts
        .filter((v) => (v.says === 'supersedes' || v.says === 'contradicts') && v.weaker !== 'f2')
        .sort((a, b) => b.sure - a.sure);
      if (replaced) return { op: 'update', target: replaced.id, broken };
      const same = verdicts.find((v) => v.says === 'duplicate');
      return same ? { op: 'noop', target: same.id, broken } : { op: 'add', target: null, broken };
    },
  }),
};

// ── MemReader's own format: read from a MemOS checkout ──────

/** MemReader as MemOS runs it. It has no question of its own for "does this replace that?". */
function memreader(memosDir: string): Style | null {
  const file = `${memosDir}/src/memos/templates/mem_reader_prompts.py`;
  const prompt = existsSync(file) ? /^SIMPLE_STRUCT_MEM_READER_PROMPT = """([\s\S]*?)"""/m.exec(readFileSync(file, 'utf8'))?.[1] : undefined;
  if (!prompt) return null;
  return {
    capture: (_name, turns) => {
      const lines = turns.map((t) => `${t.role}: [${t.at}]: ${t.text}\n`).join('');
      const content = prompt.replace('${custom_tags_prompt}', '').replace('${conversation}', () => lines);
      const item = { key: text, memory_type: text, value: text, tags: { type: 'array', items: text } };
      return { messages: [{ role: 'user', content }], schema: listOf('memory list', item) };
    },
  };
}

export function nativeStyle(name: 'cludemem' | 'memreader', memosDir: string): Style | null {
  return name === 'cludemem' ? cludemem : memreader(memosDir);
}
