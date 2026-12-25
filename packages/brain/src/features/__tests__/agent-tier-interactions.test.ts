import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@clude/shared/core/database', () => ({
  getDb: vi.fn(),
}));

vi.mock('@clude/shared/core/logger', () => ({
  createChildLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { getDb } from '@clude/shared/core/database';
import { recordAgentInteraction } from '../agent-tier.js';

const mockGetDb = vi.mocked(getDb);

/** Fake database with one agent_keys row; records every read and update by agent id. */
function makeDb(row: { agent_id: string; total_interactions: number }) {
  const reads: string[] = [];
  const updates: { agentId: string; values: Record<string, unknown> }[] = [];
  const from = vi.fn((_table: string) => ({
    select: () => ({
      eq: (_column: string, agentId: string) => ({
        single: async () => {
          reads.push(agentId);
          return agentId === row.agent_id
            ? { data: { total_interactions: row.total_interactions }, error: null }
            : { data: null, error: { code: 'PGRST116' } };
        },
      }),
    }),
    update: (values: Record<string, unknown>) => ({
      eq: async (_column: string, agentId: string) => {
        updates.push({ agentId, values });
        return { error: null };
      },
    }),
  }));
  mockGetDb.mockReturnValue({ from } as unknown as ReturnType<typeof getDb>);
  return { from, reads, updates };
}

describe('recordAgentInteraction', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(['oauth:mcp_0123456789abcdef', 'oauth:client'])(
    'makes no database request for %s, which has no agent_keys row',
    async (agentId) => {
      const db = makeDb({ agent_id: 'agent_0123456789abcdef', total_interactions: 4 });

      await expect(recordAgentInteraction(agentId)).resolves.toBeUndefined();

      expect(db.from).not.toHaveBeenCalled();
    },
  );

  it('reads once and updates once for a registered agent', async () => {
    const agentId = 'agent_0123456789abcdef';
    const db = makeDb({ agent_id: agentId, total_interactions: 4 });

    await recordAgentInteraction(agentId);

    expect(db.from.mock.calls).toEqual([['agent_keys'], ['agent_keys']]);
    expect(db.reads).toEqual([agentId]);
    expect(db.updates).toEqual([
      { agentId, values: { total_interactions: 5, last_used: expect.any(String) } },
    ]);
  });
});
