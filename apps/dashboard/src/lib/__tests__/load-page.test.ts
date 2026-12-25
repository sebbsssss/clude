import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadPage } from '../load-page';

const Page = () => null;
const gone = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));

const fetchMock = vi.fn();
const reload = vi.fn();
let stored: Map<string, string>;

/** 'waiting' when the promise does not settle, as during a reload. */
const outcome = (p: Promise<unknown>) =>
  Promise.race([p.then(() => 'page', () => 'error'), new Promise((r) => setTimeout(r, 20, 'waiting'))]);

beforeEach(() => {
  stored = new Map();
  reload.mockReset();
  fetchMock.mockReset().mockImplementation(async () => new Response('<!doctype html>'));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('window', { location: { reload } });
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('loadPage', () => {
  it('hands the page to React.lazy without asking the server anything else', async () => {
    expect(await loadPage(async () => Page)).toEqual({ default: Page });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('loads the app again when the file of the page is gone', async () => {
    expect(await outcome(loadPage(gone))).toBe('waiting');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('gives up instead of reloading again when the page still fails after the reload', async () => {
    await outcome(loadPage(gone));
    expect(await outcome(loadPage(gone))).toBe('error');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('may reload again at the next deploy, once a page has loaded in between', async () => {
    await outcome(loadPage(gone));
    await loadPage(async () => Page);
    expect(await outcome(loadPage(gone))).toBe('waiting');
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['answers with an error', async () => new Response('', { status: 502 })],
  ])('does not leave the app when the server %s', async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    expect(await outcome(loadPage(gone))).toBe('error');
    expect(reload).not.toHaveBeenCalled();
  });
});
