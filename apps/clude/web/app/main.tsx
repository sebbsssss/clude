import { signal } from '@preact/signals';
import { type ComponentType, render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { call } from './api';
import { conversation, fresh } from './chats';
import { take } from './first';
import { Waiting } from './icons';
import { ChatPage } from './pages/chat';
import { path } from './router';
import { Bar, Sidebar } from './sidebar';
import { me, start, welcome } from './state';
import type { Start } from './types';
import { Asked, Told } from './ui';

const unreachable = signal(false);

/** A part is missing. Most likely a new version has been put online, and the old parts are gone. */
function gone(): void {
  const before = Number(sessionStorage.getItem('clude:again'));
  // Loading everything anew has just been tried, and it has not helped.
  if (Date.now() - before < 30_000) {
    start.value = null;
    unreachable.value = true;
    return;
  }
  sessionStorage.setItem('clude:again', String(Date.now()));
  location.reload();
}

/** A page that is fetched when somebody goes there for the first time. */
function later(load: () => Promise<ComponentType>): ComponentType {
  let Page: ComponentType | undefined;
  return function Later() {
    const [, setReady] = useState(false);
    useEffect(() => {
      if (Page) return;
      load().then(
        (it) => {
          Page = it;
          setReady(true);
        },
        gone,
      );
    }, []);
    return Page ? <Page /> : <div class="page">{<Waiting />}</div>;
  };
}

const SignIn = later(async () => (await import('./pages/sign-in')).SignIn);
const Allow = later(async () => (await import('./pages/allow')).Allow);
const PAGES: Record<string, [string, ComponentType]> = {
  '/app/memory': ['Memory', later(async () => (await import('./pages/memory')).MemoryPage)],
  '/app/connect': ['Connect apps', later(async () => (await import('./pages/connect')).ConnectPage)],
  '/app/developers': ['Developers', later(async () => (await import('./pages/developers')).DevelopersPage)],
  '/app/settings': ['Settings', later(async () => (await import('./pages/settings')).SettingsPage)],
};

/** The page asks for this before the app has even arrived. */
declare global {
  var asked: Promise<Response | null> | undefined;
}

async function begin(): Promise<void> {
  unreachable.value = false;
  try {
    const early = await self.asked;
    self.asked = undefined;
    welcome(early?.ok ? await early.json() : await call<Start>('GET', '/start'));
  } catch {
    unreachable.value = true;
  }
}

function App() {
  const now = start.value;
  if (!now) {
    return unreachable.value ? (
      <div class="empty">
        <h1>Clude cannot be reached</h1>
        <p>Check your connection. If it is fine, the fault is on our side.</p>
        <button type="button" class="button" onClick={() => void begin()}>
          Try again
        </button>
      </div>
    ) : (
      <div class="empty">
        <Waiting />
      </div>
    );
  }
  if (!me.value) return <SignIn />;
  if (path.value === '/app/allow') return <Allow />;
  return <Inside />;
}

function Inside() {
  const at = path.value.replace(/\/$/, '');
  const chats = start.value!.chat;
  const [title, Page] = PAGES[at] ?? (chats ? ['', ChatPage] : PAGES['/app/memory']!);
  // What was written on the home page is the first message here.
  useEffect(() => {
    const words = take();
    if (!words || !chats || path.value !== '/app') return;
    fresh.value.draft.value = words;
    void fresh.value.send();
  }, []);
  return (
    <div class="inside">
      <Sidebar />
      <div class="main">
        <Bar title={title || (at.startsWith('/app/chat/') ? conversation(at.slice(10)).title.value : '')} />
        <Page key={at.startsWith('/app/chat') ? 'chat' : at} />
      </div>
    </div>
  );
}

render(
  <>
    <App />
    <Told />
    <Asked />
  </>,
  document.getElementById('app')!,
);
void begin();
