import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hash } from './cases';
import { arr, rec, str } from './data';
import type { Question, Script } from './prompts';

// ============================================================
// The four models, and one careful way of asking them things.
//
// Every reply is saved the moment it lands, so a run that stops can be started
// again and carries on. A model that cannot be reached stops the run; it is
// never written down as a wrong answer.
// ============================================================

export interface Model {
  /** Short name, used in commands and file names. */
  id: string;
  label: string;
  /** Its name at the server. */
  name: string;
  url: string;
  hosted: boolean;
  native?: 'cludemem' | 'memreader';
  settings: Record<string, unknown>;
  /** Have the server hold the model to the reply format. */
  forceJson: boolean;
  /** Dollars per million tokens, in and out. Models on your own machine have none. */
  price?: { in: number; out: number };
}

const OWN = { url: process.env.LOCAL_URL ?? 'http://localhost:11434/v1', hosted: false };
const HOSTED = { url: process.env.HOSTED_URL ?? 'https://openrouter.ai/api/v1', hosted: true };
/** Unless told not to, Ollama makes Gemma 4 think first, with an extra line CludeMem never saw in training. */
const steady = { temperature: 0, seed: 1, reasoning_effort: 'none' };
/** GEMMA_MODEL=other-name and so on swaps a model without touching the code. */
const named = (id: string, usual: string): string => process.env[`${id.toUpperCase()}_MODEL`] ?? usual;

export const MODELS: Model[] = [
  { id: 'ours', label: 'CludeMem-E4B', name: named('ours', 'cludemem-e4b'), ...OWN, native: 'cludemem', settings: steady, forceJson: true },
  { id: 'gemma', label: 'plain Gemma 4 E4B', name: named('gemma', 'gemma4:e4b-it-q8_0'), ...OWN, settings: steady, forceJson: true },
  // Thinks before it answers, so it is run with its makers' settings and left to write its own reply.
  { id: 'memreader', label: 'MemReader-4B', name: named('memreader', 'memreader-4b'), ...OWN, native: 'memreader', settings: { temperature: 0.2, top_p: 0.95, seed: 1 }, forceJson: false },
  // Haiku 5.5 turns down any request that sets a temperature.
  { id: 'haiku', label: 'Claude Haiku 5.5', name: named('haiku', 'anthropic/claude-haiku-5.5'), ...HOSTED, settings: {}, forceJson: false, price: { in: 0.1, out: 0.5 } },
];

/** HaluMem's published results use GPT-4o, so scores here are read by the same judge. */
export const JUDGE: Model = {
  id: 'judge', label: 'GPT-4o', name: named('judge', 'openai/gpt-4o'), ...HOSTED, settings: { temperature: 0 }, forceJson: false, price: { in: 2.5, out: 10 },
};

/** Enough for a thinking model; short enough that one stuck in a loop gets cut off. */
const MAX_REPLY_TOKENS = 3000;
const PAUSES = (process.env.RETRY_SECONDS ?? '2,5,15,30,60').split(',').map(Number);

export interface Saved {
  key: string;
  /** Changes when the question or the settings do, so old replies are never mixed with new ones. */
  stamp: number;
  replies: string[];
  seconds: number;
  tokensIn: number;
  tokensOut: number;
}
export interface Item extends Script {
  key: string;
}

/** Something a person has to fix. The message is all they need to see. */
export class Stop extends Error {}

function requestBody(model: Model, q: Question): string {
  const format = { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: q.schema } } };
  return JSON.stringify({ model: model.name, messages: q.messages, max_tokens: MAX_REPLY_TOKENS, ...model.settings, ...(model.forceJson ? format : {}) });
}
function headers(model: Model): Record<string, string> {
  return { 'content-type': 'application/json', ...(model.hosted ? { authorization: `Bearer ${process.env.OPENROUTER_API_KEY ?? ''}` } : {}) };
}
const wait = (seconds: number): Promise<void> => new Promise((r) => setTimeout(r, seconds * 1000));

async function askOnce(model: Model, q: Question): Promise<{ reply: string; seconds: number; tokensIn: number; tokensOut: number }> {
  let trouble = '';
  let serverAnswered = false;
  for (const pause of [...PAUSES, 0]) {
    const started = performance.now();
    try {
      const res = await fetch(`${model.url}/chat/completions`, { method: 'POST', headers: headers(model), body: requestBody(model, q), signal: AbortSignal.timeout(300_000) });
      const body = await res.text();
      serverAnswered = res.status >= 500;
      if (res.ok) {
        const json = rec(JSON.parse(body));
        const choice = rec(arr(json.choices)[0]);
        if (choice.message) {
          const usage = rec(json.usage);
          return {
            reply: str(rec(choice.message).content),
            seconds: (performance.now() - started) / 1000,
            tokensIn: Number(usage.prompt_tokens) || 0,
            tokensOut: Number(usage.completion_tokens) || 0,
          };
        }
      } else if (res.status < 500 && res.status !== 429 && res.status !== 408) {
        throw new Stop(`${model.label} turned the request down (${res.status}): ${body.slice(0, 400)}`);
      }
      trouble = `${res.status} ${body.slice(0, 200)}`;
    } catch (e) {
      if (e instanceof Stop) throw e;
      serverAnswered = false;
      trouble = e instanceof Error ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ''}` : String(e);
    }
    if (pause) await wait(pause);
  }
  // A server that is up but fails on this one question every time: the model gave no answer to it.
  if (serverAnswered) {
    console.error(`  ${model.label}: no answer to one question after ${PAUSES.length + 1} tries (${trouble.trim()})`);
    return { reply: '', seconds: 0, tokensIn: 0, tokensOut: 0 };
  }
  throw new Stop(`${model.label} stopped answering (${trouble.trim()}). Everything so far is saved: run the same command again to carry on.`);
}

/** Marks the exact questions behind these replies. For a model that works in steps, that means going through them again. */
function stampOf(model: Model, item: Item, replies: string[]): number {
  const { next } = item;
  const steps = next ? replies.map((_, i) => next(replies.slice(0, i))) : [];
  const finished = !next || !next(replies);
  return hash([...item.questions, ...steps].map((q) => (q ? requestBody(model, q) : 'one reply too many')).join('\n') + (finished ? '' : 'unfinished'));
}

export function load(file: string): Map<string, Saved> {
  if (!existsSync(file)) return new Map();
  const lines = readFileSync(file, 'utf8').split('\n').flatMap((line): Saved[] => {
    try {
      const s = rec(JSON.parse(line));
      const [stamp, seconds, tokensIn, tokensOut] = [s.stamp, s.seconds, s.tokensIn, s.tokensOut].map(Number);
      return [{ key: str(s.key), stamp, replies: arr(s.replies).map(str), seconds, tokensIn, tokensOut }];
    } catch {
      return []; // a line cut short when a run was stopped
    }
  });
  return new Map(lines.map((s) => [s.key, s]));
}

/** The saved reply to exactly this question. A reply to an older wording, or from another model, does not count. */
export function replyTo(saved: Map<string, Saved>, model: Model, item: Item): Saved | undefined {
  const s = saved.get(item.key);
  return s?.stamp === stampOf(model, item, s?.replies ?? []) ? s : undefined;
}
export function unasked(saved: Map<string, Saved>, model: Model, items: Item[]): Item[] {
  return items.filter((item) => !replyTo(saved, model, item));
}

/** Ask every question that has no saved reply yet, a few at a time. */
export async function askAll(file: string, model: Model, items: Item[], parallel: number): Promise<Map<string, Saved>> {
  const saved = load(file);
  const due = unasked(saved, model, items);
  due.forEach((item) => saved.delete(item.key));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, [...saved.values()].map((s) => `${JSON.stringify(s)}\n`).join(''));
  renameSync(`${file}.tmp`, file);
  if (saved.size) console.log(`  ${saved.size.toLocaleString('en-US')} already done, ${due.length.toLocaleString('en-US')} to go`);

  const started = performance.now();
  let lastWord = started;
  let next = 0;
  let done = 0;
  let stop: unknown;
  const worker = async (): Promise<void> => {
    while (next < due.length && !stop) {
      const item = due[next++];
      const s: Saved = { key: item.key, stamp: 0, replies: [], seconds: 0, tokensIn: 0, tokensOut: 0 };
      const nextQuestion = (): Question | null => (item.next ? item.next(s.replies) : (item.questions[s.replies.length] ?? null));
      try {
        for (let q = nextQuestion(); q; q = nextQuestion()) {
          const r = await askOnce(model, q);
          s.replies.push(r.reply);
          s.seconds += r.seconds;
          s.tokensIn += r.tokensIn;
          s.tokensOut += r.tokensOut;
        }
      } catch (e) {
        stop ??= e;
        return;
      }
      s.stamp = stampOf(model, item, s.replies);
      appendFileSync(file, `${JSON.stringify(s)}\n`);
      saved.set(s.key, s);
      done++;
      const now = performance.now();
      if (now - lastWord > 30_000) {
        lastWord = now;
        const left = ((now - started) / done / 60_000) * (due.length - done);
        console.log(`  ${done.toLocaleString('en-US')} of ${due.length.toLocaleString('en-US')}, about ${Math.max(1, Math.round(left))} min left`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, due.length) }, worker));
  if (stop) throw stop;
  return saved;
}

/** Find a missing model or key now, not an hour into a run. */
export async function checkReady(models: Model[]): Promise<void> {
  if (models.some((m) => m.hosted) && !process.env.OPENROUTER_API_KEY) {
    throw new Stop(`Set OPENROUTER_API_KEY to reach ${models.filter((m) => m.hosted).map((m) => m.label).join(' and ')}.`);
  }
  for (const url of new Set(models.map((m) => m.url))) {
    let ids: string[];
    try {
      const res = await fetch(`${url}/models`, { signal: AbortSignal.timeout(30_000) });
      ids = arr(rec(await res.json()).data).map((m) => str(rec(m).id));
    } catch (e) {
      throw new Stop(`Nothing answers at ${url} (${e instanceof Error ? e.message : String(e)}).`);
    }
    for (const m of models.filter((x) => x.url === url && !ids.includes(x.name) && !ids.includes(`${x.name}:latest`))) {
      const family = m.name.split(/[/:-]/).filter((w) => w.length > 3);
      const near = ids.filter((id) => family.some((w) => id.includes(w))).slice(0, 8);
      throw new Stop(`${m.label} is not at ${url} under the name "${m.name}". Close names there: ${near.join(', ') || 'none'}. Set ${m.id.toUpperCase()}_MODEL to the right one.`);
    }
  }
}
