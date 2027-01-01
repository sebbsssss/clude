import { useSignal } from '@preact/signals';
import { memo } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { call, type Problem, said } from '../api';
import { type Conversation, conversation, fresh } from '../chats';
import { Noticed } from '../dreams';
import { asFile, attach, attachable, type Attached, MOST } from '../files';
import { Icon, Waiting } from '../icons';
import { Markdown } from '../markdown';
import { Card, counted, forgetWithRegret, NoteForm } from '../notes';
import { beginning } from '../pieces';
import { path } from '../router';
import { start, usage } from '../state';
import type { Attachment, Change, Message } from '../types';
import { civil, Copy, Doing, grow, Menu, More, some, tell, Tool, useBackTo } from '../ui';

export function ChatPage() {
  const id = /^\/app\/chat\/([\w-]+)$/.exec(path.value)?.[1];
  const chat = id ? conversation(id) : fresh.value;
  return <Talk key={chat.key} chat={chat} />;
}

function Talk({ chat }: { chat: Conversation }) {
  const box = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  // Whether the end is in view. Then it stays there while an answer grows.
  const atEnd = useRef(true);
  const dropping = useSignal(false);
  const messages = chat.messages.value;
  const state = chat.state.value;

  useEffect(() => void chat.load(), [chat]);
  useEffect(() => {
    document.title = chat.title.value ? `${chat.title.value} · Clude` : 'Clude';
  }, [chat.title.value]);
  useLayoutEffect(() => {
    const it = box.current;
    if (!it) return;
    if (atEnd.current) it.scrollTop = it.scrollHeight;
    scrolled();
  }, [messages]);

  const toEnd = () => box.current?.scrollTo({ top: box.current.scrollHeight, behavior: 'smooth' });
  const scrolled = () => {
    const it = box.current!;
    const below = it.scrollHeight - it.scrollTop - it.clientHeight;
    atEnd.current = below < 60;
    setAway(below > 400);
  };
  /** Older messages come in above. What is being read stays where it is. */
  const loadEarlier = async () => {
    const it = box.current!;
    const before = it.scrollHeight - it.scrollTop;
    await chat.loadEarlier();
    requestAnimationFrame(() => (it.scrollTop = it.scrollHeight - before));
  };
  const add = (files: Iterable<File>) => {
    if (!attachable()) return tell('Attachments are not available yet');
    for (const file of files) {
      if (chat.files.value.length >= MOST) {
        tell(`${MOST} attachments are the most for one message`);
        break;
      }
      chat.files.value = [...chat.files.value, attach(file, (it) => chat.put(it))];
    }
  };
  const isNew = state === 'new';
  const send = () => {
    atEnd.current = true;
    void chat.send();
  };

  if (state === 'gone') {
    return (
      <div class="empty">
        <h1>This chat no longer exists</h1>
        <a class="button" href="/app">
          New chat
        </a>
      </div>
    );
  }
  return (
    <main
      class={`talk ${isNew ? 'new' : ''}`}
      onDragOver={(event) => {
        if (!event.dataTransfer?.types.includes('Files')) return;
        event.preventDefault();
        dropping.value = attachable();
      }}
      onDragLeave={(event) => event.currentTarget.contains(event.relatedTarget as Node) || (dropping.value = false)}
      onDrop={(event) => {
        if (!event.dataTransfer?.files.length) return;
        event.preventDefault();
        dropping.value = false;
        add(event.dataTransfer.files);
      }}
    >
      {!isNew && (
        <div class="scroll" ref={box} onScroll={scrolled}>
          <div class="messages">
            <h1 class="sr">{chat.title.value || 'Chat'}</h1>
            {state === 'loading' && !messages.length && <Waiting />}
            {state === 'failed' && (
              <p class="hint">
                This chat could not be loaded. <Doing class="plain" onClick={() => chat.load()}>Try again</Doing>
              </p>
            )}
            {chat.earlier.value && <More load={loadEarlier} />}
            {!chat.memory.value && <p class="hint">This chat doesn't use your memory, and nothing from it is kept there.</p>}
            {messages.map((it, n) =>
              it.role === 'user' ? (
                <Question key={it.key ?? it.id} it={it} chat={chat} last={n >= messages.length - 2} />
              ) : (
                <Answer key={it.key ?? it.id} it={it} chat={chat} question={messages[n - 1]?.id} last={n === messages.length - 1} />
              ),
            )}
          </div>
        </div>
      )}
      {isNew && <Welcome chat={chat} />}
      <div class="write">
        {away && (
          <button type="button" class="tool to-end" aria-label="To the newest message" onClick={toEnd}>
            <Icon name="down" />
          </button>
        )}
        <Composer chat={chat} add={add} send={send} />
      </div>
      {dropping.value && <div class="dropping">Drop it here to attach it</div>}
      <p class="sr" role="status">
        {chat.writing.value ? 'Clude is answering' : messages.at(-1)?.role === 'assistant' ? 'The answer is complete' : ''}
      </p>
    </main>
  );
}

// ── Before the first message ────────────────────────────────────────────────────────────────────

const BEGINNINGS = ['My name is ', "I'm working on ", 'Please never forget that '];

function Welcome({ chat }: { chat: Conversation }) {
  const known = usage.value?.memories.own ?? 0;
  if (!chat.memory.value) {
    return (
      <div class="welcome">
        <h1>Just between us</h1>
        <p>In this chat Clude doesn't look at your notes, and it won't add any.</p>
      </div>
    );
  }
  if (known) {
    return (
      <div class="welcome">
        <h1>What's new?</h1>
        <p>
          Clude knows <a href="/app/memory">{some(known, 'thing')} about you</a> and answers with that in mind.
        </p>
        <Noticed />
      </div>
    );
  }
  const begin = (text: string) => {
    chat.draft.value = text;
    requestAnimationFrame(() => {
      const field = document.querySelector<HTMLTextAreaElement>('.composer textarea');
      field?.focus();
      field?.setSelectionRange(text.length, text.length);
    });
  };
  return (
    <div class="welcome">
      <h1>Tell me something about you</h1>
      <p>Whatever will still matter tomorrow becomes a note. You see each one, and can take it back.</p>
      <p class="beginnings">
        {BEGINNINGS.map((text) => (
          <button type="button" class="button quiet small" key={text} onClick={() => begin(text)}>
            {text.trim()}…
          </button>
        ))}
      </p>
      <p>
        Or <a href="/app/memory?import">bring over what ChatGPT or another app knows about you</a>.
      </p>
    </div>
  );
}

// ── Messages ────────────────────────────────────────────────────────────────────────────────────

const Question = memo(function Question({ it, chat, last }: { it: Message; chat: Conversation; last: boolean }) {
  const [editing, setEditing] = useState(false);
  const box = useBackTo<HTMLElement>(editing, '.tools button:last-child');
  const [whole, setWhole] = useState(false);
  const long = it.content.length > 1_600 || it.content.split('\n').length > 24;
  return (
    <article class="question" aria-label="You" ref={box}>
      {it.files.length > 0 && (
        <ul class="files">
          {it.files.map((file) => (
            <li key={file.id}>
              <Thumbnail kind={file.kind} name={file.name} picture={file.preview ? `/api/app/files/${file.id}/preview` : undefined} />
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <div class="editing">
          <Rewrite
            text={it.content}
            hint={last ? '' : 'Everything below this message is replaced.'}
            onCancel={() => setEditing(false)}
            onSend={(text) => {
              setEditing(false);
              void chat.again(it.id, text);
            }}
          />
        </div>
      ) : (
        it.content && (
          <div class={`bubble ${long && !whole ? 'short' : ''}`}>
            {it.content}
            {long && (
              <button type="button" class="plain" onClick={() => setWhole(!whole)}>
                {whole ? 'Show less' : 'Show all'}
              </button>
            )}
          </div>
        )
      )}
      {!editing && it.content && (
        <div class="tools">
          <Copy text={it.content} class="tool" />
          {!it.id.startsWith('new-') && <Tool icon="edit" label="Change and ask again" onClick={() => setEditing(true)} disabled={chat.writing.value} />}
        </div>
      )}
    </article>
  );
});

function Rewrite({ text, hint, onCancel, onSend }: { text: string; hint: string; onCancel: () => void; onSend: (text: string) => void }) {
  const [now, setNow] = useState(text);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    field.current!.focus();
    field.current!.setSelectionRange(text.length, text.length);
  }, []);
  useLayoutEffect(() => grow(field.current, 480), [now]);
  const send = () => now.trim() && onSend(now.trim());
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onKeyDown={(event) => event.key === 'Escape' && onCancel()}
    >
      <textarea ref={field} aria-label="Your message" maxLength={32_000} value={now} onInput={(event) => setNow(event.currentTarget.value)} />
      <div class="buttons">
        {hint && <small>{hint}</small>}
        <button type="button" class="button quiet small" onClick={onCancel}>
          Cancel
        </button>
        <button class="button small" disabled={!now.trim()}>
          Send
        </button>
      </div>
    </form>
  );
}

const nameOf = (model: string): string => start.value?.models.find((it) => it.id === model)?.name ?? 'Claude';

const Answer = memo(function Answer({ it, chat, question, last }: { it: Message; chat: Conversation; question?: string; last: boolean }) {
  const writing = it.state === 'writing';
  const again = () => question && void chat.again(question);
  const broken = it.state === 'failed' || it.state === 'declined';
  return (
    <article class="answer" aria-label="Clude" aria-busy={writing}>
      {it.content && <Markdown text={it.content} writing={writing} />}
      {writing && !it.content && <span class="thinking" />}
      {it.state === 'stopped' && <p class="hint">You stopped this answer.</p>}
      {it.state === 'cut' && <p class="hint">An answer can't get longer than this. Write “go on” for the rest.</p>}
      {it.state === 'declined' && <p class="hint">{nameOf(it.model)} didn't want to answer this. Try putting it differently.</p>}
      {it.state === 'failed' && <p class="hint">{it.problem ?? 'The answer broke off. Try again in a moment'}.</p>}
      {it.without_memory && <p class="hint">Your notes could not be reached just now, so this answer was written without them.</p>}
      {it.recalled.length > 0 && <Based notes={it.recalled} />}
      <Learned it={it} chat={chat} />
      {!writing && (
        <div class="tools">
          {it.content && <Copy text={it.content} class="tool" />}
          {question && last && <Tool icon="again" label="Another answer" onClick={again} disabled={chat.writing.value} />}
          {last && broken && question && (
            <button type="button" class="button quiet small" onClick={again}>
              Try again
            </button>
          )}
        </div>
      )}
    </article>
  );
});

/** The notes an answer has used. */
function Based({ notes }: { notes: Message['recalled'] }) {
  const [gone, setGone] = useState<string[]>([]);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const left = notes.filter(({ id }) => !gone.includes(id)).length;
  if (!left) return null;
  return (
    <details class="based" onToggle={({ currentTarget: it }) => it.open && it.scrollIntoView({ block: 'nearest', behavior: 'smooth' })}>
      <summary>Based on {some(left, 'note')}</summary>
      <ul>
        {notes.map(({ id, memory }) => {
          const text = texts[id] ?? memory;
          if (gone.includes(id)) return null;
          return (
            <li key={id}>
              {editing === id ? (
                <Card>
                  <NoteForm
                    text={text}
                    onCancel={() => setEditing(null)}
                    onSave={async (now) => {
                      await call('PATCH', `/memories/${id}`, { memory: now });
                      setTexts({ ...texts, [id]: now });
                      setEditing(null);
                    }}
                  />
                </Card>
              ) : (
                <Card
                  about={
                    <>
                      <button type="button" class="plain" onClick={() => setEditing(id)}>
                        Edit
                      </button>
                      <button
                        type="button"
                        class="plain"
                        onClick={async () => {
                          const done = await forgetWithRegret(id, () => setGone((all) => all.filter((it) => it !== id)));
                          if (done) setGone((all) => [...all, id]);
                        }}
                      >
                        Delete
                      </button>
                    </>
                  }
                >
                  {text}
                </Card>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

const WHAT = { ADD: 'New note', UPDATE: 'Changed note', DELETE: 'Deleted note', NONE: '' };

/** What Clude has learned from the question, with a way to take it back. */
function Learned({ it, chat }: { it: Message; chat: Conversation }) {
  const changes = it.learned.filter((change) => change.event !== 'NONE');
  const lesson = it.state === 'writing' ? undefined : it.lesson;
  if (!changes.length && (!lesson || lesson === 'done')) return null;
  return (
    <section class="learned" aria-label="What Clude has noted">
      {changes.map((change) => (
        <Change key={change.id} it={change} undo={() => chat.undo(it.id, change.id)} />
      ))}
      {lesson === 'full' && (
        <p class="hint">
          Your memory is full, so not everything was kept. <a href="/app/memory">Delete some notes</a> or <a href="/app/settings">choose a bigger plan</a>.
        </p>
      )}
      {lesson === 'later' && <p class="hint">Clude has not taken notes on this yet. It tries again by itself.</p>}
      {lesson === 'failed' && (
        <p class="hint">
          Clude could not take notes on this. What matters to you can be written down <a href="/app/memory">by hand</a>.
        </p>
      )}
    </section>
  );
}

function Change({ it, undo }: { it: Change; undo: () => Promise<void> }) {
  const text = it.event === 'DELETE' ? it.previous_memory : it.memory;
  const take = async () => {
    await undo();
    counted({ ADD: -1, UPDATE: 0, DELETE: 1, NONE: 0 }[it.event]);
  };
  return (
    <Card
      class={it.undone ? 'undone' : it.event === 'DELETE' ? 'deleted' : ''}
      about={
        <>
          <span>{it.undone ? 'Undone' : WHAT[it.event]}</span>
          {!it.undone && it.event_date && it.event !== 'DELETE' && <span>{civil(it.event_date)}</span>}
          {!it.undone && it.event === 'UPDATE' && it.previous_memory && <span>before: {beginning(it.previous_memory) ?? it.previous_memory}</span>}
          {!it.undone && (
            <Doing class="plain" onClick={() => take().catch((error) => tell(said(error)))}>
              Undo
            </Doing>
          )}
        </>
      }
    >
      {text}
    </Card>
  );
}

// ── Writing ─────────────────────────────────────────────────────────────────────────────────────

/** On a keyboard Enter sends. On glass it starts a new line, as everywhere else there. */
const keyboard = matchMedia('(hover: hover) and (pointer: fine)').matches;

function Composer({ chat, add, send }: { chat: Conversation; add: (files: Iterable<File>) => void; send: () => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const text = chat.draft.value;
  const files = chat.files.value;
  const writing = chat.writing.value;
  const arriving = files.some((it) => !it.file && !it.problem);
  const ready = !writing && !arriving && (text.trim() !== '' || files.some((it) => it.file));
  const models = start.value?.models ?? [];

  useLayoutEffect(() => grow(field.current), [text]);
  useLayoutEffect(() => {
    if (keyboard) field.current?.focus();
  }, []);

  const pasted = (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!data) return;
    const words = data.getData('text/plain');
    if (data.files.length && !words) {
      event.preventDefault();
      add(data.files);
    } else if (words.length + text.length > 32_000) {
      event.preventDefault();
      if (attachable()) add([asFile(words)]);
      else tell('This text is too long for one message. Send it in parts');
    }
  };

  return (
    <form
      class="composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) send();
      }}
    >
      {chat.problem.value && <Refused problem={chat.problem.value} chat={chat} send={send} />}
      {files.length > 0 && (
        <ul class="files">
          {files.map((it) => (
            <li key={it.key} class={it.problem ? 'bad' : undefined}>
              <Thumbnail kind={it.kind} name={it.name} picture={it.picture} busy={!it.file && !it.problem} problem={it.problem} />
              <Tool icon="close" label={`Remove ${it.name}`} onClick={() => chat.drop(it)} />
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={field}
        rows={1}
        maxLength={32_000}
        aria-label="Your message"
        placeholder={chat.state.value === 'new' ? 'Ask something, or tell Clude about yourself' : 'Write to Clude'}
        value={text}
        enterkeyhint={keyboard ? 'send' : 'enter'}
        onInput={(event) => (chat.draft.value = event.currentTarget.value)}
        onPaste={pasted}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.isComposing || !keyboard || event.shiftKey || event.altKey) return;
          event.preventDefault();
          if (ready) send();
        }}
      />
      <div class="row">
        {attachable() && <Tool icon="clip" label="Attach a picture, a PDF or a text" onClick={() => chooser.current?.click()} />}
        <input
          ref={chooser}
          type="file"
          multiple
          hidden
          accept="image/*,application/pdf,text/*,.md,.csv,.json,.xml,.yaml,.yml,.log,.js,.ts,.tsx,.jsx,.py,.rs,.go,.java,.c,.h,.cpp,.cs,.rb,.php,.sql,.sh,.toml"
          onChange={(event) => {
            add(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
          }}
        />
        <Menu
          label="Who answers"
          choices={models.map((it) => ({ label: it.name, about: it.about, chosen: it.id === chat.model.value, run: () => chat.choose(it.id) }))}
        >
          {nameOf(chat.model.value)}
          <Icon name="down" size={16} />
        </Menu>
        {chat.state.value === 'new' && (
          <button
            type="button"
            class={`plain switch ${chat.memory.value ? 'on' : ''}`}
            role="switch"
            aria-checked={chat.memory.value}
            title={chat.memory.value ? 'Clude uses your notes and adds new ones' : 'Clude neither uses your notes nor adds any'}
            onClick={() => (chat.memory.value = !chat.memory.value)}
          >
            Memory
          </button>
        )}
        {writing ? (
          <button type="button" class="send" aria-label="Stop" title="Stop" onClick={() => void chat.stop()}>
            <span class="stop" />
          </button>
        ) : (
          <button class="send" aria-label="Send" title="Send" disabled={!ready}>
            <Icon name="send" size={22} />
          </button>
        )}
      </div>
    </form>
  );
}

/** Why a message was not taken, and what can be done. */
function Refused({ problem, chat, send }: { problem: Problem; chat: Conversation; send: () => void }) {
  const fast = start.value?.models.at(-1);
  return (
    <div class="refused" role="alert">
      <span>{problem.message}.</span>
      {problem.code === 'model_used_up' && fast && (
        <button
          type="button"
          class="button small"
          onClick={() => {
            chat.choose(fast.id);
            send();
          }}
        >
          Go on with {fast.name}
        </button>
      )}
      {/used_up$/.test(problem.code) && start.value?.payments && (
        <a class="button quiet small" href="/app/settings">
          See the plans
        </a>
      )}
      <Tool icon="close" label="Close" onClick={() => (chat.problem.value = null)} />
    </div>
  );
}

function Thumbnail({ kind, name, picture, busy, problem }: { kind: Attachment['kind']; name: string; picture?: string; busy?: boolean; problem?: Attached['problem'] }) {
  return (
    <span class={`file ${picture ? 'picture' : ''}`} title={name}>
      {picture ? <img src={picture} alt={name} /> : <Icon name="file" />}
      {!picture && (
        <span>
          {name}
          <small>{problem ?? { image: 'Picture', pdf: 'PDF', text: 'Text' }[kind]}</small>
        </span>
      )}
      {picture && problem && <small>{problem}</small>}
      {busy && <Waiting label="Being attached" />}
    </span>
  );
}

