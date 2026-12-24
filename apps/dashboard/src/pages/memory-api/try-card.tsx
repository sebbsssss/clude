import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { memoryApi, type Change, type Memory, type Page } from '../../lib/memory-api';
import { useAction } from './use-action';

/** Two sentences that show the point: the second replaces what was learned from the first. */
const EXAMPLES = ['I live in Berlin and I am allergic to peanuts.', 'We moved to Lisbon last week!', ''];
const PLAYGROUND = 'playground';

/** Say something, ask something, and see what is stored about a person. */
export function TryCard({ onUse }: { onUse: () => Promise<void> }) {
  const { busy, error, run } = useAction();
  const [people, setPeople] = useState<string[]>([]);
  const [person, setPerson] = useState(PLAYGROUND);
  const [text, setText] = useState(EXAMPLES[0]);
  const [question, setQuestion] = useState('Where does this person live?');
  const [changes, setChanges] = useState<Change[] | null>(null);
  const [found, setFound] = useState<Memory[] | null>(null);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  const who = person.trim();
  const fill = (page: Page) => {
    setMemories(page.results);
    setNext(page.next_cursor);
  };
  const show = async (name: string) => fill(await memoryApi.list(name));

  useEffect(() => {
    memoryApi.people().then(({ results }) => setPeople(results.map((p) => p.user_id))).catch(() => { /* names can still be typed */ });
    memoryApi.list(PLAYGROUND).then(fill).catch(() => { /* the list stays empty until something is added */ });
  }, []);

  const look = () => {
    setChanges(null);
    setFound(null);
    setAsking(false);
    if (who) void run(() => show(who));
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { results } = await memoryApi.add(who, text.trim());
      setChanges(results);
      setFound(null);
      setText((said) => EXAMPLES[EXAMPLES.indexOf(said) + 1] ?? '');
      setPeople((known) => (known.includes(who) ? known : [...known, who]));
      await Promise.all([show(who), onUse()]);
    });
  };
  const ask = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      setFound((await memoryApi.search(who, question.trim())).results);
      await onUse();
    });
  };
  const more = () =>
    void run(async () => {
      const page = await memoryApi.list(who, next ?? undefined);
      setMemories((seen) => [...seen, ...page.results]);
      setNext(page.next_cursor);
    });
  const forget = (work: () => Promise<unknown>) =>
    void run(async () => {
      await work();
      setAsking(false);
      setChanges(null);
      setFound(null);
      await Promise.all([show(who), onUse()]);
    });

  return (
    <section className="mapi-card">
      <h2>Try it</h2>
      <p>Say something as if you were a person who uses your app. Clude keeps what matters and replaces what is no longer true.</p>

      <label className="mapi-field">
        Person
        <input
          list="mapi-people"
          value={person}
          onChange={(e) => setPerson(e.target.value)}
          onBlur={look}
          onKeyDown={(e) => { if (e.key === 'Enter') look(); }}
          maxLength={200}
        />
        <datalist id="mapi-people">{people.map((p) => <option key={p} value={p} />)}</datalist>
      </label>

      <form className="mapi-line" onSubmit={add}>
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} aria-label="What the person says" placeholder="Say something about yourself" />
        <button className="mapi-main" disabled={busy || !who || !text.trim()}>Remember</button>
      </form>
      {changes && (
        <ul className="mapi-results" role="status">
          {changes.length === 0 && <li>Nothing worth keeping in that.</li>}
          {changes.map((c) => <li key={c.id}>{describe(c)}</li>)}
        </ul>
      )}

      <form className="mapi-line" onSubmit={ask}>
        <input value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={2000} aria-label="What your app wants to know" placeholder="What do you want to know?" />
        <button className="mapi-plain" disabled={busy || !who || !question.trim()}>Search</button>
      </form>
      {found && (
        <ul className="mapi-results" role="status">
          {found.length === 0 && <li>Nothing is stored about this person yet.</li>}
          {found.map((m) => <li key={m.id}>{m.memory} <span className="mapi-score">{m.score?.toFixed(2)}</span></li>)}
        </ul>
      )}
      {error && <p className="mapi-error" role="alert">{error}</p>}

      {memories.length > 0 && (
        <>
          <h3>What Clude knows about {who}</h3>
          <ul className="mapi-memories">
            {memories.map((m) => (
              <li key={m.id}>
                <span>{m.memory}</span>
                <button className="mapi-plain" disabled={busy} aria-label={`Delete: ${m.memory}`} onClick={() => forget(() => memoryApi.delete(m.id))}>Delete</button>
              </li>
            ))}
          </ul>
          {next && <button className="mapi-plain" disabled={busy} onClick={more}>Show more</button>}
          {asking ? (
            <span className="mapi-ask">
              This cannot be undone.
              <button className="mapi-danger" disabled={busy} onClick={() => forget(() => memoryApi.deleteAll(who))}>Delete everything about {who}</button>
              <button className="mapi-plain" onClick={() => setAsking(false)}>Keep it</button>
            </span>
          ) : (
            <button className="mapi-plain" onClick={() => setAsking(true)}>Delete everything about this person</button>
          )}
        </>
      )}
      <p className="mapi-small">This uses your account for real: it counts towards your plan, and the memories are stored.</p>
    </section>
  );
}

function describe({ event, memory, previous_memory }: Change): string {
  switch (event) {
    case 'ADD':
      return `New: ${memory}`;
    case 'UPDATE':
      return `Replaced: ${previous_memory} → ${memory}`;
    case 'DELETE':
      return `Forgotten: ${previous_memory}`;
    case 'NONE':
      return `Known already: ${memory}`;
  }
}
