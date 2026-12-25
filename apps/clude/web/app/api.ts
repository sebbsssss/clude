// Talking to our own server.

import { signedOut } from './state';
import type { Change } from './types';

/** Something went wrong, in words for the person. */
export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** What was done all the same before it went wrong. */
    readonly results: Change[] = [],
  ) {
    super(message);
  }
}

export const said = (error: unknown): string => (error instanceof Problem ? error.message : 'That did not work. Try again');

async function ask(method: string, path: string, body?: BodyInit, type?: string): Promise<Response> {
  let answer: Response;
  try {
    answer = await fetch(`/api/app${path}`, { method, body, headers: type ? { 'content-type': type } : {} });
  } catch {
    throw new Problem(0, 'offline', 'Clude cannot be reached. Check your connection and try again');
  }
  if (answer.ok) return answer;
  const told = await answer.json().catch(() => null);
  if (answer.status === 401 && told?.code === 'not_signed_in') signedOut();
  throw new Problem(answer.status, told?.code ?? 'unknown', told?.error ?? 'Something went wrong on our side. Try again in a moment', told?.results);
}

export async function call<T = void>(method: string, path: string, body?: unknown): Promise<T> {
  const answer = await ask(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : 'application/json');
  return answer.status === 204 ? (undefined as T) : await answer.json();
}

export async function upload<T = void>(method: string, path: string, file: Blob): Promise<T> {
  const answer = await ask(method, path, file, 'application/octet-stream');
  return answer.status === 204 ? (undefined as T) : await answer.json();
}

/** An answer that arrives in pieces. Ends quietly when it is complete, and with an error when it breaks off. */
export async function* stream<T>(path: string, body: unknown): AsyncGenerator<T> {
  const answer = await ask('POST', path, JSON.stringify(body), 'application/json');
  const reader = answer.body!.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    rest += value;
    for (let end = rest.indexOf('\n\n'); end >= 0; end = rest.indexOf('\n\n')) {
      const data = rest
        .slice(0, end)
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      rest = rest.slice(end + 2);
      if (data) yield JSON.parse(data);
    }
  }
}
