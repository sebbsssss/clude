import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { useBalance } from '../useBalance';

const { getBalance, auth } = vi.hoisted(() => ({
  getBalance: vi.fn(),
  auth: { authenticated: true },
}));
vi.mock('../../lib/api', () => ({ api: { getBalance } }));
vi.mock('../AuthContext', () => ({ useAuthContext: () => auth }));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

// The hook renders nothing, so React only needs a document and a container that accept listeners.
class FakeDocument extends EventTarget {
  hidden = false;
  nodeType = 9;
  activeElement = null;
}

let doc: FakeDocument;
let root: Root;
let hook: ReturnType<typeof useBalance>;

function Probe() {
  hook = useBalance();
  return null;
}

const render = () => act(async () => root.render(createElement(Probe)));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setHidden = (hidden: boolean) =>
  act(async () => {
    doc.hidden = hidden;
    doc.dispatchEvent(new Event('visibilitychange'));
  });
const answer = (balance_usdc: number) =>
  getBalance.mockResolvedValue({ balance_usdc, wallet_address: 'wallet' });

beforeEach(async () => {
  vi.useFakeTimers();
  doc = new FakeDocument();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document: doc, HTMLIFrameElement: class {} }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  auth.authenticated = true;
  answer(5);
  const { createRoot } = await import('react-dom/client');
  const container = Object.assign(new EventTarget(), { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc });
  root = createRoot(container as unknown as HTMLElement);
  await render();
  expect(hook.balance?.balance_usdc).toBe(5);
  getBalance.mockClear(); // the check on load is not what these tests count
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useBalance', () => {
  it('checks every 30 s while the tab is visible', async () => {
    await pass(5 * MINUTE);
    expect(getBalance).toHaveBeenCalledTimes(10);
  });

  it('makes no request in a hidden tab, one on return, and then goes on as before', async () => {
    await setHidden(true);
    await pass(5 * MINUTE);
    expect(getBalance).toHaveBeenCalledTimes(0);

    await setHidden(false);
    expect(getBalance).toHaveBeenCalledTimes(1);

    await pass(MINUTE);
    expect(getBalance).toHaveBeenCalledTimes(3);
  });

  it('shows a top-up paid in another tab as soon as this one is visible again', async () => {
    await setHidden(true);
    answer(25);
    await pass(MINUTE);
    expect(getBalance).not.toHaveBeenCalled();

    await setHidden(false);
    expect(hook.balance?.balance_usdc).toBe(25);
  });

  it('shows a top-up paid in another window while this one stays visible', async () => {
    answer(25);
    await pass(30 * SECOND);
    expect(hook.balance?.balance_usdc).toBe(25);
  });

  it('asks nothing extra after a glance at another tab, and keeps the next regular check', async () => {
    await setHidden(true);
    answer(25);
    await pass(10 * SECOND);
    await setHidden(false);
    expect(getBalance).not.toHaveBeenCalled();

    await pass(20 * SECOND);
    expect(getBalance).toHaveBeenCalledTimes(1);
    expect(hook.balance?.balance_usdc).toBe(25);
  });

  it('keeps the fast checks after a top-up running while the tab is hidden', async () => {
    await setHidden(true);
    await act(async () => hook.pollUntilUpdated(5));
    await pass(20 * SECOND);
    expect(getBalance).toHaveBeenCalledTimes(4);

    answer(25);
    await pass(5 * SECOND);
    expect(hook.balance?.balance_usdc).toBe(25);
  });

  it('takes the balance from a chat reply while the tab is hidden', async () => {
    await setHidden(true);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('balance-updated', { detail: 4.5 }));
    });
    expect(hook.balance?.balance_usdc).toBe(4.5);
  });

  it('stops for good after signing out', async () => {
    await setHidden(true);
    await pass(MINUTE);
    auth.authenticated = false;
    await render();
    await setHidden(false);
    await pass(MINUTE);
    expect(getBalance).not.toHaveBeenCalled();
    expect(hook.balance).toBeNull();
  });
});
