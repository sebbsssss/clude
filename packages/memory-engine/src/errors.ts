export type MemoryErrorCode =
  /** A service we depend on (model, vectors, database) did not answer properly. Trying again helps. */
  | 'unavailable'
  /** Too many adds are already waiting for this one person. */
  | 'busy'
  /** The model refused to read this conversation. Trying again does not help. */
  | 'declined'
  /** More facts than fit in one answer: the conversation has to be split. */
  | 'too_long'
  | 'storage_full'
  /** Another memory of this person already says exactly this. */
  | 'duplicate';

export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MemoryError';
  }
}
