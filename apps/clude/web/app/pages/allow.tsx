// "May this app use your memory?" The address of this page carries what the app has asked for.

import { useEffect, useState } from 'preact/hooks';
import logo from '../../images/logo.svg';
import { call, said } from '../api';
import { Waiting } from '../icons';
import { me } from '../state';
import { signOut } from '../sidebar';
import { Doing } from '../ui';

interface Asked {
  name: string;
  leads_to: string;
  on_this_device: boolean;
  may_write: boolean;
}

export function Allow() {
  const [asked, setAsked] = useState<Asked | null>(null);
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState(false);
  /** Back to the app, with the answer. */
  const leave = (to: string) => {
    setDone(true);
    location.assign(to);
  };
  useEffect(() => {
    document.title = 'Connect an app · Clude';
    call<Asked | { redirect_to: string }>('GET', `/consent${location.search}`).then(
      (it) => ('redirect_to' in it ? leave(it.redirect_to) : setAsked(it)),
      (error) => setProblem(said(error)),
    );
  }, []);
  const decide = async (allow: boolean) => {
    const { redirect_to } = await call<{ redirect_to: string }>('POST', `/consent${location.search}`, { allow });
    leave(redirect_to);
  };
  return (
    <main class="sign-in">
      <a class="logo" href="/" aria-label="Clude, to the website" dangerouslySetInnerHTML={{ __html: logo }} />
      <div class="form">
        {problem ? (
          <>
            <h1>This app cannot be connected</h1>
            <p>{problem}.</p>
            <a class="button quiet" href="/app">
              To Clude
            </a>
          </>
        ) : done ? (
          <>
            <h1>Back to {asked?.name ?? 'the app'}</h1>
            <p>You can close this window if nothing else happens.</p>
          </>
        ) : !asked ? (
          <Waiting />
        ) : (
          <>
            <h1>Let {asked.name} use your memory?</h1>
            <ul class="may">
              <li>It can search and read all your notes.</li>
              {asked.may_write && <li>It can add, correct and delete notes.</li>}
              <li>It cannot see your chats, your attachments or your account.</li>
            </ul>
            <p>
              {asked.on_this_device ? (
                <>
                  The answer goes to <b>a program on this device</b>. Go on only if you have just started this yourself.
                </>
              ) : (
                <>
                  The answer goes to <b>{asked.leads_to}</b>. Go on only if you know this address and have just started this yourself.
                </>
              )}
            </p>
            <div class="buttons">
              <Doing class="button quiet" onClick={() => decide(false)}>
                Don't allow
              </Doing>
              <Doing onClick={() => decide(true)}>Allow</Doing>
            </div>
          </>
        )}
      </div>
      <p class="hint">
        Signed in as {me.value?.label || 'you'}.{' '}
        <button type="button" class="plain" onClick={() => void signOut()}>
          Use another account
        </button>
      </p>
    </main>
  );
}
