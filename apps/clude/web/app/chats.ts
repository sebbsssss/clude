// The chats: the list at the side, and the ones that have been opened.

import { batch, computed, signal } from '@preact/signals';
import plans from 'offers';
import { call, Problem, said, stream } from './api';
import type { Attached } from './files';
import { go, path } from './router';
import { me, put, recall, remember, start, usage } from './state';
import type { ChatEvent, ChatHead, Message, Page } from './types';

// ── The list ────────────────────────────────────────────────────────────────────────────────────

export const list = signal<ChatHead[]>([]);
export const listed = signal<'loading' | 'ready' | 'failed'>('loading');
/** Where older ones go on. */
export const older = signal<string | null>(null);
/** What the list is searched for. Empty: all of them. */
export const wanted = signal('');
let round = 0;

export async function loadList(more = false): Promise<void> {
  const now = ++round;
  const query = new URLSearchParams();
  if (wanted.value.trim()) query.set('q', wanted.value.trim());
  if (more && older.value) query.set('cursor', older.value);
  if (!more && !list.value.length) listed.value = 'loading';
  try {
    const page = await call<Page<ChatHead>>('GET', `/chats?${query}`);
    // Something else was looked for in the meantime.
    if (now !== round) return;
    batch(() => {
      const before = more ? list.value : [];
      list.value = [...before, ...page.results.filter((it) => !before.some((known) => known.id === it.id))];
      older.value = page.next_cursor;
      listed.value = 'ready';
    });
  } catch {
    if (now === round) listed.value = 'failed';
  }
}

function toTop(head: ChatHead): void {
  if (!wanted.value.trim()) list.value = [head, ...list.value.filter((it) => it.id !== head.id)];
}

export async function rename(id: string, title: string): Promise<void> {
  await call('PATCH', `/chats/${id}`, { title });
  renamed(id, title);
}

function renamed(id: string, title: string): void {
  list.value = list.value.map((it) => (it.id === id ? { ...it, title } : it));
  const chat = opened.get(id);
  if (chat) chat.title.value = title;
}

export async function remove(id: string): Promise<void> {
  await call('DELETE', `/chats/${id}`);
  list.value = list.value.filter((it) => it.id !== id);
  opened.delete(id);
  if (path.value === `/app/chat/${id}`) go('/app', true);
}

/** After signing out, or when everything was deleted. */
export function forgetChats(): void {
  round++;
  batch(() => {
    list.value = [];
    older.value = null;
    wanted.value = '';
    listed.value = 'ready';
    opened.clear();
    fresh.value = new Conversation();
  });
}

// ── One chat ────────────────────────────────────────────────────────────────────────────────────

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
let counter = 0;

function message(role: Message['role'], more: Partial<Message>): Message {
  const id = `new-${++counter}`;
  return {
    id, key: id, role, content: '', state: 'done', files: [], recalled: [], learned: [], model: '', created_at: new Date().toISOString(), ...more,
  };
}

export class Conversation {
  readonly key = ++counter;
  /** null until the first message has arrived at the server. */
  readonly id = signal<string | null>(null);
  readonly title = signal('');
  readonly memory = signal(true);
  private readonly chosen = signal<string | null>(null);
  readonly model = computed(() => this.chosen.value ?? favourite());
  readonly messages = signal<Message[]>([]);
  /** Where earlier messages go on. */
  readonly earlier = signal<string | null>(null);
  readonly state = signal<'new' | 'loading' | 'ready' | 'gone' | 'failed'>('new');
  readonly draft = signal('');
  readonly files = signal<Attached[]>([]);
  /** Why the last message was not taken. */
  readonly problem = signal<Problem | null>(null);
  readonly writing = computed(() => this.messages.value.at(-1)?.state === 'writing');
  private watching = false;
  /** An answer is coming in here right now. */
  private following = false;
  /** Stopped before the server had even begun. */
  private stopSoon = false;

  private change(id: string, how: (it: Message) => Partial<Message>): void {
    this.messages.value = this.messages.value.map((it) => (it.id === id ? { ...it, ...how(it) } : it));
  }

  // ── Reading ──

  async load(): Promise<void> {
    const id = this.id.value;
    if (!id || this.following) return;
    if (this.state.value !== 'ready') this.state.value = 'loading';
    try {
      const page = await call<{ chat: ChatHead; messages: Message[]; next_cursor: string | null }>('GET', `/chats/${id}`);
      if (this.following) return;
      batch(() => {
        const now = this.messages.value;
        const keys = new Map(now.map((it) => [it.id, it.key]));
        // Earlier ones that somebody has scrolled up to stay.
        const at = now.findIndex((it) => it.id === page.messages[0]?.id);
        if (at <= 0) this.earlier.value = page.next_cursor;
        this.messages.value = [...now.slice(0, Math.max(at, 0)), ...page.messages.map((it) => ({ ...it, key: keys.get(it.id) }))];
        this.title.value = page.chat.title;
        this.memory.value = page.chat.memory;
        if (start.value?.models.some((it) => it.id === page.chat.model)) this.chosen.value = page.chat.model;
        this.state.value = 'ready';
      });
      if (this.writing.value) void this.watch();
    } catch (error) {
      if (error instanceof Problem && error.status === 404) {
        batch(() => {
          this.messages.value = [];
          this.state.value = 'gone';
        });
      } else if (this.state.value !== 'ready') {
        this.state.value = 'failed';
      }
    }
  }

  async loadEarlier(): Promise<void> {
    const page = await call<{ messages: Message[]; next_cursor: string | null }>('GET', `/chats/${this.id.value}?cursor=${this.earlier.value}`);
    batch(() => {
      this.messages.value = [...page.messages, ...this.messages.value];
      this.earlier.value = page.next_cursor;
    });
  }

  /** Looks again and again while an answer is written that does not come in here by itself. */
  private async watch(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    for (let pause = 900; this.writing.value && this.state.value === 'ready' && me.value; pause = Math.min(pause * 1.25, 8_000)) {
      await wait(pause);
      await this.load();
    }
    this.watching = false;
  }

  // ── Asking ──

  async send(): Promise<void> {
    const [draft, attached, before] = [this.draft.value, this.files.value, this.messages.value];
    const text = draft.trim();
    const files = attached.flatMap((it) => it.file ?? []);
    if (this.writing.value || (!text && !files.length)) return;
    const question = message('user', { content: text, files });
    batch(() => {
      this.draft.value = '';
      this.files.value = [];
    });
    const id = this.id.value;
    const body = { ...(text && { text }), ...(files.length && { files: files.map((it) => it.id) }), ...(!id && { memory: this.memory.value }) };
    await this.follow(id ? `/chats/${id}` : '/chats', body, [...before, question], () => {
      this.messages.value = before;
      this.draft.value = this.draft.value ? `${draft}\n${this.draft.value}` : draft;
      this.files.value = [...attached, ...this.files.value];
    });
  }

  /** Another answer to a question. With `text` it is put differently this time. */
  async again(id: string, text?: string): Promise<void> {
    const before = this.messages.value;
    const at = before.findIndex((it) => it.id === id);
    const question = before[at];
    if (!question || this.writing.value) return;
    const asked = { ...question, content: text ?? question.content };
    const body = { question: id, ...(text && text !== question.content && { text }) };
    await this.follow(`/chats/${this.id.value}/retry`, body, [...before.slice(0, at), asked], () => (this.messages.value = before));
  }

  private async follow(to: string, body: object, before: Message[], refused: () => void): Promise<void> {
    const answer = message('assistant', { state: 'writing', model: this.model.value });
    batch(() => {
      this.messages.value = [...before, answer];
      this.problem.value = null;
      if (this.state.value === 'new') this.state.value = 'ready';
    });
    this.stopSoon = false;
    this.following = true;
    let id = answer.id;
    let begun = false;
    let ended = false;
    // Text comes in tiny pieces. Showing them a few at a time is enough.
    let arrived = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      clearTimeout(timer);
      timer = undefined;
      const text = arrived;
      arrived = '';
      if (text) this.change(id, (it) => (it.state === 'writing' ? { content: it.content + text } : {}));
    };
    try {
      for await (const event of stream<ChatEvent>(to, { ...body, model: this.model.value, time_zone: zone })) {
        switch (event.type) {
          case 'start':
            begun = true;
            batch(() => {
              const question = before.at(-1)!;
              this.change(question.id, () => ({ id: event.question }));
              this.change(id, () => ({ id: event.answer, learned: event.learned, lesson: event.lesson === 'later' ? undefined : event.lesson }));
              id = event.answer;
              this.begin(event.chat, event.title);
            });
            if (this.stopSoon) void this.stop();
            break;
          case 'text':
            arrived += event.text;
            timer ??= setTimeout(show, 32);
            break;
          case 'answer':
            show();
            this.change(id, (it) => ({
              state: it.state === 'stopped' ? 'stopped' : event.state,
              content: event.state === 'declined' ? '' : it.content,
              model: event.model,
              recalled: event.recalled,
              without_memory: event.without_memory,
              problem: event.problem,
            }));
            break;
          case 'title':
            renamed(this.id.value!, event.title);
            break;
          case 'learned':
            this.change(id, () => ({ learned: event.learned, lesson: event.lesson }));
            break;
          case 'usage':
            put({ usage: event.usage });
            break;
          case 'end':
            // The line stays open a little longer, for work that nobody has to wait for.
            ended = true;
            this.following = false;
        }
      }
    } catch (error) {
      if (!begun) {
        this.following = false;
        batch(() => {
          refused();
          this.problem.value = error instanceof Problem ? error : new Problem(0, '', said(error));
          if (!this.id.value) this.state.value = 'new';
        });
        return;
      }
    }
    show();
    if (ended) return;
    // The connection broke off. The server writes on, so look there.
    this.following = false;
    if (me.value) void this.watch();
  }

  /** The server has taken the message. */
  private begin(id: string, title: string): void {
    const isNew = !this.id.value;
    this.id.value = id;
    if (isNew) {
      this.title.value = title;
      opened.set(id, this);
      if (fresh.value === this) {
        fresh.value = new Conversation();
        if (path.value === '/app') go(`/app/chat/${id}`, true);
      }
    }
    toTop({ id, title: this.title.value, memory: this.memory.value, model: this.model.value, updated_at: new Date().toISOString() });
  }

  /** What has not been seen yet is dropped. */
  async stop(): Promise<void> {
    const answer = this.messages.value.at(-1);
    if (!answer || (answer.state !== 'writing' && !this.stopSoon)) return;
    this.change(answer.id, () => ({ state: 'stopped' }));
    if (answer.id.startsWith('new-')) {
      this.stopSoon = true;
      return;
    }
    this.stopSoon = false;
    await call('POST', `/chats/${this.id.value}/stop`, { answer: answer.id, seen: [...answer.content].length }).catch(() => {});
  }

  /** Clude should not have learned this. */
  async undo(answer: string, memory: string): Promise<void> {
    const { learned } = await call<Pick<Message, 'learned'>>('POST', `/chats/${this.id.value}/undo`, { answer, memory });
    this.change(answer, () => ({ learned }));
  }

  choose(model: string): void {
    this.chosen.value = model;
    remember(lastModel(), model);
  }

  // ── Attachments ──

  put(it: Attached): void {
    const now = this.files.value;
    this.files.value = now.some((known) => known.key === it.key) ? now.map((known) => (known.key === it.key ? it : known)) : now;
  }

  drop(it: Attached): void {
    this.files.value = this.files.value.filter((known) => known.key !== it.key);
    if (it.picture) URL.revokeObjectURL(it.picture);
    if (it.file) void call('DELETE', `/files/${it.file.id}`).catch(() => {});
  }
}

/** A choice belongs to the plan it was made on: whoever saved on Free gets the best model once they pay. */
const lastModel = () => `clude:model:${usage.value?.plan}`;

/** The model that was chosen last, or else the one the plan starts with. */
function favourite(): string {
  const models = start.value?.models ?? [];
  const first = plans.find((it) => it.id === usage.value?.plan)?.first_model;
  const known = [recall(lastModel()), first].find((id) => models.some((it) => it.id === id));
  return known ?? models[0]?.id ?? '';
}

/** Chats that have been open since this page was loaded. Coming back to one is instant. */
const opened = new Map<string, Conversation>();
/** The one behind "New chat". */
export const fresh = signal(new Conversation());

export function conversation(id: string): Conversation {
  let chat = opened.get(id);
  if (!chat) {
    chat = new Conversation();
    chat.id.value = id;
    opened.set(id, chat);
  }
  return chat;
}
