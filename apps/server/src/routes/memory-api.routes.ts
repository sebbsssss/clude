/**
 * The Clude Memory API that customers pay for. Described for them in apps/web/memory-api/docs.md.
 *
 * `memoryRoutes` holds the calls themselves and is used twice: at /api/v1, opened with an API key,
 * and at /api/platform/memory, opened with the login of the dashboard.
 */
import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { createChildLogger } from '@clude/shared/core/logger';
import { MemoryError } from '@clude/memory-engine';
import type { Memory } from '@clude/memory-engine';
import { apiCacheControl, securityHeaders } from '../middleware.js';
import { countTokens, giveBack, openWithKey, standingOf } from '../lib/memory-api/accounts.js';
import type { Caller, Kind } from '../lib/memory-api/accounts.js';
import { ApiError, toApiError } from '../lib/memory-api/api-error.js';
import { memoryEngine, missingSettings } from '../lib/memory-api/engine.js';
import { hashKey, keyFrom } from '../lib/memory-api/keys.js';
import {
  notFound,
  readAdd,
  readChange,
  readDeleteAll,
  readList,
  readMemoryId,
  readPeople,
  readSearch,
  writeCursor,
} from '../lib/memory-api/requests.js';

const log = createChildLogger('memory-api');

/** Finds the account behind a request and takes one `kind` from its monthly allowance. */
type Open = (req: Request, kind: Kind) => Promise<Caller>;
type Work = (caller: Caller, req: Request) => Promise<unknown>;

// ── The calls ────────────────────────────────────────────────────────────────────────────────────

export function memoryRoutes(open: Open): Router {
  const router = Router();

  /** Opens the account, does the work, answers. A call that failed on our side is not counted. */
  const call =
    (kind: Kind | ((req: Request) => Kind), work: Work): RequestHandler =>
    async (req, res, next) => {
      try {
        const takes = typeof kind === 'function' ? kind(req) : kind;
        const caller = await open(req, takes);
        showAllowance(res, caller, caller.used);
        if (!caller.allowed) throw usedUp(takes, caller);
        try {
          res.json(await work(caller, req));
        } catch (err) {
          if (takes && !isPaidFor(err)) {
            await giveBack(caller, takes).then(
              () => showAllowance(res, caller, caller.used - 1),
              (failure) => log.error({ err: failure, account: caller.accountId, kind: takes }, 'Could not give back a call'),
            );
          }
          throw err;
        }
      } catch (err) {
        next(err);
      }
    };

  router.use((_req, _res, next) => {
    next(missingSettings().length > 0 ? new ApiError(503, 'unavailable', 'The Clude Memory API is not set up on this server') : undefined);
  });

  router.post('/memories', call('add', async (caller, req) => {
    const add = readAdd(req.body);
    if (caller.memoriesStored >= caller.maxMemories) throw storageFull();
    if (add.conversation.length === 0) return { results: [] };
    const changes = await memoryEngine().add(caller.accountId, {
      ...add,
      onTokens: (used) => {
        countTokens(caller, used).catch((err) => log.error({ err, account: caller.accountId }, 'Could not count tokens'));
      },
    });
    return {
      results: changes.map((c) => ({
        id: c.id,
        event: c.event,
        memory: c.memory,
        previous_memory: c.previousMemory,
        event_date: c.eventDate,
      })),
    };
  }));

  router.post('/memories/search', call('search', async (caller, req) => {
    const found = await memoryEngine().search(caller.accountId, readSearch(req.body));
    return { results: found.map((m) => ({ ...shown(m), score: Math.round(m.score * 10_000) / 10_000 })) };
  }));

  router.get('/memories', call(null, async (caller, req) => {
    const request = readList(req.query);
    const memories = await memoryEngine().list(caller.accountId, request);
    const last = memories.at(-1);
    return {
      results: memories.map(shown),
      next_cursor: last && memories.length === request.limit ? writeCursor([last.createdAt, last.id]) : null,
    };
  }));

  router.delete('/memories', call(null, async (caller, req) => ({
    deleted: await memoryEngine().deleteAll(caller.accountId, readDeleteAll(req.query)),
  })));

  router.get('/memories/:id', call(null, async (caller, req) => {
    const memory = await memoryEngine().get(caller.accountId, readMemoryId(req.params.id));
    if (!memory) throw notFound();
    return shown(memory);
  }));

  router.get('/memories/:id/history', call(null, async (caller, req) => {
    const history = await memoryEngine().history(caller.accountId, readMemoryId(req.params.id));
    if (!history) throw notFound();
    return { results: history.map((h) => ({ event: h.event, memory: h.memory, previous_memory: h.previousMemory, at: h.at })) };
  }));

  // A new text needs a new vector, which costs us as much as an add.
  router.patch('/memories/:id', call((req) => (req.body?.memory === undefined ? null : 'add'), async (caller, req) => {
    const memory = await memoryEngine().update(caller.accountId, readMemoryId(req.params.id), readChange(req.body));
    if (!memory) throw notFound();
    return shown(memory);
  }));

  router.delete('/memories/:id', call(null, async (caller, req) => {
    if (!(await memoryEngine().delete(caller.accountId, readMemoryId(req.params.id)))) throw notFound();
    return { deleted: 1 };
  }));

  router.get('/users', call(null, async (caller, req) => {
    const { limit, after } = readPeople(req.query);
    const people = await memoryEngine().people(caller.accountId, after, limit);
    const last = people.at(-1);
    return {
      results: people.map((p) => ({ user_id: p.userId, memories: p.memories, last_added_at: p.lastAddedAt })),
      next_cursor: last && people.length === limit ? writeCursor(last.userId) : null,
    };
  }));

  router.get('/usage', call(null, async (caller) => {
    const { plan, adds, searches, memories, periodStart, resetsAt } = await standingOf(caller.accountId);
    return { plan, adds, searches, memories, period_start: periodStart, resets_at: resetsAt };
  }));

  router.use((_req, _res, next) => next(new ApiError(404, 'not_found', 'There is no such address in the Clude Memory API')));
  router.use(sendError);
  return router;
}

function shown(m: Memory): Record<string, unknown> {
  return {
    id: m.id,
    memory: m.memory,
    user_id: m.userId,
    agent_id: m.agentId,
    app_id: m.appId,
    run_id: m.runId,
    event_date: m.eventDate,
    metadata: m.metadata,
    created_at: m.createdAt,
    updated_at: m.updatedAt,
  };
}

/** The model or the vector service has done its work and we have paid for it, whatever happened after. */
function isPaidFor(err: unknown): boolean {
  return err instanceof MemoryError && ['declined', 'too_long', 'storage_full', 'duplicate'].includes(err.code);
}

function showAllowance(res: Response, caller: Caller, used: number): void {
  if (caller.limit === null) return;
  res.set({
    'clude-monthly-limit': String(caller.limit),
    'clude-monthly-remaining': String(caller.limit - used),
    'clude-monthly-reset': caller.resetsAt,
  });
}

function usedUp(kind: Kind, caller: Caller): ApiError {
  const what = kind === 'add' ? 'adds' : 'searches';
  return new ApiError(
    402,
    'monthly_limit_reached',
    `All ${(caller.limit ?? 0).toLocaleString('en-US')} ${what} of this month are used. They start again on ${caller.resetsAt.slice(0, 10)}, or choose a bigger plan`,
  );
}

function storageFull(): ApiError {
  return toApiError(new MemoryError('storage_full', 'The storage of this plan is full'));
}

/** The last step of every router here. Customers see a short text, the log sees the reason. */
export function sendError(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const error = toApiError(err);
  if (error.status >= 500) log.error({ err, requestId: res.get('clude-request-id'), method: req.method }, 'Memory API call failed');
  if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
  res.status(error.status).json({ error: error.message, code: error.code });
}

export const giveRequestId: RequestHandler = (_req, res, next) => {
  res.set('clude-request-id', randomUUID());
  next();
};

// ── For programs: /api/v1 ────────────────────────────────────────────────────────────────────────

function keyHashOf(req: Request): string | null {
  const key = keyFrom(req.get('authorization'));
  return key && hashKey(key);
}

function wrongKey(): ApiError {
  return new ApiError(401, 'invalid_key', 'Send a valid API key as "Authorization: Bearer clude_sk_…". You can create one in the Clude dashboard');
}

const perMinute = (limit: number, keyGenerator?: (req: Request) => string): RequestHandler =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    handler: (_req, _res, next) => next(new ApiError(429, 'too_many_requests', 'Too many requests in one minute. Slow down and try again')),
  });

/**
 * Has to be mounted before the app's own JSON reader, because conversations are larger than what
 * that one accepts. Sends no CORS headers: a key must never be used from a web page.
 */
export function memoryApiRoutes(): Router {
  const missing = missingSettings();
  if (missing.length > 0) log.error({ missing }, 'The memory API is switched on but not set up. It answers 503');

  const router = Router();
  router.use(giveRequestId, securityHeaders, apiCacheControl);
  router.use(perMinute(1_200));
  router.use((req, _res, next) => next(keyHashOf(req) ? undefined : wrongKey()));
  router.use(perMinute(600, (req) => keyHashOf(req) ?? ''));
  router.use(express.json({ limit: '1mb', type: () => true })); // also when Content-Type was forgotten
  router.use(
    memoryRoutes(async (req, kind) => {
      const hash = keyHashOf(req);
      const caller = hash && (await openWithKey(hash, kind));
      if (!caller) throw wrongKey();
      return caller;
    }),
  );
  router.use(sendError);
  return router;
}
