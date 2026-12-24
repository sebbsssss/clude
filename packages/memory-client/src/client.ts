import { CludeError } from './error.js';
import type {
  AddOptions,
  Change,
  FilterOptions,
  FoundMemory,
  HistoryEntry,
  Memory,
  Message,
  Metadata,
  Owner,
  Page,
  PageOptions,
  Results,
  SearchOptions,
  Usage,
  User,
} from './types.js';

export interface ClientOptions {
  /** From https://clude.io/dashboard/api. Default: the environment variable CLUDE_API_KEY. */
  apiKey?: string;
  /** Default https://clude.io/api/v1 */
  baseUrl?: string;
  /** Milliseconds to wait for one answer. Default 60,000. */
  timeout?: number;
  /** How often a call is tried again when Clude is busy or cannot be reached. Default 2. */
  maxRetries?: number;
  /** Default: the `fetch` of your runtime. */
  fetch?: typeof fetch;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Json = Record<string, unknown>;

const OWNER_FIELDS = ['user_id', 'agent_id', 'app_id', 'run_id'];
const LONGEST_WAIT_MS = 60_000;

export class MemoryClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #timeout: number;
  readonly #maxRetries: number;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions = {}) {
    const apiKey = options.apiKey ?? (typeof process === 'undefined' ? undefined : process.env?.CLUDE_API_KEY);
    if (!apiKey) {
      throw new TypeError('No API key. Set CLUDE_API_KEY or pass { apiKey }. You get one at https://clude.io/dashboard/api');
    }
    this.#apiKey = apiKey;
    this.#baseUrl = (options.baseUrl ?? 'https://clude.io/api/v1').replace(/\/+$/, '');
    this.#timeout = options.timeout ?? 60_000;
    this.#maxRetries = options.maxRetries ?? 2;
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
  }

  /**
   * Reads a conversation and remembers what will matter later. A new fact replaces the one it makes
   * outdated. Send a text or the messages of your chat; instructions and tool results are skipped.
   */
  async add(messages: string | readonly Message[], options: AddOptions): Promise<Results<Change>> {
    return this.#call('POST', '/memories', { ...toWire(options), messages });
  }

  /** What Clude knows that helps with this question, best first. */
  async search(query: string, options: SearchOptions): Promise<Results<FoundMemory>> {
    return this.#call('POST', '/memories/search', { ...toWire(options), query });
  }

  /** One page of memories, newest first. */
  async list(options: FilterOptions & PageOptions): Promise<Page<Memory>> {
    return this.#call('GET', '/memories', toWire(options));
  }

  /** All memories, newest first, however many pages that takes. */
  async getAll(options: FilterOptions): Promise<Memory[]> {
    const all: Memory[] = [];
    for (let cursor: string | null | undefined; cursor !== null; ) {
      const page = await this.list({ ...options, limit: 100, ...(cursor ? { cursor } : {}) });
      all.push(...page.results);
      cursor = page.nextCursor;
    }
    return all;
  }

  async get(id: string): Promise<Memory> {
    return this.#call('GET', pathOf(id));
  }

  /** Changes the text or the metadata of a memory. */
  async update(id: string, changes: { memory?: string; metadata?: Metadata }): Promise<Memory> {
    return this.#call('PATCH', pathOf(id), toWire(changes));
  }

  /** Deletes a memory and its history for good. */
  async delete(id: string): Promise<{ deleted: number }> {
    return this.#call('DELETE', pathOf(id));
  }

  /** Deletes everything about a person, for good. Also takes an agent, app or run without a person. */
  async deleteAll(owner: Owner): Promise<{ deleted: number }> {
    return this.#call('DELETE', '/memories', toWire(owner));
  }

  /** What a memory said before, oldest first. */
  async history(id: string): Promise<Results<HistoryEntry>> {
    return this.#call('GET', `${pathOf(id)}/history`);
  }

  /** One page of the people you have memories of. */
  async users(options: PageOptions = {}): Promise<Page<User>> {
    return this.#call('GET', '/users', toWire(options));
  }

  /** What is used of this month and of your storage. */
  async usage(): Promise<Usage> {
    return this.#call('GET', '/usage');
  }

  /** GET and DELETE carry `sent` in the address, the others in the body. */
  async #call<T>(method: Method, path: string, sent: Json = {}): Promise<T> {
    const inAddress = method === 'GET' || method === 'DELETE';
    const url = this.#baseUrl + path + (inAddress ? queryOf(sent) : '');
    const request: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${this.#apiKey}`,
        'User-Agent': 'clude-memory-js/0.1.0',
        ...(inAddress ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(inAddress ? {} : { body: JSON.stringify(sent) }),
    };
    for (let retry = 0; ; retry++) {
      const { answer, error, wait } = await this.#try(url, request, retry);
      if (!error) return fromWire(answer) as T; // the shape is the API's promise
      if (wait === null || retry >= this.#maxRetries) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  /** One attempt. `wait` says after how many milliseconds another one makes sense, null = never. */
  async #try(url: string, request: RequestInit, retry: number): Promise<{ answer?: Json; error?: CludeError; wait: number | null }> {
    const backoff = 500 * 2 ** retry * (1 + Math.random() / 4);
    let response: Response;
    let body: unknown;
    try {
      response = await this.#fetch(url, { ...request, signal: AbortSignal.timeout(this.#timeout) });
      body = await response.json().catch((err: unknown) => {
        if (err instanceof SyntaxError) return undefined; // an error page of something in between
        throw err;
      });
    } catch (cause) {
      return { error: noAnswer(cause, this.#timeout), wait: backoff };
    }
    if (response.ok && isJson(body)) return { answer: body, wait: null };

    const { error: message, code } = isJson(body) ? body : {};
    const error = new CludeError(
      typeof message === 'string' ? message : `Clude answered with status ${response.status}`,
      typeof code === 'string' ? code : 'unavailable',
      response.status,
      response.headers.get('clude-request-id') ?? undefined,
    );
    const passing = response.status === 429 || response.status >= 500 || response.ok;
    const asked = Number(response.headers.get('retry-after')) * 1000;
    const wait = asked > 0 ? asked : backoff;
    return { error, wait: passing && wait <= LONGEST_WAIT_MS ? wait : null };
  }
}

function noAnswer(cause: unknown, timeout: number): CludeError {
  if (cause instanceof Error && cause.name === 'TimeoutError') {
    return new CludeError(`No answer from Clude within ${timeout / 1000} seconds`, 'timeout', undefined, undefined, { cause });
  }
  const hint = typeof document === 'undefined' ? '' : '. A web page cannot call Clude itself, because everybody could read your key there. Call it from your server';
  return new CludeError(`Clude cannot be reached${hint}`, 'connection', undefined, undefined, { cause });
}

function pathOf(id: string): string {
  if (!id) throw new TypeError('The id of the memory is missing');
  return `/memories/${encodeURIComponent(id)}`;
}

/**
 * userId -> user_id. Unknown options are sent along, so that Clude refuses a mistyped one instead of
 * nobody noticing. An id that is there but undefined is almost always a mistake, and leaving it out
 * would mean the memories of somebody else.
 */
function toWire(options: object | undefined): Json {
  const sent: Json = {};
  for (const [name, value] of Object.entries(options ?? {})) {
    const field = name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    if (value !== undefined && value !== null) sent[field] = value;
    else if (OWNER_FIELDS.includes(field)) throw new TypeError(`${name} is ${value}. Leave it out if you do not mean one`);
  }
  return sent;
}

/** user_id -> userId in the answer and in its results. Your metadata stays as it is. */
function fromWire(answer: Json = {}): Json {
  const { results, ...rest } = answer;
  const renamed = rename(rest);
  return Array.isArray(results) ? { results: results.map((r) => (isJson(r) ? rename(r) : r)), ...renamed } : renamed;
}

function rename(value: Json): Json {
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), inner]),
  );
}

function queryOf(sent: Json): string {
  const pairs = Object.entries(sent).map(([name, value]): [string, string] => [name, typeof value === 'object' ? JSON.stringify(value) : String(value)]);
  return pairs.length > 0 ? `?${new URLSearchParams(pairs).toString()}` : '';
}

function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
