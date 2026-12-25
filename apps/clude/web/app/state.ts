// What the whole app knows: who is signed in, what is set up, and how it should look.

import { computed, signal } from '@preact/signals';
import type { Start } from './types';

export const start = signal<Start | null>(null);
export const me = computed(() => start.value?.me ?? null);
export const usage = computed(() => start.value?.usage ?? null);

export function put(changes: Partial<Start>): void {
  if (start.value) start.value = { ...start.value, ...changes };
}

export function welcome(answer: Start): void {
  start.value = answer;
  // For the website, which cannot see the cookie.
  if (answer.me) remember('clude:in', '1');
  else forget('clude:in');
}

/** The session has ended, here or somewhere else. */
export function signedOut(): void {
  forget('clude:in');
  put({ me: null, usage: undefined });
}

// Some browsers do not let pages keep anything. Then things are simply not remembered.

export function remember(name: string, value: string): void {
  try {
    localStorage.setItem(name, value);
  } catch {}
}
export function recall(name: string): string | null {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
}
export function forget(name: string): void {
  try {
    localStorage.removeItem(name);
  } catch {}
}

export type Theme = 'auto' | 'light' | 'dark';
export const theme = signal<Theme>((recall('clude:theme') as Theme) ?? 'auto');

/** Around the page, where a phone shows its own colour. */
const AROUND = { light: '#ffffff', dark: '#0d0f18' };
function around(value: Theme): void {
  for (const it of document.querySelectorAll<HTMLMetaElement>('meta[name=theme-color]')) {
    it.content = AROUND[value === 'auto' ? (it.media.includes('dark') ? 'dark' : 'light') : value];
  }
}
around(theme.value);

export function setTheme(value: Theme): void {
  theme.value = value;
  around(value);
  if (value === 'auto') {
    forget('clude:theme');
    delete document.documentElement.dataset.theme;
  } else {
    remember('clude:theme', value);
    document.documentElement.dataset.theme = value;
  }
}
