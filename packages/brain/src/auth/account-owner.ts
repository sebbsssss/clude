import { createHash } from 'crypto';
import { getDb } from '@clude/shared/core/database';
import { createChildLogger } from '@clude/shared/core/logger';
import type { AgentRegistration } from '../features/agent-tier';

const log = createChildLogger('account-owner');

/**
 * The id an account's memories are stored under (`memories.owner_wallet`).
 *
 * Accounts created without a wallet get a fixed id derived from their agent id the first time the
 * key is used. Every route that serves an API key scopes to this id.
 */
export async function ensureAccountOwner(agent: AgentRegistration): Promise<string> {
  if (agent.owner_wallet) return agent.owner_wallet;

  const owner = createHash('sha256').update(`cortex:${agent.agent_id}`).digest('hex').slice(0, 44);
  const { error } = await getDb().from('agent_keys').update({ owner_wallet: owner }).eq('id', agent.id);
  if (error) {
    log.error({ err: error.message, agentId: agent.agent_id }, 'Could not save the owner id');
    throw new Error('Could not set up this account');
  }

  agent.owner_wallet = owner;
  log.info({ agentId: agent.agent_id }, 'Owner id assigned');
  return owner;
}
