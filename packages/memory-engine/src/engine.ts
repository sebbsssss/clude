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
}

export interface AddResult {
  changes: AppliedChange[];
  usage: TokenUsage;
}

/** How many known facts are shown to the model next to a new conversation. */
const KNOWN_MAX = 40;
/** How many adds may be under way for one person. The next one is asked to come back in a moment. */
const WAITING_MAX = 5;
const NO_VECTOR = 'The service that compares meanings did not answer';

export class MemoryEngine {
  private readonly inOrder = new InOrder(WAITING_MAX);

  constructor(private readonly options: EngineOptions) {}

  /** Learn from a conversation: store what is new, replace what is outdated, forget what was asked. */
  async add(account: string, request: AddRequest): Promise<AddResult> {
    if (!request.infer) return this.addAsIs(account, request);
    const { owner, conversation } = request;
    const person = JSON.stringify([account, owner.userId, owner.agentId, owner.appId]);

    return this.inOrder.run(person, async () => {
      const known = await this.whatIsKnown(account, owner, conversation);
      const { changes: proposed, usage } = await this.options.findFacts({
        conversation,
        known,
        day: request.day ?? new Date().toISOString().slice(0, 10),
        about: owner.userId ? 'person' : 'agent',
        instructions: request.instructions,
      });

      const changes = checkChanges(proposed, known);
      if (changes.length === 0) return { changes: [], usage };

      const vectors = await this.vectors(changes.flatMap((c) => (c.op === 'forget' ? [] : [c.memory])));
      const metadata = request.metadata ?? {};
      let next = 0;
      const written = changes.map((c): WrittenChange => {
        if (c.op === 'forget') return { op: 'forget', id: c.target.id };
        const rest = { memory: c.memory, eventDate: c.eventDate, metadata, embedding: vectors[next++] };
        return c.op === 'add' ? { op: 'add', ...rest } : { op: 'replace', id: c.target.id, seen: c.target.memory, ...rest };
      });
      return { changes: await this.options.store.apply(account, owner, written), usage };
    });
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
    const [embedding = null] = change.memory === undefined ? [] : await this.vectors([change.memory]);
    return this.options.store.update(account, id, {
      memory: change.memory ?? null,
      embedding,
      metadata: change.metadata ?? null,
    });
  }

  delete(account: string, id: string): Promise<boolean> {
    return this.options.store.delete(account, id);
  }

  /** Delete everything about one person (or one agent, app or run without a person). */
  deleteAll(account: string, owner: Owner): Promise<number> {
    return this.options.store.deleteAll(account, owner);
  }

  people(account: string, after: string, limit: number): Promise<{ userId: string; memories: number; lastAddedAt: string }[]> {
    return this.options.store.people(account, after, limit);
  }

  private async addAsIs(account: string, request: AddRequest): Promise<AddResult> {
    const texts = request.conversation.map((m) => m.content.trim()).filter((t) => t !== '');
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    if (texts.length === 0) return { changes: [], usage };
    const vectors = await this.vectors(texts);
    const changes = texts.map(
      (memory, i): WrittenChange => ({
        op: 'add',
        memory,
        eventDate: null,
        metadata: request.metadata ?? {},
        embedding: vectors[i],
      }),
    );
    return { changes: await this.options.store.apply(account, request.owner, changes), usage };
  }

  /** Everything known about the person when that is little, otherwise what is closest to the conversation. */
  private async whatIsKnown(account: string, owner: Owner, conversation: Message[]): Promise<KnownMemory[]> {
    const { store, embed } = this.options;
    const first = await store.known(account, owner, KNOWN_MAX);
    if (!first.more || !embed) return first.memories;
    const vectors = await this.vectors(lookupPieces(conversation));
    const near = vectors.filter((v) => v !== null);
    return near.length > 0 ? (await store.known(account, owner, KNOWN_MAX, near)).memories : first.memories;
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
