/**
 * One customer's knowledge graph: entities, counts, dates and connections, all worked out from the
 * customer's own memories. The `entities` table is shared by all accounts, so only the id, type and
 * name of an entity are taken from it.
 */
import { getDb } from '@clude/shared/core/database';
import { createChildLogger } from '@clude/shared/core/logger';
import type { EntityType } from './graph';

const log = createChildLogger('owner-graph');

/** The most rows Supabase returns for one request. */
const PAGE_SIZE = 1000;
/** Newest mentions first. An account with more than this gets a graph of its most recent memories. */
const MAX_MENTIONS = 5000;
/** How many of an entity's memories are used to find what it is connected to. */
const MAX_CONNECTED_MEMORIES = 200;

/** One entity named in one of the customer's memories. */
interface Mention {
  entity_id: number;
  memory_id: number;
  salience: number;
  entities: { id: number; entity_type: EntityType; name: string };
  memories: { id: number; memory_type: string; summary: string; importance: number; created_at: string };
}

export interface OwnerEntity {
  id: number;
  type: EntityType;
  name: string;
  // Not taken from the shared row (see above).
  aliases: string[];
  description: string | null;
  mentionCount: number;
  firstSeen: string;
  lastSeen: string;
}

export interface GraphNode {
  id: string;
  type: string;
  label: string;
  size: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  type: string;
  weight: number;
}

interface Connection {
  a: number;
  b: number;
  /** In how many memories the two are named together. */
  count: number;
  /** Summed, so divide by twice the count for the average. */
  salience: number;
}

async function loadMentions(
  owner: string,
  filter: { entityId?: number; memoryIds?: number[]; name?: string } = {},
): Promise<{ mentions: Mention[]; total: number }> {
  if (!owner) throw new Error('An owner is required to read a graph');

  const mentions: Mention[] = [];
  let total = 0;
  while (mentions.length < MAX_MENTIONS) {
    let query = getDb()
      .from('entity_mentions')
      .select(
        'entity_id, memory_id, salience, entities!inner(id, entity_type, name), ' +
          'memories!inner(id, memory_type, summary, importance, created_at)',
        { count: 'exact' },
      )
      .eq('memories.owner_wallet', owner);
    if (filter.entityId !== undefined) query = query.eq('entity_id', filter.entityId);
    if (filter.memoryIds) query = query.in('memory_id', filter.memoryIds);
    if (filter.name) query = query.ilike('entities.name', `%${filter.name.replace(/[\\%_*]/g, '\\$&')}%`);

    const { data, count, error } = await query
      .order('id', { ascending: false })
      .range(mentions.length, mentions.length + PAGE_SIZE - 1)
      .returns<Mention[]>();
    if (error) {
      log.error({ err: error.message }, 'Could not read entity mentions');
      throw new Error('Could not read the knowledge graph');
    }

    total = count ?? total;
    mentions.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return { mentions, total: Math.max(total, mentions.length) };
}

function toEntities(mentions: Mention[]): OwnerEntity[] {
  const byId = new Map<number, OwnerEntity>();
  for (const { entities: entity, memories: memory } of mentions) {
    const known = byId.get(entity.id);
    if (!known) {
      byId.set(entity.id, {
        id: entity.id,
        type: entity.entity_type,
        name: entity.name,
        aliases: [],
        description: null,
        mentionCount: 1,
        firstSeen: memory.created_at,
        lastSeen: memory.created_at,
      });
      continue;
    }
    known.mentionCount += 1;
    if (memory.created_at < known.firstSeen) known.firstSeen = memory.created_at;
    if (memory.created_at > known.lastSeen) known.lastSeen = memory.created_at;
  }
  return [...byId.values()].sort((x, y) => y.mentionCount - x.mentionCount || x.id - y.id);
}

/** Pairs of entities named in the same memory. With `only`, both ends must be in that set. */
function toConnections(mentions: Mention[], only?: Set<number>): Connection[] {
  const byMemory = new Map<number, Mention[]>();
  for (const mention of mentions) {
    if (only && !only.has(mention.entity_id)) continue;
    const together = byMemory.get(mention.memory_id);
    if (together) together.push(mention);
    else byMemory.set(mention.memory_id, [mention]);
  }

  const pairs = new Map<string, Connection>();
  for (const together of byMemory.values()) {
    together.sort((x, y) => x.entity_id - y.entity_id);
    for (let i = 0; i < together.length; i++) {
      for (let j = i + 1; j < together.length; j++) {
        const key = `${together[i].entity_id}:${together[j].entity_id}`;
        const pair = pairs.get(key) ?? { a: together[i].entity_id, b: together[j].entity_id, count: 0, salience: 0 };
        pair.count += 1;
        pair.salience += together[i].salience + together[j].salience;
        pairs.set(key, pair);
      }
    }
  }
  return [...pairs.values()];
}

/** The same scale the shared relations use: 0.3 for the first memory, 0.1 more for each further one. */
function strength(connection: Connection): number {
  return Math.min(1, 0.3 + 0.1 * (connection.count - 1));
}

export async function listOwnerEntities(
  owner: string,
  opts: { entityTypes?: EntityType[]; minMentions?: number; limit?: number; name?: string } = {},
): Promise<OwnerEntity[]> {
  const { mentions } = await loadMentions(owner, { name: opts.name });
  return pick(toEntities(mentions), opts);
}

function pick(
  entities: OwnerEntity[],
  opts: { entityTypes?: EntityType[]; minMentions?: number; limit?: number },
): OwnerEntity[] {
  return entities
    .filter((e) => e.mentionCount >= (opts.minMentions ?? 1))
    .filter((e) => !opts.entityTypes || opts.entityTypes.includes(e.type))
    .slice(0, opts.limit ?? 100);
}

export async function getOwnerKnowledgeGraph(
  owner: string,
  opts: { entityTypes?: EntityType[]; minMentions?: number; limit?: number; includeMemories?: boolean } = {},
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  const { mentions } = await loadMentions(owner);
  const entities = pick(toEntities(mentions), opts);
  const shown = new Set(entities.map((e) => e.id));

  const nodes: GraphNode[] = entities.map((e) => ({
    id: `entity-${e.id}`,
    type: e.type,
    label: e.name,
    size: Math.log2(e.mentionCount + 1) * 10 + 5,
  }));
  const edges: GraphEdge[] = toConnections(mentions, shown).map((c) => ({
    source: `entity-${c.a}`,
    target: `entity-${c.b}`,
    type: 'co_mentioned',
    weight: strength(c),
  }));

  if (opts.includeMemories) {
    const added = new Set<number>();
    const visible = mentions.filter((m) => shown.has(m.entity_id) && m.salience >= 0.3);
    for (const mention of visible.slice(0, (opts.limit ?? 100) * 2)) {
      if (!added.has(mention.memory_id)) {
        added.add(mention.memory_id);
        nodes.push({
          id: `memory-${mention.memory_id}`,
          type: `memory-${mention.memories.memory_type}`,
          label: mention.memories.summary.slice(0, 50),
          size: mention.memories.importance * 15 + 3,
        });
      }
      edges.push({
        source: `entity-${mention.entity_id}`,
        target: `memory-${mention.memory_id}`,
        type: 'mentioned_in',
        weight: mention.salience,
      });
    }
  }
  return { nodes, edges };
}

export async function getOwnerGraphStats(owner: string): Promise<{
  entityCount: number;
  relationCount: number;
  mentionCount: number;
  topEntities: Array<{ name: string; type: EntityType; mentions: number }>;
}> {
  const { mentions, total } = await loadMentions(owner);
  const entities = toEntities(mentions);
  return {
    entityCount: entities.length,
    relationCount: toConnections(mentions).length,
    mentionCount: total,
    topEntities: entities.slice(0, 10).map((e) => ({ name: e.name, type: e.type, mentions: e.mentionCount })),
  };
}

export interface OwnerEntityDetail {
  entity: OwnerEntity;
  /** The entity's memories, the ones it matters most to first. */
  memories: Array<{ id: number; type: string; summary: string; importance: number; createdAt: string; salience: number }>;
  /** Other entities named in the same memories, most shared memories first. */
  connected: Array<{ id: number; name: string; type: EntityType; count: number; avgSalience: number; strength: number }>;
}

/** One entity as seen through the customer's own memories, or null when none of them mention it. */
export async function getOwnerEntity(owner: string, entityId: number): Promise<OwnerEntityDetail | null> {
  const { mentions: own } = await loadMentions(owner, { entityId });
  if (own.length === 0) return null;

  const memoryIds = own.slice(0, MAX_CONNECTED_MEMORIES).map((m) => m.memory_id);
  const { mentions: around } = await loadMentions(owner, { memoryIds });
  const names = new Map(around.map((m) => [m.entity_id, m.entities]));

  const connected = toConnections(around)
    .filter((c) => c.a === entityId || c.b === entityId)
    .flatMap((c) => {
      const other = names.get(c.a === entityId ? c.b : c.a);
      if (!other) return [];
      return [{
        id: other.id,
        name: other.name,
        type: other.entity_type,
        count: c.count,
        avgSalience: c.salience / (2 * c.count),
        strength: strength(c),
      }];
    })
    .sort((x, y) => y.count - x.count || y.avgSalience - x.avgSalience);

  return {
    entity: toEntities(own)[0],
    memories: [...own]
      .sort((x, y) => y.salience - x.salience || y.memories.importance - x.memories.importance)
      .map((m) => ({
        id: m.memory_id,
        type: m.memories.memory_type,
        summary: m.memories.summary,
        importance: m.memories.importance,
        createdAt: m.memories.created_at,
        salience: m.salience,
      })),
    connected,
  };
}
