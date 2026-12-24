/**
 * Where a sign-in code may be sent: a secure web address, this computer, or a known desktop app.
 */
const THIS_COMPUTER = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Desktop apps that receive the code through their own link type instead of a web address. */
const APPS = new Map([
  ['cursor:', 'Cursor'],
  ['vscode:', 'Visual Studio Code'],
  ['vscode-insiders:', 'Visual Studio Code Insiders'],
]);

const CLAUDE = new Set(['claude.ai', 'claude.com']);

export interface Destination {
  /** Who receives the access, in words for the consent page. */
  label: string;
  isClaude: boolean;
}

/** Null when a sign-in must never be sent to this address. */
export function describeReturnAddress(address: string): Destination | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;

  const app = APPS.get(url.protocol);
  if (app) return { label: `${app} on this computer`, isClaude: false };

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (THIS_COMPUTER.has(url.hostname)) return { label: 'an app on this computer', isClaude: false };
  if (url.protocol !== 'https:') return null;
  return { label: url.hostname, isClaude: CLAUDE.has(url.hostname) };
}
