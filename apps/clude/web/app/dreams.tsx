// Dreams: what Clude has noticed in the notes while the person was away. Guesses, so they look different.

import { useEffect, useState } from 'preact/hooks';
import { call } from './api';
import { Card } from './notes';
import { me, recall, remember } from './state';
import type { Dream } from './types';
import { DAY, day, Doing, some, tell } from './ui';

/** The newest first. */
export const allDreams = async (): Promise<Dream[]> => (me.value?.dreams ? (await call<{ results: Dream[] }>('GET', '/dreams')).results : []);

/** When a note is changed or deleted, whatever was dreamed from it has gone. */
export const without = (all: Dream[], note: string): Dream[] => all.filter((it) => !it.rests_on.some(({ id }) => id === note));

export function DreamCard({ dream, onDeleted }: { dream: Dream; onDeleted: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Card
        class="dream"
        about={
          <>
            <button type="button" class="plain" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'Hide the notes' : `From ${some(dream.rests_on.length, 'note')}`}
            </button>
            <span>{day(dream.created_at)}</span>
            <span class="do">
              <Doing
                class="plain"
                onClick={async () => {
                  await call('DELETE', `/dreams/${dream.id}`);
                  tell("Deleted. Clude won't bring it up again");
                  onDeleted();
                }}
              >
                Delete
              </Doing>
            </span>
          </>
        }
      >
        {dream.dream}
      </Card>
      {open && (
        <ul class="history">
          {dream.rests_on.map((note) => (
            <li key={note.id}>{note.memory}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Where a chat begins, for a day. After that it is old news. */
export function Noticed() {
  const [dream, setDream] = useState<Dream | null>(null);
  useEffect(() => {
    const show = ([newest]: Dream[]) => {
      if (!newest) return;
      const created = Date.parse(newest.created_at);
      const [known = 0, since = 0] = (recall('clude:dream') ?? '').split(' ').map(Number);
      if (created > known) remember('clude:dream', `${created} ${Date.now()}`);
      if (created > known || (created === known && Date.now() - since < DAY)) setDream(newest);
    };
    allDreams().then(show, () => {});
  }, []);
  if (!dream) return null;
  return (
    <section class="noticed">
      <h2>While you were away</h2>
      <DreamCard dream={dream} onDeleted={() => setDream(null)} />
    </section>
  );
}
