import type { ComponentType } from 'react';

const RELOADED_KEY = 'clude-page-reloaded';

/** So that a reload does not trade the running app for the browser's own error page. */
async function serverAnswers(): Promise<boolean> {
  try {
    return (await fetch(import.meta.env.BASE_URL, { cache: 'no-store' })).ok;
  } catch {
    return false;
  }
}

/**
 * Loads the code of a page for React.lazy.
 *
 * A tab that stays open across a deploy asks for a file that no longer exists. Loading the app again
 * brings the new version and opens the same address. That happens once: if the page fails again right
 * after it, or the server does not answer, the error goes on to PageBoundary.
 */
export async function loadPage<P>(load: () => Promise<ComponentType<P>>): Promise<{ default: ComponentType<P> }> {
  try {
    const page = await load();
    sessionStorage.removeItem(RELOADED_KEY);
    return { default: page };
  } catch (err) {
    if (sessionStorage.getItem(RELOADED_KEY) || !(await serverAnswers())) throw err;
    sessionStorage.setItem(RELOADED_KEY, '1');
    window.location.reload();
    return new Promise(() => {}); // keeps the present screen until the browser leaves it
  }
}
