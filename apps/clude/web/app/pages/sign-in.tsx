import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import logo from '../../images/logo.svg';
import { Problem, said } from '../api';
import { Waiting } from '../icons';
import { sendCode, settings, useCode, useWallet } from '../privy';
import { path } from '../router';
import { start } from '../state';
import { said as first } from '../first';
import { iconOf, lookForWallets, open, type Wallet, wallets } from '../wallets';

export function SignIn() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [withWallet, setWithWallet] = useState(true);
  const human = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const possible = !!start.value!.sign_in;

  useEffect(() => {
    document.title = 'Sign in · Clude';
    if (!possible) return;
    lookForWallets();
    settings().then(
      (it) => setWithWallet(it.solana_wallet_auth !== false),
      () => {},
    );
  }, []);
  useLayoutEffect(() => field.current?.focus(), [sent]);

  const attempt = async (what: string, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    setProblem('');
    try {
      await work();
    } catch (error) {
      setProblem(said(error));
      if (what === 'code') setCode('');
    }
    setBusy('');
  };
  const send = () =>
    attempt('email', async () => {
      await sendCode(email.trim(), human.current!);
      setSent(true);
    });
  const check = (digits: string) => attempt('code', () => useCode(email.trim(), digits));
  const byWallet = (wallet: Wallet) =>
    attempt(wallet.name, async () => {
      const refused = () => Promise.reject(new Problem(0, '', `${wallet.name} did not agree. Open it and try again`));
      const it = await open(wallet).catch(refused);
      if (it) await useWallet(it.address, (text) => it.sign(text).catch(refused), human.current!);
    });

  const allowing = path.value === '/app/allow';
  const trouble = problem && (
    <p class="refused" role="alert">
      {problem}.
    </p>
  );
  return (
    <main class="sign-in">
      <a class="logo" href="/" aria-label="Clude, to the website" dangerouslySetInnerHTML={{ __html: logo }} />
      <div class="form">
        <h1>{sent ? 'Look into your mailbox' : allowing ? 'Sign in to connect the app' : 'Sign in or start new'}</h1>
        {!possible && <p>Signing in is not set up on this server.</p>}
        {possible && !sent && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            {first.value && !allowing && (
              <figure>
                <div class="card">{first.value}</div>
                <figcaption>Clude gets to know this as soon as you are in.</figcaption>
              </figure>
            )}
            <label class="field">
              <span>Your email address</span>
              <input
                ref={field}
                type="email"
                required
                autocomplete="email"
                maxLength={200}
                value={email}
                onInput={(event) => setEmail(event.currentTarget.value)}
              />
            </label>
            <button class="button" disabled={!!busy}>
              {busy === 'email' && <Waiting />}
              Send me a code
            </button>
          </form>
        )}
        {sent && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (code.length === 6) void check(code);
            }}
          >
            <p>
              A code of six digits is on its way to <b>{email.trim()}</b>.
            </p>
            <label class="field">
              <span>The code</span>
              <input
                ref={field}
                class="code"
                inputmode="numeric"
                autocomplete="one-time-code"
                maxLength={6}
                value={code}
                readOnly={busy === 'code'}
                onInput={(event) => {
                  const digits = event.currentTarget.value.replace(/\D/g, '').slice(0, 6);
                  event.currentTarget.value = digits;
                  setCode(digits);
                  if (digits.length === 6) void check(digits);
                }}
              />
            </label>
            {trouble}
            <p class="hint">
              Nothing there? Look into the spam folder, or{' '}
              <button type="button" class="plain" disabled={!!busy} onClick={() => void send()}>
                send a new one
              </button>
              {' · '}
              <button type="button" class="plain" disabled={!!busy} onClick={() => (setSent(false), setCode(''), setProblem(''))}>
                use another address
              </button>
            </p>
          </form>
        )}
        {possible && !sent && withWallet && wallets.value.length > 0 && (
          <div class="by-wallet">
            <p>Or with a wallet</p>
            {wallets.value.map((wallet) => (
              <button type="button" class="button quiet" key={wallet.name} disabled={!!busy} onClick={() => void byWallet(wallet)}>
                {busy === wallet.name ? <Waiting /> : iconOf(wallet) && <img src={iconOf(wallet)} alt="" width={20} height={20} />}
                {wallet.name}
              </button>
            ))}
          </div>
        )}
        <div ref={human} />
        {!sent && trouble}
      </div>
      <p class="hint">
        By going on you accept the <a href="/terms">terms</a> and the <a href="/privacy">privacy policy</a>.
      </p>
    </main>
  );
}
