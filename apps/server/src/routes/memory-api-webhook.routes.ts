import express, { Router } from 'express';
import { receiveNotice } from '../lib/memory-api/billing.js';
import { giveRequestId, sendError } from './memory-api.routes.js';

/**
 * Where Stripe tells us that something changed for a customer of the memory API. Mounted before the
 * app's JSON reader, because the signature is over the exact bytes. Anything but a 2xx answer makes
 * Stripe send the notice again later, so a failure here repairs itself.
 */
export function memoryApiWebhookRoutes(): Router {
  const router = Router();
  router.post('/webhook/stripe/memory-api', giveRequestId, express.raw({ type: () => true, limit: '1mb' }), (req, res, next) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    receiveNotice(body, req.get('stripe-signature') ?? '').then(() => res.json({ received: true }), next);
  });
  router.use('/webhook/stripe/memory-api', sendError);
  return router;
}
