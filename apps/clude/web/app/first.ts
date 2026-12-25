// What somebody wrote on the home page, on its way into their first chat.

import { signal } from '@preact/signals';

function kept(): string {
  try {
    return sessionStorage.getItem('clude:say') ?? '';
  } catch {
    return '';
  }
}

export const said = signal(kept());

/** Takes it along. It is said only once. */
export function take(): string {
  const text = said.value;
  said.value = '';
  try {
    sessionStorage.removeItem('clude:say');
  } catch {}
  return text;
}
