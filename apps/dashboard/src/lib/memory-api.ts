/**
 * The calls behind the Memory API page.
 *
 * They are opened by the login itself. The other pages use the older key that `useAuth` keeps,
 * which knows nothing about plans and payments.
 */
import { getAccessToken } from '@privy-io/react-auth';

const BASE = `${import.meta.env.VITE_API_BASE || ''}/api/platform`;

export interface Plan {
  id: string;
  name: string;
  monthly_usd: number;
  adds: number;
  searches: number;
  memories: number;
}

export interface Offer {
  plans: Plan[];
  /** Whether plans can be bought on this server. */
  payments: boolean;
  /** Where to write with a question. */
  support: string;
}

export interface ApiKey {
  id: string;
  name: string;
  hint: string;
  created_at: string;
  last_used_at: string | null;
}

export interface Overview {
  plan: string;
  subscription: { status: string; ends_at: string | null } | null;
  adds: { used: number; limit: number };
  searches: { used: number; limit: number };
  memories: { stored: number; limit: number };
  resets_at: string;
  keys: ApiKey[];
}

export interface Memory {
  id: string;
  memory: string;
  created_at: string;
  score?: number;
}

export interface Page {
  results: Memory[];
  next_cursor: string | null;
}

export interface Change {
  id: string;
  event: 'ADD' | 'UPDATE' | 'DELETE' | 'NONE';
  memory: string;
  previous_memory: string | null;
}

let offer: Promise<Offer | null> | undefined;

/** The plans, or null when this server does not offer the Memory API or cannot be reached. */
export function loadOffer(): Promise<Offer | null> {
  offer ??= fetch(`${BASE}/plans`)
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => {
      offer = undefined; // ask again next time
      return null;
    });
  return offer;
}

async function call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object): Promise<T> {
  const token = await getAccessToken();
  if (!token) throw new Error('Your session has ended. Reload the page and sign in again.');
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('No connection. Check your internet and try again.');
  }
  const answer = await res.json().catch(() => null);
  if (!res.ok || !answer) throw new Error(answer?.error ?? 'Something went wrong on our side. Try again in a moment.');
  return answer;
}

const about = (person: string) => new URLSearchParams({ user_id: person });

export const memoryApi = {
  overview: () => call<Overview>('GET', '/overview'),
  /** Asks the payment service first, for people who come back from its pages. */
  refresh: () => call<Overview>('POST', '/refresh'),
  createKey: (name: string) => call<ApiKey & { key: string }>('POST', '/keys', { name }),
  deleteKey: (id: string) => call<unknown>('DELETE', `/keys/${id}`),
  checkout: (plan: string) => call<{ url: string }>('POST', '/checkout', { plan }),
  portal: () => call<{ url: string }>('POST', '/portal'),

  add: (person: string, text: string) => call<{ results: Change[] }>('POST', '/memory/memories', { messages: text, user_id: person }),
  search: (person: string, query: string) =>
    call<{ results: Memory[] }>('POST', '/memory/memories/search', { query, user_id: person, limit: 5 }),
  list: (person: string, cursor?: string) =>
    call<Page>('GET', `/memory/memories?${about(person)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
  delete: (id: string) => call<unknown>('DELETE', `/memory/memories/${id}`),
  deleteAll: (person: string) => call<{ deleted: number }>('DELETE', `/memory/memories?${about(person)}`),
  people: () => call<{ results: Array<{ user_id: string; memories: number }> }>('GET', '/memory/users?limit=100'),
};
