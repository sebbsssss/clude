import { useEffect, useRef, useState } from 'preact/hooks';
import { call, Problem, said } from '../api';
import { allDreams, DreamCard, without } from '../dreams';
import { Icon, Waiting } from '../icons';
import { Card, counted, forgetWithRegret, from, keepNote, NoteForm } from '../notes';
import { pieces } from '../pieces';
import { go } from '../router';
import { usage } from '../state';
import type { Change, Dream, Memory, Page } from '../types';
import { civil, day, Copy, Dialog, Menu, More, some, sure, tell, useBackTo } from '../ui';

export function MemoryPage() {
  const [notes, setNotes] = useState<Memory[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [dreams, setDreams] = useState<Dream[]>([]);
  const [failed, setFailed] = useState(false);
  const [found, setFound] = useState<Memory[] | null>(null);
  const [words, setWords] = useState('');
  const [searching, setSearching] = useState(false);
  const [writing, setWriting] = useState(false);
  const [importing, setImporting] = useState(new URLSearchParams(location.search).has('import'));
  const own = usage.value?.memories.own ?? 0;

  const load = async () => {
    setFailed(false);
    try {
      const [page, noticed] = await Promise.all([call<Page<Memory>>('GET', '/memories'), allDreams()]);
      setNotes(page.results);
      setNext(page.next_cursor);
      setDreams(noticed);
    } catch {
      setFailed(true);
    }
  };
  useEffect(() => {
    document.title = 'Memory · Clude';
    void load();
  }, []);

  // Looks for the meaning, not only for the letters. After a short pause, because every search counts.
  const round = useRef(0);
  useEffect(() => {
    const now = ++round.current;
    if (words.trim().length < 2) {
      setFound(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const { results } = await call<Page<Memory>>('POST', '/memories/search', { query: words.trim() });
        if (now === round.current) setFound(results);
      } catch (error) {
        if (now === round.current) tell(said(error));
      }
      if (now === round.current) setSearching(false);
    }, 450);
    return () => clearTimeout(timer);
  }, [words]);

  const change = (id: string, how: (it: Memory) => Memory | null) => {
    const apply = (all: Memory[]) => all.flatMap((it) => (it.id === id ? (how(it) ?? []) : it));
    setNotes((all) => all && apply(all));
    setFound((all) => all && apply(all));
    setDreams((all) => without(all, id));
  };
  const add = (note: Memory) => setNotes((all) => [note, ...(all ?? []).filter((it) => it.id !== note.id)]);
  const wipe = async () => {
    const yes = await sure({
      title: 'Delete all notes?',
      text: 'Clude forgets everything it knows about you, and every connected app does too. This cannot be undone. Your chats stay.',
      action: 'Delete everything',
      type: 'delete',
    });
    if (!yes) return;
    try {
      await call('DELETE', '/memories');
      counted(-own);
      setNotes([]);
      setNext(null);
      setDreams([]);
      setFound(null);
      setWords('');
      tell('Clude has forgotten everything');
    } catch (error) {
      tell(said(error));
    }
  };

  const shown = found ?? notes;
  return (
    <main class="page">
      <header>
        <h1>What Clude knows about you</h1>
        <p>
          {own > 0
            ? `${some(own, 'note')}. Your chats and every app you connect use them.`
            : 'Notes in plain sentences, from your chats and from the apps you connect.'}
        </p>
      </header>
      <div class="above">
        <label class="search">
          <Icon name="search" size={18} />
          <span class="sr">Search your notes</span>
          <input type="search" placeholder="Search your notes" maxLength={2000} value={words} onInput={(event) => setWords(event.currentTarget.value)} />
          {searching && <Waiting />}
        </label>
        <button type="button" class="button" onClick={() => setWriting(true)}>
          Write a note
        </button>
        <Menu
          label="More"
          choices={[
            { icon: 'memory', label: 'Bring over notes from another app', run: () => setImporting(true) },
            { icon: 'file', label: 'Save as a file', run: () => location.assign('/api/app/export') },
            { icon: 'delete', label: 'Delete all notes', danger: true, run: () => void wipe() },
          ]}
        />
      </div>

      {writing && (
        <Card>
          <NoteForm
            text=""
            label="Keep it"
            onCancel={() => setWriting(false)}
            onSave={async (text) => {
              add(await keepNote(text));
              setWriting(false);
            }}
          />
        </Card>
      )}

      {failed && (
        <p class="hint">
          Your notes could not be loaded.{' '}
          <button type="button" class="plain" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {!found && !!dreams.length && (
        <>
          <Dreams dreams={dreams} set={setDreams} />
          <h2>Notes</h2>
        </>
      )}
      {!shown && !failed && <Waiting />}
      {shown && (
        <ul class="notes">
          {shown.map((note) => (
            <Note key={note.id} note={note} change={(how) => change(note.id, how)} back={add} />
          ))}
        </ul>
      )}
      {found && !found.length && !searching && <p class="hint">Nothing about that.</p>}
      {!found && next && (
        <More
          load={async () => {
            const page = await call<Page<Memory>>('GET', `/memories?cursor=${next}`);
            setNotes((all) => [...(all ?? []), ...page.results.filter((it) => !all?.some((one) => one.id === it.id))]);
            setNext(page.next_cursor);
          }}
        />
      )}
      {notes && !notes.length && !found && !writing && (
        <div class="nothing">
          <p>Nothing yet. Tell Clude something in a chat, write a note yourself, or bring over what another app already knows.</p>
          <button type="button" class="button quiet" onClick={() => setImporting(true)}>
            Bring over notes
          </button>
        </div>
      )}
      {importing && (
        <Import
          onClose={(changed) => {
            setImporting(false);
            if (location.search) go('/app/memory', true);
            if (changed) void load();
          }}
        />
      )}
    </main>
  );
}

/** So many are shown at first. The notes should not have to be looked for. */
const AT_FIRST = 3;

function Dreams({ dreams, set }: { dreams: Dream[]; set: (how: (all: Dream[]) => Dream[]) => void }) {
  const [all, setAll] = useState(false);
  return (
    <section class="dreams">
      <h2>Dreams</h2>
      <p>While you're away, Clude goes over your notes and looks for what goes together. These are guesses, not notes.</p>
      <ul class="notes">
        {(all ? dreams : dreams.slice(0, AT_FIRST)).map((dream) => (
          <li key={dream.id}>
            <DreamCard dream={dream} onDeleted={() => set((now) => now.filter((it) => it.id !== dream.id))} />
          </li>
        ))}
      </ul>
      {!all && dreams.length > AT_FIRST && (
        <button type="button" class="plain" onClick={() => setAll(true)}>
          Show all {dreams.length}
        </button>
      )}
    </section>
  );
}

interface Version {
  memory: string;
  previous_memory: string | null;
  at: string;
}

function Note({ note, change, back }: { note: Memory; change: (how: (it: Memory) => Memory | null) => void; back: (note: Memory) => void }) {
  const [editing, setEditing] = useState(false);
  const box = useBackTo<HTMLLIElement>(editing, '.do button');
  const [history, setHistory] = useState<Version[] | null>(null);
  const changed = note.updated_at !== note.created_at;
  if (editing) {
    return (
      <li ref={box}>
        <Card>
          <NoteForm
            text={note.memory}
            onCancel={() => setEditing(false)}
            onSave={async (memory) => {
              const now = await call<Memory>('PATCH', `/memories/${note.id}`, { memory });
              change((it) => ({ ...it, ...now }));
              setEditing(false);
            }}
          />
        </Card>
      </li>
    );
  }
  return (
    <li ref={box}>
      <Card
        about={
          <>
            {note.about && <span>about {note.about}</span>}
            {note.event_date && <span>{civil(note.event_date)}</span>}
            <span>
              {from(note.source)}, {changed ? 'changed ' : ''}
              {day(note.updated_at)}
            </span>
            {changed && (
              <button
                type="button"
                class="plain"
                onClick={() =>
                  history
                    ? setHistory(null)
                    : call<{ results: Version[] }>('GET', `/memories/${note.id}/history`).then(
                        ({ results }) => (results.some((it) => it.previous_memory) ? setHistory(results) : tell('Only the date was changed')),
                        (error) => tell(said(error)),
                      )
                }
              >
                {history ? 'Hide earlier versions' : 'Earlier versions'}
              </button>
            )}
            <span class="do">
              <button type="button" class="plain" onClick={() => setEditing(true)}>
                Edit
              </button>
              <button type="button" class="plain" onClick={async () => (await forgetWithRegret(note.id, back)) && change(() => null)}>
                Delete
              </button>
            </span>
          </>
        }
      >
        {note.memory}
      </Card>
      {history && (
        <ol class="history">
          {history
            .filter((it) => it.previous_memory)
            .map((it) => (
              <li key={it.at}>
                {it.previous_memory} <small>until {day(it.at)}</small>
              </li>
            ))}
        </ol>
      )}
    </li>
  );
}

// ── Bringing over what another assistant knows ──────────────────────────────────────────────────

const QUESTION = `Write down everything you know about me, from our conversations and from what you have saved about me. One fact per line, in plain sentences that begin with "I" or "My". Include my name, where I live, my work, the people and animals in my life, what I like and dislike, my health and food rules, my plans, what I am working on, and how I want to be answered. Add the date where you know it. Don't summarise, don't leave anything out, and write nothing else.`;

/** So many characters are read at a time. One reading can only find so many facts. */
const READ_AT_ONCE = 6_000;

function Import({ onClose }: { onClose: (changed: boolean) => void }) {
  const [text, setText] = useState('');
  const [step, setStep] = useState<[number, number] | null>(null);
  const [learned, setLearned] = useState<Change[]>([]);
  const [leftOut, setLeftOut] = useState(0);
  const [done, setDone] = useState(false);
  const [problem, setProblem] = useState('');
  const read = async () => {
    const parts = pieces(text, READ_AT_ONCE);
    const all = [...learned];
    let noRoom = leftOut;
    const keep = (results: Change[]) => {
      all.push(...results.filter((it) => it.event !== 'NONE'));
      counted(results.reduce((sum, it) => sum + ({ ADD: 1, DELETE: -1, UPDATE: 0, NONE: 0 })[it.event], 0));
    };
    setProblem('');
    for (let n = 0; n < parts.length; n++) {
      const part = parts[n]!;
      setStep([n + 1, parts.length]);
      try {
        const { results, left_out } = await call<{ results: Change[]; left_out: number }>('POST', '/memories/learn', { text: part });
        keep(results);
        noRoom += left_out;
      } catch (error) {
        if (error instanceof Problem) keep(error.results);
        // Very short lines: too many facts even for this part.
        if (error instanceof Problem && error.code === 'too_long' && part.length > 200) {
          parts.splice(n--, 1, ...pieces(part, Math.ceil(part.length / 2)));
          continue;
        }
        // What has been read stays. The rest can be tried again.
        setText(parts.slice(n).join('\n'));
        setProblem(said(error));
        setStep(null);
        setLearned(all);
        setLeftOut(noRoom);
        return;
      }
    }
    setStep(null);
    setLearned(all);
    setLeftOut(noRoom);
    setDone(true);
  };
  return (
    <Dialog title="Bring over notes from another app" onClose={() => !step && onClose(!!learned.length)}>
      {!done ? (
        <>
          <ol class="steps">
            <li>
              <p>Send this to ChatGPT, or to whichever assistant knows you best:</p>
              <blockquote tabIndex={0}>{QUESTION}</blockquote>
              <Copy text={QUESTION} label="Copy the question" class="button quiet small" />
            </li>
            <li>
              <label class="field">
                <span>Paste its answer here. Your own list works just as well.</span>
                <textarea rows={7} value={text} disabled={!!step} onInput={(event) => setText(event.currentTarget.value)} />
              </label>
            </li>
          </ol>
          {problem && (
            <p class="refused" role="alert">
              {problem}. {learned.length > 0 && `Already kept: ${some(learned.length, 'note')} from what came before.`}
            </p>
          )}
          <div class="buttons">
            <button type="button" class="button quiet" disabled={!!step} onClick={() => onClose(!!learned.length)}>
              Cancel
            </button>
            <button type="button" class="button" disabled={!!step || !text.trim()} onClick={() => void read()}>
              {step && <Waiting />}
              {step ? (step[1] > 1 ? `Reading part ${step[0]} of ${step[1]}` : 'Reading') : 'Make notes of it'}
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            {learned.length
              ? `${some(learned.length, 'note')} made or changed. You can correct or delete each one on this page.`
              : 'There was nothing new in it.'}
          </p>
          {leftOut > 0 && (
            <p class="refused">
              There was no room for {some(leftOut, 'more note')}. Delete some you don't need, or <a href="/app/settings">choose a bigger plan</a>.
            </p>
          )}
          <ul class="notes" tabIndex={0}>
            {learned.slice(0, 200).map((it, n) => (
              <li key={n}>
                <Card class={it.event === 'DELETE' ? 'deleted' : ''}>{it.memory ?? it.previous_memory}</Card>
              </li>
            ))}
          </ul>
          <div class="buttons">
            <button type="button" class="button" onClick={() => onClose(true)}>
              Done
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
