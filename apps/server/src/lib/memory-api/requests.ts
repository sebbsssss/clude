/**
 * What a customer may send. A field we do not know is refused, not ignored: a mistyped `user_id`
 * must never turn into a search or a delete for somebody else.
 */
import { z } from 'zod';
import { cleanDate, cut, storable } from '@clude/memory-engine';
import type { Message, Metadata, Owner } from '@clude/memory-engine';
import { ApiError } from './api-error.js';

const MAX_CONVERSATION = 32_000;
const MAX_MESSAGES = 200;
const MAX_MEMORY = 8_000;
const MAX_METADATA = 4_096;

// ── Building blocks ──────────────────────────────────────────────────────────────────────────────

const ID_RULE = 'must be a text of 1 to 200 characters without a space at the start or end';
const id = z
  .union([z.string(), z.number().int()], ID_RULE)
  .transform(String)
  .refine((v) => v !== '' && v.length <= 200 && v === v.trim() && v === storable(v), ID_RULE);
const ids = { user_id: id.optional(), agent_id: id.optional(), app_id: id.optional(), run_id: id.optional() };
type Ids = { user_id?: string; agent_id?: string; app_id?: string; run_id?: string };

const METADATA_RULE = 'must be an object of at most 4 KB';
const metadata = z.record(z.string(), z.unknown(), METADATA_RULE).refine(fits, METADATA_RULE);

const text = (max: number) =>
  z
    .string(`must be a text of 1 to ${max.toLocaleString('en-US')} characters`)
    .transform((v) => storable(v).trim())
    .refine((v) => v !== '' && v.length <= max, `must be a text of 1 to ${max.toLocaleString('en-US')} characters`);

const LIMIT_RULE = 'must be a whole number from 1 to 100';
const limit = z.number(LIMIT_RULE).int(LIMIT_RULE).min(1, LIMIT_RULE).max(100, LIMIT_RULE);

/** Small enough, and nothing in it that the database cannot store. */
function fits(value: Metadata): boolean {
  try {
    return JSON.stringify(value).length <= MAX_METADATA && isStorable(value);
  } catch {
    return false; // nested thousands of levels deep
  }
}

function isStorable(value: unknown): boolean {
  if (typeof value === 'string') return value === storable(value);
  if (typeof value !== 'object' || value === null) return true;
  return Object.entries(value).every(([key, inner]) => isStorable(key) && isStorable(inner));
}

function ownerOf(value: Ids): Owner {
  const owner = {
    userId: value.user_id ?? '',
    agentId: value.agent_id ?? '',
    appId: value.app_id ?? '',
    runId: value.run_id ?? '',
  };
  if (Object.values(owner).every((name) => name === '')) {
    throw refused('Say whose memory this is: send at least one of user_id, agent_id, app_id or run_id');
  }
  return owner;
}

function refused(problem: string): ApiError {
  return new ApiError(400, 'invalid_request', problem);
}

function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  const path = issue.path.reduce<string>((at, key) => (typeof key === 'number' ? `${at}[${key}]` : at ? `${at}.${String(key)}` : String(key)), '');
  const problem =
    issue.code === 'unrecognized_keys' ? `Unknown field: ${cut(issue.keys.join(', '), 200)}`
    : path === '' ? 'Send a JSON object'
    : `${path} ${issue.message}`;
  throw refused(problem);
}

// ── Adding ───────────────────────────────────────────────────────────────────────────────────────

/** Chat messages as OpenAI and Anthropic write them. Their extra fields are allowed and not used. */
const message = z.looseObject(
  {
    role: z.string('must be a text such as "user" or "assistant"'),
    content: z.unknown(),
    name: z.string('must be a text').max(100, 'must have at most 100 characters').nullish(),
  },
  'must be an object with "role" and "content"',
);
const MESSAGES_RULE = `must be a text or a list of 1 to ${MAX_MESSAGES} messages`;

const addBody = z.strictObject({
  messages: z.preprocess(
    (v) => (typeof v === 'string' ? [{ role: 'user', content: v }] : v),
    // The length first. Looking into half a million entries would keep the server from doing anything else.
    z.array(z.unknown(), MESSAGES_RULE).min(1, MESSAGES_RULE).max(MAX_MESSAGES, MESSAGES_RULE).pipe(z.array(message)),
  ),
  ...ids,
  metadata: metadata.optional(),
  infer: z.boolean('must be true or false').default(true),
  instructions: text(1_500).optional(),
  timestamp: z.union([z.number(), z.string()], 'must be a date').optional(),
});

/** Who only instructs the model or answers for a tool. What they say is not about the person. */
const NOT_A_SPEAKER = ['system', 'developer', 'tool', 'function'];
const TEXT_PARTS = ['text', 'input_text', 'output_text'];
/** Has a text too, but one that the model kept to itself. */
const THOUGHTS = ['reasoning', 'reasoning_text', 'thinking'];
const part = z.looseObject({ type: z.string().optional(), text: z.string().optional() });
/** What an assistant's message can consist of instead of words. */
const WORDLESS = ['tool_calls', 'function_call', 'refusal', 'audio'];

/**
 * What was said in one message. Pictures, tool calls and the like hold no words and are skipped. But
 * a message we cannot read is refused: otherwise a typing mistake would look like small talk.
 */
function wordsIn(sent: z.infer<typeof message>, at: string): string {
  const { content } = sent;
  if (typeof content === 'string') return content;
  if (sent.role === 'assistant' && (content === null || (content === undefined && WORDLESS.some((field) => sent[field])))) return '';
  if (!Array.isArray(content)) throw refused(`${at}.content must be a text or a list of parts`);

  const words: string[] = [];
  let unknown: string | undefined;
  for (const [i, raw] of content.entries()) {
    const read = part.safeParse(raw);
    if (!read.success) throw refused(`${at}.content[${i}] must be an object such as { "type": "text", "text": "Hello" }`);
    const { type = 'text', text: said } = read.data;
    if (TEXT_PARTS.includes(type)) {
      if (said === undefined) throw refused(`${at}.content[${i}] needs a "text"`);
      words.push(said);
    } else if (said !== undefined && !THOUGHTS.includes(type)) {
      unknown ??= `${at}.content[${i}].type "${cut(type, 40)}" is not known. The type of a text is "text"`;
    }
  }
  if (words.length === 0 && unknown) throw refused(unknown);
  return words.join('\n');
}

export interface Add {
  owner: Owner;
  /** Only what people and the assistant said. Can be empty. */
  conversation: Message[];
  metadata?: Metadata;
  infer: boolean;
  instructions?: string;
  day?: string;
}

export function readAdd(body: unknown): Add {
  const sent = check(addBody, body);
  const owner = ownerOf(sent);

  const conversation = sent.messages.flatMap((one, i): Message[] => {
    const { role, name } = one;
    if (NOT_A_SPEAKER.includes(role)) return [];
    if (role !== 'user' && role !== 'assistant') throw refused(`messages[${i}].role must be "user" or "assistant"`);
    const said = storable(wordsIn(one, `messages[${i}]`)).trim();
    return said === '' ? [] : [{ role, content: said, ...(name ? { name } : {}) }];
  });

  if (conversation.reduce((sum, m) => sum + m.content.length, 0) > MAX_CONVERSATION) {
    throw new ApiError(413, 'too_large', 'A conversation can have 32,000 characters. Send it in parts, oldest first');
  }
  const tooLong = sent.infer ? -1 : conversation.findIndex((m) => m.content.length > MAX_MEMORY);
  if (tooLong >= 0) {
    throw refused('With "infer": false every message becomes a memory, and a memory can have 8,000 characters');
  }
  return {
    owner,
    conversation,
    metadata: sent.metadata,
    infer: sent.infer,
    instructions: sent.instructions,
    day: sent.timestamp === undefined ? undefined : dayOf(sent.timestamp),
  };
}

/** The calendar day where the conversation took place: "2026-05-08T23:30:00-07:00" is the 8th. */
function dayOf(timestamp: number | string): string {
  let day: string | null = null;
  if (typeof timestamp === 'string') {
    if (!Number.isNaN(Date.parse(timestamp))) day = cleanDate(timestamp.slice(0, 10));
  } else {
    // Seconds since 1970, or milliseconds when the number is too large for seconds.
    const at = new Date(Math.abs(timestamp) < 1e11 ? timestamp * 1000 : timestamp);
    if (!Number.isNaN(at.getTime())) day = cleanDate(at.toISOString().slice(0, 10));
  }
  if (!day) {
    throw refused('timestamp must be a date such as "2026-05-08T14:30:00+02:00" or a number of seconds since 1970');
  }
  return day;
}

// ── Finding, changing, deleting ──────────────────────────────────────────────────────────────────

const SCORE_RULE = 'must be a number from 0 to 1';
const searchBody = z.strictObject({
  query: text(2_000),
  ...ids,
  metadata: metadata.optional(),
  limit: limit.default(10),
  min_score: z.number(SCORE_RULE).min(0, SCORE_RULE).max(1, SCORE_RULE).default(0),
});

export function readSearch(body: unknown): { owner: Owner; query: string; metadata?: Metadata; limit: number; minScore: number } {
  const { query, metadata: filter, limit: max, min_score: minScore, ...names } = check(searchBody, body);
  return { owner: ownerOf(names), query, metadata: filter, limit: max, minScore };
}

const changeBody = z.strictObject({ memory: text(MAX_MEMORY).optional(), metadata: metadata.optional() });

export function readChange(body: unknown): { memory?: string; metadata?: Metadata } {
  const change = check(changeBody, body);
  if (change.memory === undefined && change.metadata === undefined) {
    throw refused('Send the new "memory", the new "metadata", or both');
  }
  return change;
}

/** In an address everything is text, so numbers and objects are read from it first. */
const fromText = <T>(schema: z.ZodType<T>, rule: string) =>
  z.string(rule).transform((v, ctx) => {
    try {
      const parsed = schema.safeParse(JSON.parse(v));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON: refused below like any other wrong value.
    }
    ctx.addIssue(rule);
    return z.NEVER;
  });

const pageQuery = { limit: fromText(limit, LIMIT_RULE).default(50), cursor: z.string('must be the next_cursor of the page before').optional() };
const listQuery = z.strictObject({ ...ids, metadata: fromText(metadata, 'must be a JSON object of at most 4 KB').optional(), ...pageQuery });

export function readList(query: unknown): {
  owner: Owner;
  metadata: Metadata | null;
  limit: number;
  before: { createdAt: string; id: string } | null;
} {
  const { metadata: filter, limit: max, cursor, ...names } = check(listQuery, query);
  const place = cursor === undefined ? null : readCursor(cursor, z.tuple([z.iso.datetime({ offset: true }), z.uuid()]));
  return { owner: ownerOf(names), metadata: filter ?? null, limit: max, before: place && { createdAt: place[0], id: place[1] } };
}

const peopleQuery = z.strictObject(pageQuery);

export function readPeople(query: unknown): { limit: number; after: string } {
  const { limit: max, cursor } = check(peopleQuery, query);
  return { limit: max, after: cursor === undefined ? '' : readCursor(cursor, z.string().min(1)) };
}

const deleteQuery = z.strictObject(ids);

export function readDeleteAll(query: unknown): Owner {
  return ownerOf(check(deleteQuery, query));
}

/** The id in an address. Anything that cannot be an id is simply not found. */
export function readMemoryId(raw: string): string {
  if (!z.uuid().safeParse(raw).success) throw notFound();
  return raw;
}

export function notFound(): ApiError {
  return new ApiError(404, 'not_found', 'There is no such memory');
}

// ── Pages ────────────────────────────────────────────────────────────────────────────────────────

/** Where the next page starts, packed so that nobody has to look inside. */
export function writeCursor(place: string | string[]): string {
  return Buffer.from(JSON.stringify(place)).toString('base64url');
}

function readCursor<T>(cursor: string, shape: z.ZodType<T>): T {
  try {
    const parsed = shape.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    if (parsed.success) return parsed.data;
  } catch {
    // Not one of ours: refused below.
  }
  throw refused('cursor must be the next_cursor of the page before');
}
