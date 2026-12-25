import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { useMemory } from '../../hooks/useMemory';
import { V2App } from '../V2App';

const { api, shown } = vi.hoisted(() => ({
  api: { getMemoryStats: vi.fn(), getRecentMemories: vi.fn() },
  // What V2App hands to the two screens, which are not rendered here.
  shown: {} as { memHook?: ReturnType<typeof useMemory>; onComplete?: () => void },
}));
vi.mock('../../lib/api', () => ({ api }));
vi.mock('../../hooks/AuthContext', () => ({ useAuthContext: () => ({ ready: true, authenticated: true }) }));
vi.mock('../CcAuth', () => ({ CcAuth: () => null }));
vi.mock('../CcOnboarding', () => ({
  CcOnboarding: ({ onComplete }: typeof shown) => { shown.onComplete = onComplete; return null; },
}));
vi.mock('../CcChat', () => ({
  CcChat: ({ memHook }: typeof shown) => { shown.memHook = memHook; return null; },
}));

const storage = (entries: Record<string, string>) => {
  const map = new Map(Object.entries(entries));
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v) };
};

// Just enough of a document for React to put the loading text on the page.
const doc = Object.assign(new EventTarget(), { nodeType: 9, activeElement: null, createElement: () => element() });
const element = () =>
  Object.assign(new EventTarget(), {
    nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc, style: {},
    setAttribute() {}, appendChild() {}, removeChild() {},
  });

let root: Root;
let memories: string[];

async function open(onboarded: boolean) {
  vi.stubGlobal('localStorage', storage(onboarded ? { v2_onboarded: 'true' } : {}));
  const { createRoot } = await import('react-dom/client');
  root = createRoot(element() as unknown as HTMLElement);
  await act(async () => root.render(createElement(V2App)));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document: doc, HTMLIFrameElement: class {} }));
  vi.stubGlobal('sessionStorage', storage({ v2_entered: 'true' }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  delete shown.memHook;
  delete shown.onComplete;
  memories = [];
  api.getMemoryStats.mockReset().mockImplementation(async () => ({ total: memories.length }));
  api.getRecentMemories.mockReset().mockImplementation(async () => [...memories]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('V2App', () => {
  it('gives the chat the memories it has already loaded', async () => {
    memories = ['one', 'two'];
    await open(true);
    expect(shown.memHook?.stats?.total).toBe(2);
    expect(shown.memHook?.recent).toEqual(['one', 'two']);
    expect(api.getMemoryStats).toHaveBeenCalledTimes(1);
    expect(api.getRecentMemories).toHaveBeenCalledTimes(1);
  });

  it('counts a memory added in the introduction', async () => {
    await open(false);
    memories = ['first'];
    await act(async () => shown.onComplete?.());
    expect(shown.memHook?.stats?.total).toBe(1);
    expect(shown.memHook?.recent).toEqual(['first']);
  });

  it('keeps counting it when the load from before the introduction comes back last', async () => {
    let answerLate = (_: { total: number }) => {};
    api.getMemoryStats.mockReturnValueOnce(new Promise((resolve) => { answerLate = resolve; }));
    await open(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

    memories = ['first'];
    await act(async () => shown.onComplete?.());
    expect(shown.memHook?.stats?.total).toBe(1);

    await act(async () => answerLate({ total: 0 }));
    expect(shown.memHook?.stats?.total).toBe(1);
    expect(shown.memHook?.recent).toEqual(['first']);
  });
});
