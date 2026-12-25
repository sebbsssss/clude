import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import logo from '../images/logo.svg';
import { call, said } from './api';
import { forgetChats, list, listed, loadList, older, remove, rename, wanted } from './chats';
import { Icon, type IconName, Waiting } from './icons';
import { go, path } from './router';
import { me, signedOut, start, usage } from './state';
import type { ChatHead } from './types';
import { count, daysAgo, Menu, More, sure, tell, Tool, useBackTo } from './ui';

/** On small screens the list lies on top, and only when it is asked for. */
export const drawer = signal(false);

export async function signOut(): Promise<void> {
  try {
    await call('DELETE', '/session');
  } catch (error) {
    return tell(said(error));
  }
  forgetChats();
  signedOut();
  go('/app', true);
}

export function Sidebar() {
  const has = start.value!.chat;
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    drawer.value = false;
  }, [path.value]);
  useLayoutEffect(() => {
    if (!drawer.value) return;
    const before = document.activeElement;
    const page = document.querySelector('.main');
    const wide = matchMedia('(min-width: 861px)');
    const close = () => (drawer.value = false);
    const leave = (event: KeyboardEvent) => event.key === 'Escape' && close();
    box.current?.querySelector<HTMLElement>('a')?.focus();
    page?.toggleAttribute('inert', true);
    addEventListener('keydown', leave);
    // Then there is room for both, and nothing lies on top of the page any more.
    wide.addEventListener('change', close);
    return () => {
      removeEventListener('keydown', leave);
      wide.removeEventListener('change', close);
      page?.toggleAttribute('inert', false);
      if (before instanceof HTMLElement && box.current?.contains(document.activeElement)) before.focus();
    };
  }, [drawer.value]);
  return (
    <>
      {drawer.value && <div class="behind" onClick={() => (drawer.value = false)} />}
      <nav
        class={`side ${drawer.value ? 'open' : ''}`}
        ref={box}
        aria-label="Clude"
        // Also when the link leads to the page that is shown already.
        onClick={(event) => event.target instanceof Element && event.target.closest('a') && (drawer.value = false)}
      >
        <a class="logo" href="/" aria-label="Clude, to the website" dangerouslySetInnerHTML={{ __html: logo }} />
        <ul class="places">
          {has && <Place to="/app" icon="add" name="New chat" />}
          <Place to="/app/memory" icon="memory" name="Memory" more={usage.value ? count(usage.value.memories.own) : ''} />
          <Place to="/app/connect" icon="connect" name="Connect apps" />
          <Place to="/app/developers" icon="code" name="Developers" />
        </ul>
        {has ? <Chats /> : <div class="chats" />}
        <UsedUp />
        <Menu
          class="account"
          label="Your account"
          choices={[
            { icon: 'settings', label: 'Settings and plan', run: () => go('/app/settings') },
            { icon: 'leave', label: 'Sign out', run: () => void signOut() },
          ]}
        >
          <span class="who">{me.value?.label || 'Your account'}</span>
          <Icon name="more" size={18} />
        </Menu>
      </nav>
    </>
  );
}

function Place({ to, icon, name, more }: { to: string; icon: IconName; name: string; more?: string }) {
  return (
    <li>
      <a href={to} aria-current={path.value === to ? 'page' : undefined}>
        <Icon name={icon} />
        {name}
        {more && <small>{more}</small>}
      </a>
    </li>
  );
}

/** Says early enough that something runs out. */
function UsedUp() {
  const now = usage.value;
  if (!now || path.value === '/app/settings') return null;
  const parts = [
    [now.chat, "of this month's chat used"],
    [now.memories.used / now.memories.limit, 'of your memory used'],
  ] as const;
  const [part, what] = parts[0][0] >= parts[1][0] ? parts[0] : parts[1];
  if (part < 0.8) return null;
  return (
    <a class="used-up" href="/app/settings">
      {part >= 1 ? '100' : Math.floor(part * 100)}% {what}
    </a>
  );
}

const GROUPS = [
  [0, 'Today'],
  [1, 'Yesterday'],
  [7, 'Last 7 days'],
  [30, 'Last 30 days'],
  [Infinity, 'Earlier'],
] as const;

function Chats() {
  const chats = list.value;
  const [field, setField] = useState(wanted.value);
  useEffect(() => void loadList(), []);
  useEffect(() => {
    if (field === wanted.value) return;
    const timer = setTimeout(() => {
      wanted.value = field;
      void loadList();
    }, 250);
    return () => clearTimeout(timer);
  }, [field]);

  const groups = new Map<string, ChatHead[]>();
  for (const chat of chats) {
    const ago = daysAgo(chat.updated_at);
    const name = GROUPS.find(([days]) => ago <= days)![1];
    groups.set(name, [...(groups.get(name) ?? []), chat]);
  }
  const searching = wanted.value.trim() !== '';
  return (
    <div class="chats">
      {(chats.length > 7 || field || searching) && (
        <label class="search">
          <Icon name="search" size={16} />
          <span class="sr">Search your chats</span>
          <input type="search" placeholder="Search your chats" value={field} onInput={(event) => setField(event.currentTarget.value)} />
        </label>
      )}
      {listed.value === 'loading' && <Waiting />}
      {listed.value === 'failed' && (
        <p class="hint">
          Your chats could not be loaded.{' '}
          <button type="button" class="plain" onClick={() => void loadList()}>
            Try again
          </button>
        </p>
      )}
      {searching && listed.value === 'ready' && !chats.length && <p class="hint">No chat with these words.</p>}
      {[...groups].map(([name, some]) => (
        <section key={name}>
          <h2>{name}</h2>
          <ul>
            {some.map((chat) => (
              <Entry key={chat.id} chat={chat} />
            ))}
          </ul>
        </section>
      ))}
      {older.value && <More load={() => loadList(true)} />}
    </div>
  );
}

function Entry({ chat }: { chat: ChatHead }) {
  const [renaming, setRenaming] = useState(false);
  const box = useBackTo<HTMLLIElement>(renaming, 'a');
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [renaming]);
  const save = async () => {
    const title = field.current?.value.trim();
    setRenaming(false);
    if (title && title !== chat.title) await rename(chat.id, title).catch((error) => tell(said(error)));
  };
  const to = `/app/chat/${chat.id}`;
  if (renaming) {
    return (
      <li ref={box}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <input
            ref={field}
            aria-label="Name of the chat"
            defaultValue={chat.title}
            maxLength={200}
            onBlur={() => void save()}
            onKeyDown={(event) => event.key === 'Escape' && setRenaming(false)}
          />
        </form>
      </li>
    );
  }
  return (
    <li ref={box}>
      <a href={to} aria-current={path.value === to ? 'page' : undefined}>
        {chat.title || 'New chat'}
      </a>
      <Menu
        label={`More about ${chat.title || 'this chat'}`}
        choices={[
          { icon: 'edit', label: 'Rename', run: () => setRenaming(true) },
          {
            icon: 'delete',
            label: 'Delete',
            danger: true,
            run: async () => {
              const yes = await sure({
                title: 'Delete this chat?',
                text: `“${chat.title || 'New chat'}” and its attachments are deleted for good. What Clude has noted from it stays in your memory.`,
                action: 'Delete',
              });
              if (yes) await remove(chat.id).catch((error) => tell(said(error)));
            },
          },
        ]}
      />
    </li>
  );
}

/** The bar on top, only on small screens. */
export function Bar({ title }: { title: string }) {
  return (
    <header class="bar">
      <Tool icon="menu" label="Chats and pages" onClick={() => (drawer.value = true)} />
      <span>{title}</span>
      {start.value!.chat ? <Tool icon="add" label="New chat" onClick={() => go('/app')} /> : <span />}
    </header>
  );
}
