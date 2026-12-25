import { useEffect, useState } from 'preact/hooks';
import { call, said } from '../api';
import { Code } from '../code';
import { Waiting } from '../icons';
import { Card, from } from '../notes';
import { start, usage } from '../state';
import type { Key, Memory, Page, Person, Used } from '../types';
import { CopyLine, count, day, Dialog, Doing, More, some, sure, tell, useBackTo } from '../ui';

const activate = (field: HTMLElement | null) => field?.focus();

export function DevelopersPage() {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const box = useBackTo<HTMLElement>(naming, '.button');
  const [name, setName] = useState('');
  useEffect(() => {
    document.title = 'Developers · Clude';
    call<{ results: Key[] }>('GET', '/keys').then(
      (it) => setKeys(it.results),
      (error) => tell(said(error)),
    );
  }, []);
  const create = async () => {
    const { key, about } = await call<{ key: string; about: Key }>('POST', '/keys', name.trim() ? { name: name.trim() } : {});
    setKeys([about, ...(keys ?? [])]);
    setFresh(key);
    setNaming(false);
    setName('');
  };
  const revoke = async (it: Key) => {
    const yes = await sure({
      title: `Delete the key “${it.name}”?`,
      text: 'Every program that uses it stops working at once. This cannot be undone.',
      action: 'Delete key',
    });
    if (!yes) return;
    try {
      await call('DELETE', `/keys/${it.id}`);
      setKeys((all) => all && all.filter((one) => one.id !== it.id));
    } catch (error) {
      tell(said(error));
    }
  };
  return (
    <main class="page">
      <header>
        <h1>A memory for your own app</h1>
        <p>
          With a key your program can remember things about its own users. Their notes are kept apart from yours. The <a href="/docs">docs</a> show every call.
        </p>
      </header>

      <section ref={box}>
        <h2>Keys</h2>
        {!keys && <Waiting />}
        {fresh && (
          <div class="fresh" role="status">
            <p>
              <b>This is your new key.</b> Copy it now, it is not shown again. Whoever has it can read and change all notes of this account.
            </p>
            <CopyLine text={fresh} />
            <button type="button" class="button quiet small" onClick={() => setFresh(null)}>
              I have copied it
            </button>
          </div>
        )}
        {keys && keys.length > 0 && (
          <ul class="rows">
            {keys.map((it) => (
              <li key={it.id}>
                <div>
                  <b>{it.name}</b>
                  <small>
                    <code>{it.hint}</code>, made {day(it.created_at)}
                    {it.last_used_at ? `, last used ${day(it.last_used_at)}` : ', not used yet'}
                  </small>
                </div>
                <button type="button" class="button quiet small" onClick={() => void revoke(it)}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
        {naming ? (
          <form
            class="inline"
            onSubmit={(event) => {
              event.preventDefault();
              void create().catch((error) => tell(said(error)));
            }}
          >
            <label class="field">
              <span>What is it for?</span>
              <input ref={activate} maxLength={60} placeholder="My app" value={name} onInput={(event) => setName(event.currentTarget.value)} />
            </label>
            <button class="button">Make the key</button>
          </form>
        ) : (
          keys && (
            <button type="button" class="button" onClick={() => setNaming(true)}>
              New key
            </button>
          )
        )}
      </section>

      <Start />
      <Numbers />
      <People />
    </main>
  );
}

function Start() {
  const site = start.value!.site;
  const [language, setLanguage] = useState('JavaScript');
  const examples: Record<string, [string, string]> = {
    JavaScript: [
      'js',
      `const clude = (path, body) =>
  fetch("${site}/api/v1" + path, {
    method: "POST",
    headers: {
      authorization: \`Bearer \${process.env.CLUDE_API_KEY}\`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }).then((answer) => answer.json());

// After a conversation: Clude picks out what is worth keeping.
await clude("/memories", {
  user_id: "mia",
  messages: [
    { role: "user", content: "I moved to Lisbon last week" },
    { role: "assistant", content: "How do you like it there?" },
  ],
});

// Before the next answer: what is known about this?
const { results } = await clude("/memories/search", {
  user_id: "mia",
  query: "Where does she live?",
});`,
    ],
    Python: [
      'python',
      `import os, requests

def clude(path, body):
    answer = requests.post(
        "${site}/api/v1" + path,
        headers={"Authorization": f"Bearer {os.environ['CLUDE_API_KEY']}"},
        json=body,
        timeout=60,
    )
    answer.raise_for_status()
    return answer.json()

# After a conversation: Clude picks out what is worth keeping.
clude("/memories", {
    "user_id": "mia",
    "messages": [
        {"role": "user", "content": "I moved to Lisbon last week"},
        {"role": "assistant", "content": "How do you like it there?"},
    ],
})

# Before the next answer: what is known about this?
found = clude("/memories/search", {"user_id": "mia", "query": "Where does she live?"})
print(found["results"])`,
    ],
    curl: [
      'bash',
      `# After a conversation: Clude picks out what is worth keeping.
curl ${site}/api/v1/memories \\
  -H "Authorization: Bearer $CLUDE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"user_id": "mia", "messages": "I moved to Lisbon last week"}'

# Before the next answer: what is known about this?
curl ${site}/api/v1/memories/search \\
  -H "Authorization: Bearer $CLUDE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"user_id": "mia", "query": "Where does she live?"}'`,
    ],
  };
  const [kind, text] = examples[language]!;
  return (
    <section>
      <h2>Two calls to begin with</h2>
      <div class="tabs" role="tablist" aria-label="Language">
        {Object.keys(examples).map((name) => (
          <button type="button" role="tab" key={name} aria-selected={name === language} onClick={() => setLanguage(name)}>
            {name}
          </button>
        ))}
      </div>
      <Code language={kind} text={text} />
    </section>
  );
}

export function Meter({ name, used, limit, text }: Partial<Used> & { name: string; text?: string }) {
  const part = limit ? Math.min(1, (used ?? 0) / limit) : 0;
  return (
    <div class={`meter ${part >= 0.9 ? 'nearly' : ''}`}>
      <span>{name}</span>
      <progress value={part} max={1} aria-label={name} />
      <span>{text ?? `${count(used ?? 0)} of ${count(limit ?? 0)}`}</span>
    </div>
  );
}

function Numbers() {
  const now = usage.value;
  if (!now) return null;
  return (
    <section>
      <h2>This month</h2>
      <Meter name="Additions" {...now.adds} />
      <Meter name="Searches" {...now.searches} />
      <Meter name="Notes kept" used={now.memories.used} limit={now.memories.limit} />
      <p class="hint">
        Additions and searches start again on {new Date(now.resets_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}.{' '}
        <a href="/app/settings">Your plan</a>
      </p>
    </section>
  );
}

/** Everybody a program has added notes about. */
function People() {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [shown, setShown] = useState<Person | null>(null);
  const load = async (cursor?: string) => {
    const page = await call<Page<Person>>('GET', `/people${cursor ? `?cursor=${cursor}` : ''}`);
    setPeople((all) => [...((cursor && all) || []), ...page.results]);
    setNext(page.next_cursor);
  };
  useEffect(() => void load().catch(() => setPeople([])), []);
  if (!people?.length) return null;
  return (
    <section>
      <h2>Your users</h2>
      <ul class="rows">
        {people.map((it) => (
          <li key={it.user_id}>
            <div>
              <b>{it.user_id}</b>
              <small>
                {some(it.memories, 'note')}, last one {day(it.last_added_at)}
              </small>
            </div>
            <button type="button" class="button quiet small" onClick={() => setShown(it)}>
              Look
            </button>
          </li>
        ))}
      </ul>
      {next && <More load={() => load(next)} />}
      {shown && <PersonNotes person={shown} onClose={() => setShown(null)} />}
    </section>
  );
}

function PersonNotes({ person, onClose }: { person: Person; onClose: () => void }) {
  const [notes, setNotes] = useState<Memory[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const load = async (cursor?: string) => {
    const query = new URLSearchParams({ user_id: person.user_id, ...(cursor && { cursor }) });
    const page = await call<Page<Memory>>('GET', `/memories?${query}`);
    setNotes((all) => [...((cursor && all) || []), ...page.results]);
    setNext(page.next_cursor);
  };
  useEffect(() => void load().catch((error) => tell(said(error))), []);
  return (
    <Dialog title={person.user_id} onClose={onClose}>
      {!notes && <Waiting />}
      <ul class="notes" tabIndex={0}>
        {notes?.map((it) => (
          <li key={it.id}>
            <Card
              about={
                <span>
                  {from(it.source)}, {day(it.updated_at)}
                </span>
              }
            >
              {it.memory}
            </Card>
          </li>
        ))}
        {next && (
          <li>
            <More load={() => load(next)} />
          </li>
        )}
      </ul>
      <div class="buttons">
        <Doing class="button" onClick={async () => onClose()}>
          Close
        </Doing>
      </div>
    </Dialog>
  );
}
