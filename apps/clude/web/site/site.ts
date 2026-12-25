// The website works without this. It adds: copying, taking the first sentence along into the app, and
// the shortcut into Cursor.

import { forCursor } from '../app/links';

// The app leaves this behind, because pages cannot see the cookie.
if (localStorage.getItem('clude:in')) {
  for (const it of document.querySelectorAll<HTMLElement>('[data-out]')) it.hidden = true;
  for (const it of document.querySelectorAll<HTMLElement>('[data-in]')) it.hidden = false;
}

document.addEventListener('click', async (event) => {
  const button = (event.target as Element).closest<HTMLElement>('[data-copy]');
  if (!button) return;
  const from = button.dataset.copy ? document.getElementById(button.dataset.copy) : button.previousElementSibling;
  await navigator.clipboard.writeText(from?.textContent?.trim() ?? '');
  const before = button.textContent;
  button.textContent = 'Copied';
  setTimeout(() => (button.textContent = before), 1600);
});

// Not in the address: what somebody writes about themselves does not belong into any log.
document.addEventListener('submit', (event) => {
  const field = (event.target as Element).querySelector<HTMLInputElement>('[data-say]');
  if (field?.value.trim()) sessionStorage.setItem('clude:say', field.value.trim());
});

// Without a mouse there is no Cursor either. The link then leads to the page that explains it.
const cursor = document.querySelector<HTMLAnchorElement>('[data-cursor]');
const address = document.getElementById('address')?.textContent;
if (cursor && address && matchMedia('(pointer: fine)').matches) cursor.href = forCursor(address);
