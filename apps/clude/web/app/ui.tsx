// Parts that several pages use.

import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { said } from './api';
import { Icon, type IconName, Waiting } from './icons';

/** A button that is only a picture. The label is for those who do not see it, and for the pointer. */
export function Tool({ icon, label, onClick, ...rest }: { icon: IconName; label: string; onClick: () => void; disabled?: boolean; class?: string }) {
  return (
    <button type="button" class={`tool ${rest.class ?? ''}`} aria-label={label} title={label} onClick={onClick} disabled={rest.disabled}>
      <Icon name={icon} />
    </button>
  );
}

export function Copy({ text, label = 'Copy', class: look = 'plain' }: { text: string; label?: string; class?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    const timer = done ? setTimeout(() => setDone(false), 1600) : undefined;
    return () => clearTimeout(timer);
  }, [done]);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setDone(true),
      () => tell('Your browser does not let this page copy. Select the text instead'),
    );
  return look === 'tool' ? (
    <Tool icon={done ? 'check' : 'copy'} label={done ? 'Copied' : label} onClick={copy} />
  ) : (
    <button type="button" class={look} onClick={copy}>
      {done ? 'Copied' : label}
    </button>
  );
}

/** Something to copy, with its button. */
export const CopyLine = ({ text }: { text: string }) => (
  <p class="copy-line">
    <code>{text}</code>
    <Copy text={text} class="button small" />
  </p>
);

/** A button that takes a moment. It cannot be pressed twice, and says what went wrong. */
export function Doing({
  onClick,
  children,
  class: look = 'button',
  disabled,
}: {
  onClick: () => Promise<unknown>;
  children: ComponentChildren;
  class?: string;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const here = useRef(true);
  useEffect(() => () => void (here.current = false), []);
  const start = async () => {
    setBusy(true);
    try {
      await onClick();
    } catch (error) {
      tell(said(error));
    } finally {
      if (here.current) setBusy(false);
    }
  };
  return (
    <button type="button" class={look} onClick={start} disabled={busy || disabled}>
      {busy && <Waiting />}
      {children}
    </button>
  );
}

// ── Short messages at the edge ──────────────────────────────────────────────────────────────────

const told = signal<{ text: string; action?: { label: string; run: () => void } } | null>(null);
let timer: ReturnType<typeof setTimeout>;

export function tell(text: string, action?: { label: string; run: () => void }): void {
  told.value = { text, action };
  clearTimeout(timer);
  timer = setTimeout(() => (told.value = null), action ? 9_000 : 5_000);
}

export function Told() {
  const now = told.value;
  return (
    <div class="told" role="status" aria-live="polite">
      {now && (
        <div>
          <span>{now.text}</span>
          {now.action && (
            <button
              type="button"
              class="plain"
              onClick={() => {
                told.value = null;
                now.action!.run();
              }}
            >
              {now.action.label}
            </button>
          )}
          <Tool icon="close" label="Close" onClick={() => (told.value = null)} />
        </div>
      )}
    </div>
  );
}

// ── The place of those who use the keyboard ─────────────────────────────────────────────────────

/** When this disappears, the focus goes back to where it was before. */
export function useWayBack(): void {
  useLayoutEffect(() => {
    const before = document.activeElement;
    return () => before instanceof HTMLElement && before !== document.body && before.focus();
  }, []);
}

/** For a form that takes the place of the button it came from. When it has gone, that button gets the focus, unless somebody has moved on. */
export function useBackTo<Box extends HTMLElement>(form: boolean, button: string) {
  const box = useRef<Box>(null);
  const was = useRef(form);
  useLayoutEffect(() => {
    if (was.current && !form && document.activeElement === document.body) box.current?.querySelector<HTMLElement>(button)?.focus();
    was.current = form;
  }, [form]);
  return box;
}

// ── Windows on top of the page ──────────────────────────────────────────────────────────────────

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ComponentChildren }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const it = dialog.current!;
    it.showModal();
    // This also gives the focus back to where it was before.
    return () => it.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => event.target === dialog.current && onClose()}
    >
      <div class="dialog">
        <h2 id="dialog-title">{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

interface Question {
  title: string;
  text: string;
  action: string;
  /** What has to be typed first, for things that cannot be brought back. */
  type?: string;
  answer: (yes: boolean) => void;
}
const question = signal<Question | null>(null);

/** Asks before something is gone for good. */
export function sure(about: Omit<Question, 'answer'>): Promise<boolean> {
  return new Promise((answer) => (question.value = { ...about, answer }));
}

export function Asked() {
  const now = question.value;
  const [typed, setTyped] = useState('');
  if (!now) return null;
  const answer = (yes: boolean) => {
    question.value = null;
    setTyped('');
    now.answer(yes);
  };
  return (
    <Dialog title={now.title} onClose={() => answer(false)}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          answer(true);
        }}
      >
        <p>{now.text}</p>
        {now.type && (
          <label class="field">
            <span>
              Type <b>{now.type}</b> to go on
            </span>
            <input value={typed} onInput={(event) => setTyped(event.currentTarget.value)} autocomplete="off" />
          </label>
        )}
        <div class="buttons">
          <button type="button" class="button quiet" onClick={() => answer(false)} autofocus={!now.type}>
            Cancel
          </button>
          <button class="button danger" disabled={!!now.type && typed.trim().toLowerCase() !== now.type}>
            {now.action}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ── A small list of things to do ────────────────────────────────────────────────────────────────

export interface Choice {
  icon?: IconName;
  label: string;
  about?: string;
  /** One of several, and whether it is the one. */
  chosen?: boolean;
  run: () => void;
  danger?: boolean;
}

/** Below the button where there is room, otherwise above. Lists that scroll don't cut it off. */
function beside(button: HTMLElement, list: HTMLElement): void {
  const at = button.getBoundingClientRect();
  const [wide, high] = [list.offsetWidth, list.offsetHeight];
  const below = at.bottom + 6 + high < innerHeight - 8;
  const left = at.left < innerWidth / 2 ? at.left : at.right - wide;
  list.style.top = `${below ? at.bottom + 6 : Math.max(8, at.top - 6 - high)}px`;
  list.style.left = `${Math.max(8, Math.min(left, innerWidth - 8 - wide))}px`;
}

export function Menu({ label, choices, children, class: look = '' }: { label: string; choices: Choice[]; children?: ComponentChildren; class?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const [button, list] = box.current!.children as unknown as HTMLElement[];
    beside(button!, list!);
    list!.querySelector<HTMLElement>('[aria-checked=true], [role^=menuitem]')?.focus({ preventScroll: true });
    const close = () => setOpen(false);
    const outside = (event: Event) => !box.current?.contains(event.target as Node) && close();
    // An answer that is being written scrolls too, but does not move the button.
    const moved = (event: Event) => (event.target as Node).contains(box.current) && close();
    const events = [
      ['pointerdown', outside],
      ['focusin', outside],
      ['scroll', moved],
    ] as const;
    for (const [it, react] of events) document.addEventListener(it, react, true);
    window.addEventListener('resize', close);
    return () => {
      for (const [it, react] of events) document.removeEventListener(it, react, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);
  const keys = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      setOpen(false);
      box.current?.querySelector('button')?.focus();
    } else if (step && open) {
      event.preventDefault();
      const items = [...box.current!.querySelectorAll<HTMLElement>('[role^=menuitem]')];
      const now = items.indexOf(document.activeElement as HTMLElement);
      items[(now + step + items.length) % items.length]?.focus();
    }
  };
  return (
    <div class={`menu ${look}`} ref={box} onKeyDown={keys}>
      <button type="button" class={children ? 'plain' : 'tool'} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="sr">{label}</span>
        {children ?? <Icon name="more" />}
      </button>
      {open && (
        <div role="menu">
          {choices.map(({ icon, label, about, chosen, run, danger }) => (
            <button
              type="button"
              role={chosen === undefined ? 'menuitem' : 'menuitemradio'}
              aria-checked={chosen}
              key={label}
              class={danger ? 'red' : undefined}
              onClick={() => {
                setOpen(false);
                box.current?.querySelector('button')?.focus();
                run();
              }}
            >
              {icon && <Icon name={icon} size={18} />}
              <span>
                {label}
                {about && <small>{about}</small>}
              </span>
              {chosen && <Icon name="check" size={18} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Words for days and numbers ──────────────────────────────────────────────────────────────────

export const DAY = 86_400_000;
export const count = (n: number): string => n.toLocaleString('en-US');
export const some = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;

/** How many midnights ago, in the time of the person. */
export function daysAgo(at: string | Date): number {
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((start(new Date()) - start(new Date(at))) / DAY);
}

export function day(at: string): string {
  const ago = daysAgo(at);
  if (ago <= 0) return 'today';
  if (ago === 1) return 'yesterday';
  const date = new Date(at);
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year });
}

/** A day without a time, such as 2026-05-08. */
export function civil(date: string): string {
  return new Date(`${date}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

// ── Lists that go on ────────────────────────────────────────────────────────────────────────────

/** At the end of a list: fetches more as soon as somebody gets there. */
export function More({ load }: { load: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  // Then only the button helps. Otherwise it would be asked for again and again.
  const [failed, setFailed] = useState(false);
  const end = useRef<HTMLButtonElement>(null);
  const go = async () => {
    setBusy(true);
    try {
      await load();
      setFailed(false);
    } catch (error) {
      setFailed(true);
      tell(said(error));
    }
    setBusy(false);
  };
  const now = useRef(go);
  now.current = go;
  useEffect(() => {
    if (busy || failed || !end.current) return;
    const eye = new IntersectionObserver(([it]) => it?.isIntersecting && now.current(), { rootMargin: '300px' });
    eye.observe(end.current);
    return () => eye.disconnect();
  }, [busy, failed]);
  return (
    <button type="button" class="button quiet small more" ref={end} onClick={go} disabled={busy}>
      {busy ? <Waiting /> : failed ? 'Try again' : 'Show more'}
    </button>
  );
}

/** Grows with what is written into it. */
export function grow(field: HTMLTextAreaElement | null, most = 320): void {
  if (!field) return;
  field.style.height = 'auto';
  field.style.height = `${Math.min(field.scrollHeight, most)}px`;
}
