// Which page is shown. Links inside the app do not load anything anew.

import { signal } from '@preact/signals';

export const path = signal(location.pathname);

export function go(to: string, instead = false): void {
  history[instead ? 'replaceState' : 'pushState'](null, '', to);
  path.value = location.pathname;
}

addEventListener('popstate', () => (path.value = location.pathname));

document.addEventListener('click', (event) => {
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (link.origin !== location.origin || !/^\/app(\/|$)/.test(link.pathname) || link.target || link.hasAttribute('download')) return;
  event.preventDefault();
  if (link.href !== location.href) go(link.pathname + link.search);
});
