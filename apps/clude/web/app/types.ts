// What the server answers, see src/http/app.

export interface Start {
  site: string;
  support: string | null;
  sign_in: { app_id: string; client_id: string | null; url: string } | null;
  chat: boolean;
  largest_file: number;
  payments: boolean;
  models: Model[];
  me: Me | null;
  usage?: Usage;
}

export interface Model {
  id: string;
  name: string;
  about: string;
}

export interface Me {
  label: string;
  instructions: string;
  /** Whether Clude goes over the notes while the person is away. */
  dreams: boolean;
}

export interface Usage {
  plan: string;
  adds: Used;
  searches: Used;
  memories: Used & {
    /** Notes about the person, without those about the users of an app they have built. */
    own: number;
  };
  /** From 0 to 1. */
  chat: number;
  resets_at: string;
  /** This month has less than the plan, because not all of it was paid for. */
  partly: boolean;
  /** Known at the payment service. */
  customer: boolean;
  subscription: {
    status: string;
    /** Set when they have cancelled: until then the plan stays. */
    ends_at: string | null;
  } | null;
}

export interface Used {
  used: number;
  limit: number;
}

export interface Memory {
  id: string;
  memory: string;
  event_date: string | null;
  source: string;
  /** Somebody else it is about, named by a program that stored it. */
  about: string | null;
  created_at: string;
  updated_at: string;
}

export interface Dream {
  id: string;
  dream: string;
  created_at: string;
  rests_on: { id: string; memory: string }[];
}

export interface Change {
  id: string;
  event: 'ADD' | 'UPDATE' | 'DELETE' | 'NONE';
  memory: string | null;
  previous_memory: string | null;
  event_date: string | null;
  undone?: boolean;
}

export interface Page<T> {
  results: T[];
  next_cursor: string | null;
}

export interface ChatHead {
  id: string;
  title: string;
  memory: boolean;
  model: string;
  updated_at: string;
}

export interface Attachment {
  id: string;
  name: string;
  kind: 'image' | 'pdf' | 'text';
  preview: boolean;
}

export type State = 'done' | 'writing' | 'stopped' | 'cut' | 'declined' | 'failed';

/** How learning from a question has gone. `later`: not yet, but it is tried again by itself. */
export type Lesson = 'done' | 'later' | 'full' | 'failed';

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  state: State;
  files: Attachment[];
  recalled: { id: string; memory: string }[];
  learned: Change[];
  /** Missing while nobody can know yet. */
  lesson?: Lesson;
  model: string;
  created_at: string;
  // Only known while the page is open:
  /** Stays the same when the server gives it its real id. */
  key?: string;
  without_memory?: boolean;
  problem?: string | null;
}

export type ChatEvent =
  | { type: 'start'; chat: string; title: string; question: string; answer: string; learned: Change[]; lesson: Lesson }
  | { type: 'text'; text: string }
  | {
      type: 'answer';
      state: State;
      model: string;
      recalled: Message['recalled'];
      without_memory: boolean;
      problem: string | null;
    }
  | { type: 'title'; title: string }
  | { type: 'learned'; learned: Change[]; lesson: Lesson }
  | { type: 'usage'; usage: Usage }
  | { type: 'end' };

export interface Key {
  id: string;
  name: string;
  /** Its harmless beginning. */
  hint: string;
  created_at: string;
  last_used_at: string | null;
}

export interface Connection {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

export interface Person {
  user_id: string;
  memories: number;
  last_added_at: string;
}
