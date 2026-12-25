// Signing in. Privy sends the code or checks the wallet, and our server gets the proof.
//
// Their library weighs more than everything else in this app together, and only these four calls of it
// are needed. They are made here the way version 0.83 of @privy-io/js-sdk-core makes them.

import { Problem, call } from './api';
import { recall, remember, start, welcome } from './state';
import type { Start } from './types';

interface Settings {
  enabled_captcha_provider?: 'turnstile' | 'hcaptcha' | null;
  captcha_site_key?: string;
  custom_api_url?: string | null;
  email_auth?: boolean;
  solana_wallet_auth?: boolean;
}

const PATIENCE = 20_000;
let known: Promise<Settings> | undefined;

/** What is switched on at Privy for Clude. */
export function settings(): Promise<Settings> {
  const own = start.value!.sign_in!;
  known ??= ask<Settings>(own.url, `/apps/${own.app_id}`).catch((error) => {
    known = undefined;
    throw error;
  });
  return known;
}

async function ask<T>(base: string, path: string, body?: unknown): Promise<T> {
  const own = start.value!.sign_in!;
  let id = recall('privy:caid');
  if (!id) remember('privy:caid', (id = crypto.randomUUID()));
  let answer: Response;
  try {
    answer = await fetch(`${base.replace(/\/$/, '')}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'include',
      signal: AbortSignal.timeout(PATIENCE),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'privy-app-id': own.app_id,
        ...(own.client_id && { 'privy-client-id': own.client_id }),
        'privy-client': 'js-sdk-core:0.83.0',
        'privy-ca-id': id,
      },
    });
  } catch {
    throw new Problem(0, 'offline', 'The sign-in service cannot be reached. Check your connection and try again');
  }
  const told = await answer.json().catch(() => null);
  if (answer.ok) return told;
  throw new Problem(answer.status, told?.code ?? '', explained(answer.status, told?.code ?? ''));
}

function explained(status: number, code: string): string {
  if (status === 429 || code === 'too_many_requests') return 'Too many tries. Wait a minute, then try again';
  if (code === 'invalid_credentials') return 'That was not right. Check it and try again';
  if (code === 'invalid_captcha' || /captcha/.test(code)) return 'The check that you are human did not work. Try again';
  if (/disposable|plus_email|invalid_data/.test(code)) return 'This address cannot be used. Try another one';
  if (/allowlist|not_allowed|disabled/.test(code)) return 'Signing in is not open for this address';
  return 'Signing in did not work. Try again in a moment';
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const { custom_api_url } = await settings();
  return ask<T>(custom_api_url || start.value!.sign_in!.url, path, body);
}

/** Hands the proof to our own server, which answers with everything the app needs. */
async function enter({ token }: { token?: string | null }, label: string): Promise<void> {
  if (!token) throw new Problem(0, '', 'Signing in did not work. Try again in a moment');
  welcome(await call<Start>('POST', '/session', { token, label }));
}

export async function sendCode(email: string, box: HTMLElement): Promise<void> {
  await post('/passwordless/init', { email, ...(await human(box)) });
}

export async function useCode(email: string, code: string): Promise<void> {
  await enter(await post('/passwordless/authenticate', { email, code, mode: 'login-or-sign-up' }), email);
}

/** `sign` lets the wallet sign a text. */
export async function useWallet(address: string, sign: (text: Uint8Array<ArrayBuffer>) => Promise<Uint8Array>, box: HTMLElement): Promise<void> {
  const { nonce } = await post<{ nonce: string }>('/siws/init', { address, ...(await human(box)) });
  const message = `${location.host} wants you to sign in with your Solana account:
${address}

You are proving you own ${address}.

URI: ${location.origin}
Version: 1
Chain ID: mainnet
Nonce: ${nonce}
Issued At: ${new Date().toISOString()}
Resources:
- https://privy.io`;
  const signature = btoa(String.fromCharCode(...(await sign(new TextEncoder().encode(message)))));
  const proof = { message, signature, walletClientType: null, connectorType: null, mode: 'login-or-sign-up', message_type: 'plain' };
  await enter(await post('/siws/authenticate', proof), `${address.slice(0, 4)}…${address.slice(-4)}`);
}

// ── The check that nobody signs up with a program, when it is switched on at Privy ───────────────

interface Turnstile {
  render(box: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
}
interface HCaptcha extends Turnstile {
  execute(id: string, options: { async: true }): Promise<{ response: string }>;
}
declare global {
  interface Window {
    turnstile?: Turnstile;
    hcaptcha?: HCaptcha;
  }
}

async function human(box: HTMLElement): Promise<{ token?: string }> {
  const { enabled_captcha_provider: service, captcha_site_key: named } = await settings();
  if (!service || !named) return {};
  // "t:…" and "h:…" say whose key it is.
  const sitekey = named.replace(/^[th]:/, '');
  const failed = () => new Problem(0, 'captcha', explained(0, 'captcha'));
  const spot = box.appendChild(document.createElement('div'));
  try {
    if (service === 'turnstile') {
      await script('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
      const { turnstile } = window;
      if (!turnstile) throw failed();
      let id = '';
      const token = await new Promise<string>((done, refuse) => {
        const no = () => refuse(failed());
        id = turnstile.render(spot, { sitekey, action: start.value!.sign_in!.app_id, callback: done, 'error-callback': no, 'timeout-callback': no });
      });
      turnstile.remove(id);
      return { token };
    }
    await script('https://js.hcaptcha.com/1/api.js?render=explicit');
    const { hcaptcha } = window;
    if (!hcaptcha) throw failed();
    const id = hcaptcha.render(spot, { sitekey, size: 'invisible' });
    const { response } = await hcaptcha.execute(id, { async: true }).catch(() => Promise.reject(failed()));
    return { token: response };
  } finally {
    spot.remove();
  }
}

const loaded = new Map<string, Promise<void>>();
function script(src: string): Promise<void> {
  let it = loaded.get(src);
  if (!it) {
    it = new Promise((done, refuse) => {
      const tag = document.createElement('script');
      tag.src = src;
      tag.onload = () => done();
      tag.onerror = () => {
        loaded.delete(src);
        tag.remove();
        refuse(new Problem(0, 'captcha', 'The check that you are human could not be loaded. A blocker in your browser may be in the way'));
      };
      document.head.append(tag);
    });
    loaded.set(src, it);
  }
  return it;
}
