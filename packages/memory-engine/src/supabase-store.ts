/**
 * The store on Supabase. All rules live in the database functions of migration 050_memory_api.sql;
 * this file only passes values in and checks what comes back.
 */
import { z } from 'zod';
import { MemoryError } from './errors';
import type { Memory, MemoryStore, Owner, WrittenChange } from './types';

/** The one method we need from a Supabase client. */
export interface RpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;
}

const given = z.string().transform((v) => (v === '' ? null : v));
const memoryRow = z.object({
  id: z.string(),
  memory: z.string(),
  user_id: given,
  agent_id: given,
  app_id: given,
  run_id: given,
  event_date: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string(),
  updated_at: z.string(),
});
const scoredRow = memoryRow.extend({ score: z.number() });
const knownRow = z.object({ id: z.string(), memory: z.string(), event_date: z.string().nullable(), more: z.boolean() });
const appliedRow = z.object({
  event: z.enum(['ADD', 'UPDATE', 'DELETE', 'NONE']),
  id: z.string(),
  memory: z.string().nullable(),
  previous_memory: z.string().nullable(),
  event_date: z.string().nullable(),
});
const historyRow = z.object({ old_memory: z.string(), new_memory: z.string(), changed_at: z.string() });
const personRow = z.object({ user_id: z.string(), memories: z.number(), last_added_at: z.string() });

function toMemory(row: z.infer<typeof memoryRow>): Memory {
  return {
    id: row.id,
    memory: row.memory,
    userId: row.user_id,
    agentId: row.agent_id,
    appId: row.app_id,
    runId: row.run_id,
    eventDate: row.event_date,
    metadata: row.metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toChangeRow(change: WrittenChange): Record<string, unknown> {
  if (change.op === 'forget') return { op: 'forget', id: change.id };
  return {
    op: change.op,
    ...(change.op === 'replace' ? { id: change.id, seen: change.seen } : {}),
    memory: change.memory,
    event_date: change.eventDate,
    metadata: change.metadata,
    embedding: change.embedding,
  };
}

const names = (owner: Owner) => ({
  p_user: owner.userId,
  p_agent: owner.agentId,
  p_app: owner.appId,
  p_run: owner.runId,
});

export function supabaseStore(client: RpcClient): MemoryStore {
  async function call<T>(fn: string, args: Record<string, unknown>, shape: z.ZodType<T>): Promise<T> {
    const { data, error } = await client.rpc(fn, args);
    if (error) {
      if (error.message.includes('storage_full')) {
        throw new MemoryError('storage_full', 'The storage of this plan is full');
      }
      if (error.code === '23505') {
        throw new MemoryError('duplicate', 'Another memory of this person already says exactly this');
      }
      throw new MemoryError('unavailable', `The database refused ${fn}`, { cause: error });
    }
    const parsed = shape.safeParse(data);
    if (!parsed.success) {
      throw new MemoryError('unavailable', `The database gave an unexpected answer to ${fn}`, { cause: parsed.error });
    }
    return parsed.data;
  }

  return {
    async known(account, owner, max, near) {
      const rows = await call(
        'platform_known',
        {
          p_account: account,
          p_user: owner.userId,
          p_agent: owner.agentId,
          p_app: owner.appId,
          p_max: max,
          p_near: near ?? null,
        },
        z.array(knownRow),
      );
      return {
        more: rows[0]?.more ?? false,
        memories: rows.map((r) => ({ id: r.id, memory: r.memory, eventDate: r.event_date })),
      };
    },

    async apply(account, owner, changes) {
      const rows = await call(
        'platform_apply',
        { p_account: account, ...names(owner), p_changes: changes.map(toChangeRow) },
        z.array(appliedRow),
      );
      return rows.map((r) => ({
        event: r.event,
        id: r.id,
        memory: r.memory,
        previousMemory: r.previous_memory,
        eventDate: r.event_date,
      }));
    },

    async search(account, request) {
      const rows = await call(
        'platform_search',
        {
          p_account: account,
          ...names(request.owner),
          p_query: request.query,
          p_embedding: request.embedding ? JSON.stringify(request.embedding) : null,
          p_metadata: request.metadata,
          p_limit: request.limit,
          p_min_score: request.minScore,
        },
        z.array(scoredRow),
      );
      return rows.map((r) => ({ ...toMemory(r), score: r.score }));
    },

    async list(account, request) {
      const rows = await call(
        'platform_list',
        {
          p_account: account,
          ...names(request.owner),
          p_metadata: request.metadata,
          p_limit: request.limit,
          p_before: request.before?.createdAt ?? null,
          p_before_id: request.before?.id ?? null,
        },
        z.array(memoryRow),
      );
      return rows.map(toMemory);
    },

    async get(account, id) {
      const [row] = await call('platform_get', { p_account: account, p_id: id }, z.array(memoryRow));
      return row ? toMemory(row) : null;
    },

    async history(account, id) {
      const rows = await call('platform_history', { p_account: account, p_id: id }, z.array(historyRow));
      return rows.map((r) => ({ oldMemory: r.old_memory, newMemory: r.new_memory, changedAt: r.changed_at }));
    },

    async update(account, id, change) {
      const [row] = await call(
        'platform_update',
        {
          p_account: account,
          p_id: id,
          p_memory: change.memory,
          p_embedding: change.embedding ? JSON.stringify(change.embedding) : null,
          p_metadata: change.metadata,
        },
        z.array(memoryRow),
      );
      return row ? toMemory(row) : null;
    },

    async delete(account, id) {
      return (await call('platform_delete', { p_account: account, p_id: id }, z.number())) > 0;
    },

    async deleteAll(account, owner) {
      return call('platform_delete', { p_account: account, p_id: null, ...names(owner) }, z.number());
    },

    async people(account, after, limit) {
      const rows = await call(
        'platform_people',
        { p_account: account, p_after: after, p_limit: limit },
        z.array(personRow),
      );
      return rows.map((r) => ({ userId: r.user_id, memories: r.memories, lastAddedAt: r.last_added_at }));
    },
  };
}
