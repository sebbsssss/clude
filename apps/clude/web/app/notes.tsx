// The cards: what Clude remembers, wherever it is shown.

import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { call, said } from './api';
import { beginning } from './pieces';
import { usage, put } from './state';
import type { Change, Memory } from './types';
import { grow, tell, useWayBack } from './ui';

const SOURCES: Record<string, string> = {
  chat: 'from your chats',
  api: 'through the API',
  import: 'brought over',
  you: 'written by you',
  mcp: 'from a connected app',
};
export const from = (source: string): string => SOURCES[source] ?? `from ${source}`;

/** Keeps the numbers at the side right without asking the server again. */
export function counted(difference: number): void {
  const now = usage.value;
  if (!now) return;
  const { used, own, limit } = now.memories;
  put({ usage: { ...now, memories: { used: Math.max(0, used + difference), own: Math.max(0, own + difference), limit } } });
}

/** Written by hand, so it is kept word for word. */
export async function keepNote(memory: string): Promise<Memory> {
  const { event, note } = await call<{ event: Change['event']; note: Memory }>('POST', '/memories', { memory });
  if (event === 'ADD') counted(1);
  else tell('Clude knew this already');
  return note;
}

/** Deletes at once. Who did not mean it can take it back for a moment, and gets the note as it was. */
export async function forgetWithRegret(id: string, back: (note: Memory) => void): Promise<boolean> {
  let undo: string;
  try {
    ({ undo } = await call<{ undo: string }>('DELETE', `/memories/${id}`));
  } catch (error) {
    tell(said(error));
    return false;
  }
  counted(-1);
  const bringBack = async () => {
    const { note } = await call<{ note: Memory }>('POST', '/memories/undo', { undo });
    counted(1);
    back(note);
  };
  tell('Deleted', { label: 'Undo', run: () => void bringBack().catch((error) => tell(said(error))) });
  return true;
}

/** Writing or correcting a note, inside its card. */
export function NoteForm({ text, onSave, onCancel, label = 'Save' }: { text: string; onSave: (text: string) => Promise<unknown>; onCancel: () => void; label?: string }) {
  const [now, setNow] = useState(text);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useWayBack();
  useLayoutEffect(() => {
    const it = field.current!;
    it.focus();
    it.setSelectionRange(it.value.length, it.value.length);
  }, []);
  useLayoutEffect(() => grow(field.current), [now]);
  const save = async () => {
    if (!now.trim() || busy) return;
    if (now.trim() === text) return onCancel();
    setBusy(true);
    try {
      await onSave(now.trim());
    } catch (error) {
      tell(said(error));
      setBusy(false);
    }
  };
  return (
    <form
      class="note-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void save();
        }
      }}
    >
      <textarea ref={field} rows={1} maxLength={8000} aria-label="The note" value={now} onInput={(event) => setNow(event.currentTarget.value)} />
      <div class="buttons">
        <button type="button" class="button quiet small" onClick={onCancel}>
          Cancel
        </button>
        <button class="button small" disabled={busy || !now.trim()}>
          {label}
        </button>
      </div>
    </form>
  );
}

export function Card({ children, about, class: look = '' }: { children: ComponentChildren; about?: ComponentChildren; class?: string }) {
  const [whole, setWhole] = useState(false);
  const short = typeof children === 'string' ? beginning(children) : null;
  return (
    <div class={`card ${look}`}>
      <div class="note">{short && !whole ? short : children}</div>
      {(about || short) && (
        <div class="about">
          {short && (
            <button type="button" class="plain" aria-expanded={whole} onClick={() => setWhole(!whole)}>
              {whole ? 'Show less' : 'Show all'}
            </button>
          )}
          {about}
        </div>
      )}
    </div>
  );
}
