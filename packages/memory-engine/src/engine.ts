import { checkChanges } from './check-changes';
import { MemoryError } from './errors';
import { InOrder } from './in-order';
import { lookupPieces } from './lookup-pieces';
import { VECTOR_SIZE } from './types';
import type {
  AppliedChange,
  Embed,
  FindFacts,
  HistoryEntry,
  KnownMemory,
  ListRequest,
  Memory,
  MemoryStore,
  Message,
  Metadata,
  Owner,
  ScoredMemory,
  TokenUsage,
  WrittenChange,
} from './types';

export interface EngineOptions {
  store: MemoryStore;
  findFacts: FindFacts;
  /** null when no vector service is set up. Search then works on words only. */
  embed: Embed | null;
  /** A faster way to embed a question, when there is one. */
  embedQuery?: (text: string) => Promise<number[] | null>;
}

export interface AddRequest {
  owner: Owner;
  conversation: Message[];
  /** false stores every message as it is, without asking a model. */
  infer: boolean;
  metadata?: Metadata;
  /** The day of the conversation where it took place (YYYY-MM-DD). Today, if left out. */
  day?: string;
  instructions?: string;
  /** Told what each answer of the model used, also when the add fails in the end. */
  onTokens?: (used: TokenUsage) => void;
}

/** How many known facts are shown to the model next to a new conversation, and how long they are together. */
const KNOWN_MAX = 40;
const KNOWN_LENGTH = 16_000;
/** How often the model looks at further facts when somebody wants a lot forgotten. */
const ROUNDS_MAX = 10;
/** How many adds may be under way for one person. The next one is asked to come back in a moment. */
const WAITING_MAX = 5;
/** After this long the model has to be done. Callers wait a minute, then they would send the add again. */
const PATIENCE_MS = 45_000;
const NO_VECTOR = 'The service that compares meanings did not answer';

/** An add that has not been answered yet. */
interface RunningAdd {
  account: string;
  owner: Owner;
  /** Everything about this person was deleted in the meantime, so nothing may be stored any more. */
  overtaken: boolean;
  /** The step that is being stored right now. */
  writing?: Promise<unknown>;
}

export class MemoryEngine {
  private readonly inOrder = new InOrder(WAITING_MAX);
  private readonly running = new Set<RunningAdd>();

  constructor(private readonly options: EngineOptions) {}

  /** Learn from a conversation: store what is new, replace what is outdated, forget what was asked. */
  async add(account: string, request: AddRequest): Promise<AppliedChange[]> {
    const add: RunningAdd = { account, owner: request.owner, overtaken: false };
    this.running.add(add);
    try {
      return await (request.infer ? this.learn(add, request) : this.keepAsIs(add, request));
    } finally {
      this.running.delete(add);
    }
  }

  async search(
    account: string,
    request: { owner: Owner; query: string; metadata?: Metadata; limit: number; minScore: number },
  ): Promise<ScoredMemory[]> {
    return this.options.store.search(account, {
      owner: request.owner,
      query: request.query,
      embedding: await this.queryVector(request.query),
      metadata: request.metadata ?? null,
      limit: request.limit,
      minScore: request.minScore,
    });
  }

  list(account: string, request: ListRequest): Promise<Memory[]> {
    return this.options.store.list(account, request);
  }

  get(account: string, id: string): Promise<Memory | null> {
    return this.options.store.get(account, id);
  }

  /** Every version of a memory, oldest first. null when there is no such memory. */
  async history(account: string, id: string): Promise<HistoryEntry[] | null> {
    const memory = await this.options.store.get(account, id);
    if (!memory) return null;
    const changes = await this.options.store.history(account, id);
    return [
      { event: 'ADD', memory: changes[0]?.oldMemory ?? memory.memory, previousMemory: null, at: memory.createdAt },
      ...changes.map(
        (c): HistoryEntry => ({ event: 'UPDATE', memory: c.newMemory, previousMemory: c.oldMemory, at: c.changedAt }),
      ),
    ];
  }

  async update(account: string, id: string, change: { memory?: string; metadata?: Metadata }): Promise<Memory | null> {
    const memory = change.memory ?? null;
    // A vector costs money, so look first whether there is something to change.
    if (memory !== null && !(await this.options.store.get(account, id))) return null;
    const [embedding] = memory === null ? [null] : await this.vectors([memory]);
    return this.options.store.update(account, id, { memory, embedding, metadata: change.metadata ?? null });
  }

  delete(account: string, id: string): Promise<boolean> {
    return this.options.store.delete(account, id);
  }

  /**
   * Delete everything about one person (or one agent, app or run without a person). An add that
   * began earlier must not bring any of it back: it stores nothing more, and what it is storing right
   * now is waited for and then deleted too. Holds within one server process.
   */
  async deleteAll(account: string, owner: Owner): Promise<number> {
    const earlier = [...this.running].filter((add) => add.account === account && covers(owner, add.owner));
    for (const add of earlier) add.overtaken = true;
    await Promise.allSettled(earlier.map((add) => add.writing));
    return this.options.store.deleteAll(account, owner);
  }

  people(account: string, after: string, limit: number): Promise<{ userId: string; memories: number; lastAddedAt: string }[]> {
    return this.options.store.people(account, after, limit);
  }

  private learn(add: RunningAdd, request: AddRequest): Promise<AppliedChange[]> {
    const { account, owner } = add;
    const { conversation, metadata = {}, instructions, onTokens } = request;
    const signal = AbortSignal.timeout(PATIENCE_MS);
    // One after the other for all adds that may touch the same memories (see `known` in types.ts).
    const { userId, agentId, appId, runId } = owner;
    const queue = JSON.stringify(userId ? [account, userId] : [account, '', agentId, appId, runId]);

    return this.inOrder.run(queue, async () => {
      if (signal.aborted) throw new MemoryError('busy', 'The adds before this one took too long. Try again in a few seconds');
      const applied: AppliedChange[] = [];

      for (let round = 1; !add.overtaken; round++) {
        const { memories, more } = await this.whatIsKnown(account, owner, conversation);
        const proposed = await this.options.findFacts({
          conversation,
          known: memories,
          day: request.day ?? new Date().toISOString().slice(0, 10),
          about: owner.userId ? 'person' : 'agent',
          instructions,
          signal,
          onTokens,
        });
        let changes = checkChanges(proposed, memories);
        if (round > 1) changes = changes.filter((c) => c.op === 'forget');

        const vectors = await this.vectors(changes.flatMap((c) => (c.op === 'forget' ? [] : [c.memory])));
        let next = 0;
        const written = changes.map((c): WrittenChange => {
          if (c.op === 'forget') return { op: 'forget', id: c.target.id };
          const rest = { memory: c.memory, eventDate: c.eventDate, metadata, embedding: vectors[next++] };
          return c.op === 'add' ? { op: 'add', ...rest } : { op: 'replace', id: c.target.id, seen: c.target.memory, ...rest };
        });
        applied.push(...(await this.write(add, written)));

        // "Forget everything about my health" can also be about facts that were not shown yet.
        if (!more || !changes.some((c) => c.op === 'forget')) break;
        if (round === ROUNDS_MAX) {
          throw new MemoryError('too_long', 'There is more to forget than one add can do. Delete everything about the person instead');
        }
      }
      return applied;
    });
  }

  private async keepAsIs(add: RunningAdd, request: AddRequest): Promise<AppliedChange[]> {
    const texts = request.conversation.map((m) => m.content.trim()).filter((t) => t !== '');
    const vectors = await this.vectors(texts);
    const metadata = request.metadata ?? {};
    return this.write(add, texts.map((memory, i): WrittenChange => ({ op: 'add', memory, eventDate: null, metadata, embedding: vectors[i] })));
  }

  private async write(add: RunningAdd, changes: WrittenChange[]): Promise<AppliedChange[]> {
    if (changes.length === 0 || add.overtaken) return [];
    const writing = this.options.store.apply(add.account, add.owner, changes);
    add.writing = writing;
    return writing;
  }

  /** Everything known about the person when that is little, otherwise what is closest to the conversation. */
  private async whatIsKnown(account: string, owner: Owner, conversation: Message[]): Promise<{ memories: KnownMemory[]; more: boolean }> {
    const { store, embed } = this.options;
    const newest = limited(await store.known(account, owner, KNOWN_MAX));
    if (!newest.more || !embed) return newest;
    const near = (await this.vectors(lookupPieces(conversation))).filter((v) => v !== null);
    return near.length > 0 ? limited(await store.known(account, owner, KNOWN_MAX, near)) : newest;
  }

  private async queryVector(query: string): Promise<number[] | null> {
    const { embed, embedQuery } = this.options;
    if (!embed) return null;
    if (!embedQuery) return (await this.vectors([query]))[0];
    return checkVector(await embedQuery(query));
  }

  /**
   * Vectors for all texts or an error. A fact stored without its vector could never be found by
   * meaning, and nobody would notice, so a failed vector fails the call.
   */
  private async vectors(texts: string[]): Promise<(number[] | null)[]> {
    const { embed } = this.options;
    if (!embed) return texts.map(() => null);
    if (texts.length === 0) return [];
    let vectors: (number[] | null)[];
    try {
      vectors = await embed(texts);
    } catch (err) {
      throw new MemoryError('unavailable', NO_VECTOR, { cause: err });
    }
    return texts.map((_, i) => checkVector(vectors[i] ?? null));
  }
}

/** As many as fit into one question to the model. Long texts would make every add expensive. */
function limited({ memories, more }: { memories: KnownMemory[]; more: boolean }): { memories: KnownMemory[]; more: boolean } {
  let room = KNOWN_LENGTH;
  const fitting = memories.filter(({ memory }) => {
    if (memory.length > room) return false;
    room -= memory.length;
    return true;
  });
  return { memories: fitting, more: more || fitting.length < memories.length };
}

/** Whether a deletion under these names takes what belongs to `owner`. The same rule as in the database. */
function covers(names: Owner, owner: Owner): boolean {
  return (
    names.userId === owner.userId &&
    (names.agentId === '' || names.agentId === owner.agentId) &&
    (names.appId === '' || names.appId === owner.appId) &&
    (names.runId === '' || names.runId === owner.runId)
  );
}

function checkVector(vector: number[] | null): number[] {
  if (!vector) throw new MemoryError('unavailable', NO_VECTOR);
  if (vector.length !== VECTOR_SIZE) {
    throw new MemoryError(
      'unavailable',
      `The vector service returns ${vector.length} numbers per text, but the database stores ${VECTOR_SIZE}`,
    );
  }
  return vector;
}
