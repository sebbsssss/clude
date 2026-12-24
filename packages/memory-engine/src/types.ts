/** Whose memory this is. An empty string means "not given". */
export interface Owner {
  /** The customer's own id for the person. Facts of one person are never returned for another. */
  userId: string;
  agentId: string;
  appId: string;
  /** One conversation or session. */
  runId: string;
}

export type Metadata = Record<string, unknown>;

export interface Message {
  role: 'user' | 'assistant';
  content: string;
  /** Who spoke, when a conversation has more than two people. */
  name?: string;
}

export interface Memory {
  id: string;
  memory: string;
  userId: string | null;
  agentId: string | null;
  appId: string | null;
  runId: string | null;
  /** The day the fact happened or began (YYYY-MM-DD), when the conversation said so. */
  eventDate: string | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

export interface ScoredMemory extends Memory {
  /** 0 to 1, higher is closer. */
  score: number;
}

/** A fact already stored, as shown to the model that compares it with a new conversation. */
export interface KnownMemory {
  id: string;
  memory: string;
  eventDate: string | null;
}

/** What the model wants to do. Untrusted until `checkChanges` has looked at it. */
export interface ProposedChange {
  action: 'add' | 'replace' | 'forget';
  /** Number of the known memory it is about, counted from 1. */
  number: number | null;
  memory: string;
  date: string | null;
}

export type Change =
  | { op: 'add'; memory: string; eventDate: string | null }
  | { op: 'replace'; target: KnownMemory; memory: string; eventDate: string | null }
  | { op: 'forget'; target: KnownMemory };

export type WrittenChange =
  | { op: 'add'; memory: string; eventDate: string | null; metadata: Metadata; embedding: number[] | null }
  | {
      op: 'replace';
      id: string;
      /** The text the decision was based on. If it has changed since, the store adds instead. */
      seen: string;
      memory: string;
      eventDate: string | null;
      metadata: Metadata;
      embedding: number[] | null;
    }
  | { op: 'forget'; id: string };

export interface AppliedChange {
  event: 'ADD' | 'UPDATE' | 'DELETE' | 'NONE';
  id: string;
  memory: string | null;
  previousMemory: string | null;
  eventDate: string | null;
}

export interface HistoryEntry {
  event: 'ADD' | 'UPDATE';
  memory: string;
  previousMemory: string | null;
  at: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Turns texts into vectors of `VECTOR_SIZE` numbers, in the same order. null = that one failed. */
export type Embed = (texts: string[]) => Promise<(number[] | null)[]>;

export const VECTOR_SIZE = 1024;

export interface FactRequest {
  conversation: Message[];
  known: KnownMemory[];
  /** The calendar day of the conversation where it took place, as YYYY-MM-DD. */
  day: string;
  about: 'person' | 'agent';
  /** Extra rules from the customer about what matters to their app. */
  instructions?: string;
  /** Fires when the caller will not wait any longer. */
  signal?: AbortSignal;
  /** Told what each answer of the model used, also when the answer turns out to be useless. */
  onTokens?: (used: TokenUsage) => void;
}

/** Reads a conversation and proposes what to change. The one place where a model is asked. */
export type FindFacts = (request: FactRequest) => Promise<ProposedChange[]>;

export interface SearchRequest {
  owner: Owner;
  query: string;
  embedding: number[] | null;
  metadata: Metadata | null;
  limit: number;
  minScore: number;
}

export interface ListRequest {
  owner: Owner;
  metadata: Metadata | null;
  limit: number;
  before: { createdAt: string; id: string } | null;
}

/** Where memories live. Every call names the customer's account first. */
export interface MemoryStore {
  /**
   * What an add for `owner` may look at and change: everything about the person, narrowed down by
   * the other names given, or without a person only what has exactly the same names. The newest, or
   * with `near` the closest to these vectors. `more`: there are more than `max`.
   */
  known(account: string, owner: Owner, max: number, near?: number[][]): Promise<{ more: boolean; memories: KnownMemory[] }>;
  apply(account: string, owner: Owner, changes: WrittenChange[]): Promise<AppliedChange[]>;
  search(account: string, request: SearchRequest): Promise<ScoredMemory[]>;
  list(account: string, request: ListRequest): Promise<Memory[]>;
  get(account: string, id: string): Promise<Memory | null>;
  history(account: string, id: string): Promise<{ oldMemory: string; newMemory: string; changedAt: string }[]>;
  update(
    account: string,
    id: string,
    change: { memory: string | null; embedding: number[] | null; metadata: Metadata | null },
  ): Promise<Memory | null>;
  delete(account: string, id: string): Promise<boolean>;
  deleteAll(account: string, owner: Owner): Promise<number>;
  people(account: string, after: string, limit: number): Promise<{ userId: string; memories: number; lastAddedAt: string }[]>;
}
