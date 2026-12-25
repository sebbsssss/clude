import { scopeToOwner } from '@clude/brain/memory';
import { getDb } from '@clude/shared/core/database';
import { createChildLogger } from '@clude/shared/core/logger';

const log = createChildLogger('memory-count');

/** How many memories the owner in scope has: `total` of getMemoryStats (0 if the count fails) in one query. */
export async function countOwnerMemories(): Promise<number> {
  const { count, error } = await scopeToOwner(
    getDb().from('memories').select('id', { count: 'exact', head: true }),
  );
  if (error) {
    log.warn({ error: error.message }, 'Failed to count memories');
    return 0;
  }
  return count ?? 0;
}
