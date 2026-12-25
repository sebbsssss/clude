import { createChildLogger } from './logger';

const log = createChildLogger('model-usage');

/** Token counts as the model provider reports them; a stream carries them in its last message. */
export interface ModelUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

export interface ModelCall {
  /** The answer ended. Without `usage` the provider sent no counts, and the line has none. */
  finished(usage?: ModelUsage): void;
  /** We cut the call off, for example because the visitor left. The counts come last, so there are none. */
  stopped(): void;
  /** The call broke. The caller logs the error, so there is no usage line. */
  failed(): void;
}

/**
 * Writes one info line when a model call ends: which function, which model, tokens, duration.
 * Never pass anything about the user or the text; `fn` is a fixed name from the code.
 *
 * With `signal`, aborting it counts as stopped. A call whose signal is already aborted
 * is never sent, so it gets no line.
 */
export function startModelCall(fn: string, model: string, signal?: AbortSignal): ModelCall {
  const startedAt = Date.now();
  let open = !signal?.aborted;

  const end = (result: { promptTokens?: number; completionTokens?: number; stopped?: true }): void => {
    if (!open) return;
    open = false;
    log.info({ fn, model, ...result, ms: Date.now() - startedAt }, 'Model call');
  };

  const call: ModelCall = {
    finished: (usage) => end({ promptTokens: usage?.prompt_tokens, completionTokens: usage?.completion_tokens }),
    stopped: () => end({ stopped: true }),
    failed: () => { open = false; },
  };
  signal?.addEventListener('abort', call.stopped, { once: true });
  return call;
}
