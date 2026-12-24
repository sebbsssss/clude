/**
 * Whose memory it is. Give at least one. What you leave out matters: without `userId` a memory
 * belongs to no person, and a search does not see the memories of any person.
 */
export interface Owner {
  /** The person: your own id for them. */
  userId?: string | number;
  /** One of several agents or assistants. */
  agentId?: string | number;
  /** One of several apps. */
  appId?: string | number;
  /** One conversation or session. */
  runId?: string | number;
}

/** Your own labels. At most 4 KB. */
export type Metadata = Record<string, unknown>;

/** A chat message as you send it to OpenAI, Anthropic or another model. */
export interface Message {
  role: string;
  content?: string | null | readonly object[];
  name?: string;
}

export interface AddOptions extends Owner {
  metadata?: Metadata;
  /** false stores every message as it is, without a model that looks for facts. Default true. */
  infer?: boolean;
  /** What to pay attention to or to leave out, in your own words. */
  instructions?: string;
  /** When the conversation took place, so that "yesterday" gets the right date. Default now. */
  timestamp?: string | number | Date;
}

export interface SearchOptions extends Owner {
  /** Only memories with these labels. */
  metadata?: Metadata;
  /** 1 to 100. Default 10. */
  limit?: number;
  /** 0 to 1. Leaves out results with a lower score. Default 0. */
  minScore?: number;
}

export interface FilterOptions extends Owner {
  /** Only memories with these labels. */
  metadata?: Metadata;
}

export interface PageOptions {
  /** 1 to 100. Default 50. */
  limit?: number;
  /** `nextCursor` of the page before. */
  cursor?: string;
}

export interface Memory {
  id: string;
  memory: string;
  userId: string | null;
  agentId: string | null;
  appId: string | null;
  runId: string | null;
  /** The day the fact is about, such as 2026-05-08. null when it is not about a day. */
  eventDate: string | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

export interface FoundMemory extends Memory {
  /** 0 to 1. Higher fits better. */
  score: number;
}

/** What an add did. */
export interface Change {
  id: string;
  /** NONE: Clude knew this already. */
  event: 'ADD' | 'UPDATE' | 'DELETE' | 'NONE';
  /** null when the memory was deleted. */
  memory: string | null;
  /** What it said before an update or delete. */
  previousMemory: string | null;
  eventDate: string | null;
}

export interface HistoryEntry {
  event: 'ADD' | 'UPDATE';
  memory: string;
  previousMemory: string | null;
  at: string;
}

export interface User {
  userId: string;
  memories: number;
  lastAddedAt: string;
}

export interface Usage {
  plan: string;
  adds: { used: number; limit: number };
  searches: { used: number; limit: number };
  memories: { stored: number; limit: number };
  periodStart: string;
  resetsAt: string;
}

export interface Results<T> {
  results: T[];
}

export interface Page<T> extends Results<T> {
  /** null on the last page. */
  nextCursor: string | null;
}
