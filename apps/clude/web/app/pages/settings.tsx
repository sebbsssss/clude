import plans from 'offers';
import { useEffect, useState } from 'preact/hooks';
import { call, said } from '../api';
import { forgetChats } from '../chats';
import { go } from '../router';
import { signOut } from '../sidebar';
import { me, put, setTheme, signedOut, start, theme, type Theme, usage } from '../state';
import type { Usage } from '../types';
import { count, Doing, sure, tell } from '../ui';
import { Meter } from './developers';

export function SettingsPage() {
  useEffect(() => {
    document.title = 'Settings · Clude';
  }, []);
  return (
    <main class="page">
      <header>
        <h1>Settings</h1>
      </header>
      <Plan />
      <Manner />
      <Dreaming />
      <Look />
      <Data />
      <section>
        <h2>Signing in</h2>
        <p>You are signed in as {me.value?.label || 'this account'}.</p>
        <Doing class="button quiet" onClick={signOut}>
          Sign out
        </Doing>
      </section>
    </main>
  );
}

// ── Plan ────────────────────────────────────────────────────────────────────────────────────────

const date = (at: string) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
const pay = async (path: string, body?: object) => location.assign((await call<{ url: string }>('POST', path, body ?? {})).url);

function Plan() {
  const now = usage.value;
  const query = new URLSearchParams(location.search);
  const [wished] = useState(query.get('plan'));
  const [back] = useState(['paid', 'changed'].find((it) => query.has(it)));
  const [news, setNews] = useState('');
  useEffect(() => {
    if (location.search) go('/app/settings', true);
    // Who comes back from the payment service wants to see at once what has changed there.
    call<Usage>(back ? 'POST' : 'GET', back ? '/usage/refresh' : '/usage', back && {}).then(
      (it) => {
        put({ usage: it });
        const plan = plans.find((one) => one.id === it.plan);
        if (back !== 'paid') return;
        setNews(plan?.monthly_usd ? `Thank you. ${plan.name} is active now.` : 'Thank you. Your new plan begins as soon as the payment has arrived.');
      },
      (error) => back && tell(said(error)),
    );
  }, []);
  if (!now) return null;
  const mine = plans.find((it) => it.id === now.plan) ?? plans[0]!;
  const ends = now.subscription?.ends_at;
  const failed = now.subscription?.status === 'past_due';
  return (
    <section>
      <h2>Your plan is {mine.name}</h2>
      {news && (
        <p class="good" role="status">
          {news}
        </p>
      )}
      {failed && (
        <p class="refused" role="alert">
          The last payment did not work.{' '}
          {now.partly
            ? `Nothing is deleted, but until it is paid, this month has only as much as ${plans[0]!.name}. Check your card.`
            : 'Check your card, so that your plan stays as it is.'}
        </p>
      )}
      {ends && (
        <p class="hint">
          You have cancelled. {mine.name} stays until {date(ends)}, then your account goes on with {plans[0]!.name}.
        </p>
      )}
      <Meter name="Chat" used={now.chat} limit={1} text={`${Math.floor(now.chat * 100)}% used`} />
      <Meter name="Memory" used={now.memories.used} limit={now.memories.limit} />
      <Meter name="Additions outside the chat" {...now.adds} />
      <Meter name="Searches outside the chat" {...now.searches} />
      <p class="hint">
        {now.partly && !failed && `${mine.name} began in the middle of this month, so this month has a part of what it offers. `}
        Everything but the memory starts again on {date(now.resets_at)}. You never pay more than the price of your plan.
      </p>
      {start.value!.payments && (
        <div class="offers">
          {plans.map((it) => (
            <div key={it.id} class={it.id === now.plan ? 'mine' : it.id === wished ? 'wished' : undefined}>
              <h3>{it.name}</h3>
              <p>
                <b>${it.monthly_usd}</b> {it.monthly_usd ? 'a month' : ''}
              </p>
              <ul>
                {it.monthly_usd > 0 && <li>{it.chat_times} times the chat of Free</li>}
                <li>{count(it.memories)} notes</li>
                <li>
                  {count(it.adds)} additions and {count(it.searches)} searches outside the chat
                </li>
              </ul>
              {it.id === now.plan ? (
                <span class="now">Your plan</span>
              ) : now.subscription ? (
                <Doing class="button quiet small" onClick={() => pay('/portal')}>
                  Change to {it.name}
                </Doing>
              ) : (
                it.monthly_usd > 0 && (
                  <Doing class={`button small ${it.id === (wished ?? 'starter') ? '' : 'quiet'}`} onClick={() => pay('/checkout', { plan: it.id })}>
                    Choose {it.name}
                  </Doing>
                )
              )}
            </div>
          ))}
        </div>
      )}
      {start.value!.payments && now.customer && (
        <Doing class="button quiet" onClick={() => pay('/portal')}>
          Card, invoices and cancelling
        </Doing>
      )}
    </section>
  );
}

// ── How Clude answers, and how it looks ─────────────────────────────────────────────────────────

const MOST = 2_000;

function Manner() {
  const before = me.value?.instructions ?? '';
  const [text, setText] = useState(before);
  const save = async () => {
    await call('PUT', '/instructions', { instructions: text.trim() });
    put({ me: { ...me.value!, instructions: text.trim() } });
    tell('Kept. It applies from the next answer on');
  };
  if (!start.value!.chat) return null;
  return (
    <section>
      <h2>How Clude should answer you</h2>
      <label class="field">
        <span>In your own words. Clude reads it before every answer.</span>
        <textarea
          rows={4}
          maxLength={MOST}
          placeholder="Short answers, please. Metric units. Tell me when you are not sure."
          value={text}
          onInput={(event) => setText(event.currentTarget.value)}
        />
      </label>
      <Doing class="button quiet" onClick={save} disabled={text.trim() === before}>
        Save
      </Doing>
    </section>
  );
}

function Dreaming() {
  const on = me.value?.dreams ?? false;
  const [busy, setBusy] = useState(false);
  const change = async () => {
    setBusy(true);
    try {
      await call('PUT', '/dreams', { on: !on });
      put({ me: { ...me.value!, dreams: !on } });
      tell(on ? 'Clude does not dream any more' : 'Clude dreams again');
    } catch (error) {
      tell(said(error));
    }
    setBusy(false);
  };
  return (
    <section>
      <h2>Dreams</h2>
      <p>
        While you're away, Clude goes over your notes and looks for what goes together. It never changes a note, and what it finds
        disappears when you change or delete a note it came from. If you switch this off, all dreams are deleted.
      </p>
      <div class="choice">
        <label>
          <input type="checkbox" checked={on} disabled={busy} onChange={() => void change()} />
          Dream while I'm away
        </label>
      </div>
    </section>
  );
}

const LOOKS: [Theme, string][] = [
  ['auto', 'Like the device'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

function Look() {
  return (
    <section>
      <h2>Appearance</h2>
      <fieldset class="choice">
        <legend class="sr">Appearance</legend>
        {LOOKS.map(([id, name]) => (
          <label key={id}>
            <input type="radio" name="look" checked={theme.value === id} onChange={() => setTheme(id)} />
            {name}
          </label>
        ))}
      </fieldset>
    </section>
  );
}

// ── What is kept ────────────────────────────────────────────────────────────────────────────────

function Data() {
  const deleteChats = async () => {
    const yes = await sure({
      title: 'Delete all chats?',
      text: 'All your chats and their attachments are deleted for good. Your notes stay.',
      action: 'Delete all chats',
      type: 'delete',
    });
    if (!yes) return;
    await call('DELETE', '/chats');
    forgetChats();
    tell('All chats are deleted');
  };
  const deleteAccount = async () => {
    const paying = usage.value?.subscription ? ' Your subscription ends at once, without a refund for the rest of the month.' : '';
    const yes = await sure({
      title: 'Delete your account?',
      text: `Your notes, chats, attachments, keys and connected apps are deleted for good.${paying} This cannot be undone.`,
      action: 'Delete my account',
      type: 'delete',
    });
    if (!yes) return;
    await call('DELETE', '/account', { confirm: 'delete' });
    forgetChats();
    signedOut();
    location.assign('/');
  };
  return (
    <section>
      <h2>Your data</h2>
      <p>You can take your notes and chats with you as one file, and delete everything whenever you like.</p>
      <div class="buttons left">
        <a class="button quiet" href="/api/app/export" download>
          Save as a file
        </a>
        {start.value!.chat && (
          <Doing class="button quiet" onClick={() => deleteChats().catch((error) => tell(said(error)))}>
            Delete all chats
          </Doing>
        )}
        <Doing class="button quiet red" onClick={() => deleteAccount().catch((error) => tell(said(error)))}>
          Delete account
        </Doing>
      </div>
      <p class="hint">
        To delete your notes, go to <a href="/app/memory">Memory</a>.
      </p>
    </section>
  );
}
