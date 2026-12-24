import Stripe from 'stripe';
import { MemoryError } from '@clude/memory-engine';

/** An answer to the customer that is not a success. `code` never changes, `message` may. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Seconds after which trying again makes sense. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** What the customer gets to see. Details of our own trouble stay in the log. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof MemoryError) return fromMemoryError(err);
  if (err instanceof Stripe.errors.StripeError) {
    return new ApiError(503, 'unavailable', 'The payment service does not answer right now. Try again in a moment', 5);
  }
  if (isBodyError(err)) {
    if (err.type === 'entity.too.large') return new ApiError(413, 'too_large', 'The request is larger than 1 MB. Send the conversation in parts');
    if (err.type === 'entity.parse.failed') return new ApiError(400, 'invalid_request', 'The body is not valid JSON');
    if (err.status < 500) return new ApiError(err.status, 'invalid_request', 'The body could not be read');
  }
  return new ApiError(500, 'internal', 'Something went wrong on our side. Try again, and tell us if it stays');
}

function fromMemoryError(err: MemoryError): ApiError {
  switch (err.code) {
    case 'unavailable':
      return new ApiError(503, 'unavailable', 'Clude cannot answer right now. Try again in a moment', 5);
    case 'busy':
      return new ApiError(429, 'busy', err.message, 5);
    case 'declined':
    case 'too_long':
      return new ApiError(422, err.code, err.message);
    case 'storage_full':
      return new ApiError(402, 'storage_full', 'The storage of your plan is full. Delete memories you no longer need or choose a bigger plan');
    case 'duplicate':
      return new ApiError(409, 'duplicate', err.message);
  }
}

/** Errors of Express's own body reader. */
function isBodyError(err: unknown): err is Error & { type: string; status: number } {
  return err instanceof Error && 'type' in err && typeof err.type === 'string' && 'status' in err && typeof err.status === 'number';
}
