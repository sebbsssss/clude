/**
 * Once a day all paid plans of the Memory API are compared with Stripe. Stripe tells us about every
 * change right away, so this finds work only when one of its notices was lost for good.
 */
import { createChildLogger } from '@clude/shared/core/logger';
import { copyAllSubscriptions, paymentsReady } from '../lib/memory-api/billing.js';

const log = createChildLogger('memory-api-billing-check');

const FIRST_AFTER_MS = 5 * 60_000;
const EVERY_MS = 24 * 60 * 60_000;

export function startMemoryApiBillingCheck(): void {
  if (!paymentsReady()) return;
  const check = () => {
    copyAllSubscriptions().catch((err: unknown) => log.error({ err }, 'The daily comparison with Stripe failed'));
  };
  setTimeout(check, FIRST_AFTER_MS).unref();
  setInterval(check, EVERY_MS).unref();
}
