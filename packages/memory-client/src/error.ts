/**
 * A call that did not succeed. Look at `code`, it never changes. The message may.
 *
 * Without an answer from Clude, `status` is undefined and `code` is "connection" or "timeout".
 */
export class CludeError extends Error {
  override readonly name = 'CludeError';

  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    /** Tell us this id when you ask for help. */
    readonly requestId?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
