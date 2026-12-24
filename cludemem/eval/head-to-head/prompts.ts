import { ROUTER_SYSTEM, buildRouterPayload, parseRouterReply } from '../../../packages/brain/src/memory/reconcile-prompt';
import type { UpdateCase } from './cases';
import { overlap, words } from './cases';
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
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}
export interface Question {
  messages: Message[];
  /** The reply format. Only sent to models whose settings ask for it. */
  schema: object;
}
export interface Script {
  questions: Question[];
  /** For a model that works in steps: what to say after these replies, or null when it is finished. */
  next?: (replies: string[]) => Question | null;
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
  /** One conversation, cut into pieces a model can read at once. */
  capture(name: string, pieces: Turn[][]): Script;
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

/** The tools a reply calls, with or without their tags. */
function toolCalls(reply: string): { name: string; args: Record<string, unknown> }[] {
  const body = answerOf(reply);
  const tagged = [...body.matchAll(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g)].map((m) => m[1]);
  return (tagged.length ? tagged : [body]).flatMap((call) => {
    const { name, arguments: args } = rec(parseJson(call));
    return str(name) && args ? [{ name: str(name), args: rec(args) }] : [];
  });
}

const LISTS = ['memories', 'memory list', 'memory_list', 'facts'];
const FACT = ['content', 'value', 'text', 'memory', 'fact'];

/** The facts in a reply, whichever of the known layouts it uses. A cut-off reply keeps what it finished. */
export function readFacts(reply: string): Facts {
  const calls = toolCalls(reply);
  if (calls.length) {
    // Looking something up, waiting and ignoring are all fair answers. Only "add" holds facts.
    const added = calls.filter((c) => c.name === 'add_memory').map((c) => readFacts(JSON.stringify(c.args)));
    return { facts: added.flatMap((a) => a.facts), broken: added.some((a) => a.broken) };
  }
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
  capture: (name, pieces) => ({
    questions: pieces.map((turns) =>
      question(
        CAPTURE,
        turns.map((t) => `[${t.at}] ${t.role === 'user' ? name : 'Assistant'}: ${t.text}`).join('\n'),
        listOf('memories', { content: text }),
      ),
    ),
  }),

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
  capture: (name, pieces) => ({
    questions: pieces
      .map((turns) => turns.filter((t) => t.role === 'user').map((t) => `${name}: ${t.text.replace(/\s+/g, ' ')}`))
      .filter((said) => said.length)
      .map((said) =>
        question(
          'Extract atomic memories from the text. Output JSON: {memories:[{content, summary, type}]}.',
          said.join('\n'),
          listOf('memories', { content: text, summary: text, type: text }),
        ),
      ),
  }),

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

// ── MemReader's own way: one tool per turn ──────────────────

// Word for word from its model card, in the layout of its chat template:
// https://huggingface.co/IAAR-Shanghai/MemReader-4B-thinking (Apache 2.0)
const MEMREADER = `You are a memory extraction agent. Your job is to analyze conversations and decide what information is worth storing in long-term memory.

Available actions (call exactly one per turn):
- search_memory: Search existing memories for context
- add_memory: Extract and store valuable facts, preferences, or events
- buffer_memory: Accumulate this turn and wait for more context
- ignore_memory: Nothing worth storing

Guidelines:
- Store specific, verifiable facts
- Do not store generic greetings, chitchat, or vague statements
- UserMemory: personal attributes or preferences about the user
- LongTermMemory: facts, events, or shared knowledge from the conversation
- If unsure whether information already exists, call search_memory first

# Tools

You may call one or more functions to assist with the user query.

You are provided with function signatures within <tools></tools> XML tags:
<tools>
{"type": "function", "function": {"name": "search_memory", "description": "Search historical memories for context.", "parameters": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}}}
{"type": "function", "function": {"name": "add_memory", "description": "Extract and store memories.", "parameters": {"type": "object", "properties": {"memory_list": {"type": "array", "items": {"type": "object", "properties": {"key": {"type": "string"}, "memory_type": {"type": "string", "enum": ["LongTermMemory", "UserMemory"]}, "value": {"type": "string"}, "tags": {"type": "array", "items": {"type": "string"}}}, "required": ["key", "memory_type", "value", "tags"]}}, "summary": {"type": "string"}}, "required": ["memory_list", "summary"]}}}
{"type": "function", "function": {"name": "buffer_memory", "description": "Buffer for later processing.", "parameters": {"type": "object", "properties": {"reason": {"type": "string"}}, "required": ["reason"]}}}
{"type": "function", "function": {"name": "ignore_memory", "description": "Ignore low-value content.", "parameters": {"type": "object", "properties": {"reason": {"type": "string"}}, "required": ["reason"]}}}
</tools>

For each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:
<tool_call>
{"name": <function-name>, "arguments": <args-json-object>}
</tool_call>`;

/** Look-ups per piece. A model that only ever searches has to move on. */
const LOOK_UPS = 3;

/**
 * Plays the other side of MemReader's tools. A search finds what it wrote down earlier in this conversation. A piece
 * it holds back is shown again with the next one, or at the end with word that nothing more is coming.
 */
function memreaderNext(pieces: Turn[][]): (replies: string[]) => Question | null {
  const said = pieces.map((turns) => turns.map((t) => `[${t.role}]: ${t.text}`).join('\n'));
  const open = (conversation: string): Message[] => [
    { role: 'system', content: MEMREADER },
    { role: 'user', content: `Please analyze the following conversation and decide what to store:\n\n${conversation}` },
  ];
  return (replies) => {
    const known: string[] = [];
    let held: string[] = [];
    let piece = 0;
    let lookUps = 0;
    let ended = false;
    let messages = said.length ? open(said[0]) : [];
    for (const reply of replies) {
      const { name, args } = toolCalls(reply)[0] ?? { name: '', args: {} };
      const last = piece === said.length - 1;
      let result: object | null = null;
      if (name === 'search_memory' && lookUps++ < LOOK_UPS) {
        const query = words(str(args.query));
        result = { memories: known.filter((k) => overlap(query, words(k)) > 0).slice(-5) };
      } else if (name === 'buffer_memory' && last && !ended) {
        ended = true;
        result = { status: 'The conversation has ended. No more context will follow.' };
      }
      if (result) {
        messages = [...messages, { role: 'assistant', content: reply }, { role: 'tool', content: JSON.stringify(result) }];
        continue;
      }
      known.push(...readFacts(reply).facts);
      held = name === 'buffer_memory' ? [...held, said[piece]] : [];
      piece++;
      lookUps = 0;
      messages = open([...held, said[piece]].join('\n'));
    }
    return piece < said.length ? { messages, schema: {} } : null;
  };
}

/** It has no way of its own to ask "does this replace that?". */
const memreader: Style = { capture: (_name, pieces) => ({ questions: [], next: memreaderNext(pieces) }) };

export const native: Record<'cludemem' | 'memreader', Style> = { cludemem, memreader };
