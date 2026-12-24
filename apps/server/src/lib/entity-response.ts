import type { OwnerEntityDetail } from '@clude/brain/memory/owner-graph';

/** The entity answer that the dashboard and the mobile app read, for /api/graph and /api/cortex. */
export function entityDetailResponse({ entity, memories, connected }: OwnerEntityDetail) {
  return {
    entity,
    memories: memories.slice(0, 20).map(({ salience: _salience, ...memory }) => memory),
    relatedEntities: connected.slice(0, 10).map((c) => ({
      entityId: c.id,
      cooccurrenceCount: c.count,
      avgSalience: c.avgSalience,
    })),
    relations: connected.map((c) => ({
      type: 'co_mentioned',
      strength: c.strength,
      direction: 'outgoing',
      target: { id: c.id, name: c.name, entity_type: c.type },
    })),
  };
}
