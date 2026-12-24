import { Router, Request, Response } from 'express';
import { createChildLogger } from '@clude/shared/core/logger';
import type { EntityType } from '@clude/brain/memory/graph';
import {
  getOwnerEntity,
  getOwnerGraphStats,
  getOwnerKnowledgeGraph,
  listOwnerEntities,
} from '@clude/brain/memory/owner-graph';
import { storeMemory, recallMemories, createMemoryLink } from '@clude/brain/memory';
import { withOwnerWallet } from '@clude/shared/core/owner-context';
import { getDb } from '@clude/shared/core/database';
import { requirePrivyAuth } from '@clude/brain/auth/privy-auth';
import { requireOwnership } from '@clude/brain/auth/require-ownership';
import { entityDetailResponse } from '../lib/entity-response';

const log = createChildLogger('graph-routes');

type ResolutionChoice = 'adopt-newer' | 'adopt-older' | 'keep-both' | 'manual';

export function graphRoutes(): Router {
  const router = Router();

  // Every graph route shows one account: the caller's own. requireOwnership sets req.verifiedWallet
  // or ends the request.
  router.use(requirePrivyAuth);
  router.use(requireOwnership);

  // Get full knowledge graph for visualization
  // GET /api/graph?entityTypes=person,project&minMentions=2&includeMemories=true&limit=100
  router.get('/', async (req: Request, res: Response) => {
    try {
      const entityTypes = req.query.entityTypes
        ? String(req.query.entityTypes).split(',') as EntityType[]
        : undefined;
      const minMentions = parseInt(req.query.minMentions as string) || 1;
      const includeMemories = req.query.includeMemories === 'true';
      const limit = Math.min(parseInt(req.query.limit as string) || 100, 2000);

      const graph = await getOwnerKnowledgeGraph(req.verifiedWallet!, {
        entityTypes,
        minMentions,
        includeMemories,
        limit,
      });

      res.json({
        ...graph,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      log.error({ err }, 'Graph endpoint error');
      res.status(500).json({ error: 'Failed to fetch knowledge graph' });
    }
  });

  // Get graph stats
  router.get('/stats', async (req: Request, res: Response) => {
    try {
      const stats = await getOwnerGraphStats(req.verifiedWallet!);
      res.json({
        ...stats,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      log.error({ err }, 'Graph stats error');
      res.status(500).json({ error: 'Failed to fetch graph stats' });
    }
  });

  // Search entities
  // GET /api/graph/search?q=Seb&types=person,project&limit=10
  router.get('/search', async (req: Request, res: Response) => {
    try {
      const name = String(req.query.q || '');
      if (!name) {
        res.status(400).json({ error: 'Query parameter q is required' });
        return;
      }

      const entities = await listOwnerEntities(req.verifiedWallet!, {
        name,
        entityTypes: req.query.types ? (String(req.query.types).split(',') as EntityType[]) : undefined,
        limit: Math.min(parseInt(req.query.limit as string) || 10, 50),
      });

      res.json({ entities, count: entities.length, timestamp: new Date().toISOString() });
    } catch (err) {
      log.error({ err }, 'Entity search error');
      res.status(500).json({ error: 'Entity search failed' });
    }
  });

  // Get entity details + related memories
  // GET /api/graph/entity/:id
  router.get('/entity/:id', async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: 'Invalid entity ID' });
        return;
      }

      const detail = await getOwnerEntity(req.verifiedWallet!, id);
      if (!detail) {
        res.status(404).json({ error: 'Entity not found' });
        return;
      }

      res.json({ ...entityDetailResponse(detail), timestamp: new Date().toISOString() });
    } catch (err) {
      log.error({ err }, 'Entity details error');
      res.status(500).json({ error: 'Failed to fetch entity details' });
    }
  });

  // Get neighborhood around an entity (for focused visualization)
  // GET /api/graph/neighborhood/:id
  router.get('/neighborhood/:id', async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: 'Invalid entity ID' });
        return;
      }

      const detail = await getOwnerEntity(req.verifiedWallet!, id);
      if (!detail) {
        res.status(404).json({ error: 'Entity not found' });
        return;
      }

      const connected = detail.connected.slice(0, 30);
      const memories = detail.memories.slice(0, 20);
      const seed = `entity-${id}`;
      res.json({
        nodes: [
          { id: seed, type: 'entity', label: detail.entity.name },
          ...connected.map((c) => ({ id: `entity-${c.id}`, type: 'entity', label: c.name })),
          ...memories.map((m) => ({ id: `memory-${m.type}-${m.id}`, type: `memory-${m.type}`, label: m.summary.slice(0, 60) })),
        ],
        edges: [
          ...connected.map((c) => ({ source: seed, target: `entity-${c.id}`, type: 'co_mentioned', weight: c.strength })),
          ...memories.map((m) => ({ source: seed, target: `memory-${m.type}-${m.id}`, type: 'mentioned_in', weight: m.salience })),
        ],
        seedEntityId: id,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      log.error({ err }, 'Neighborhood endpoint error');
      res.status(500).json({ error: 'Failed to fetch neighborhood' });
    }
  });

  // POST /recall — wallet-scoped memory recall for explore search (legacy mode)
  router.post('/recall', async (req: Request, res: Response) => {
    try {
      const { query, limit: rawLimit, memoryTypes } = req.body;
      const effectiveLimit = Math.min(Number(rawLimit) || 10, 50);

      const memories = await withOwnerWallet(req.verifiedWallet!, async () => {
        return recallMemories({
          query: query ? String(query) : undefined,
          limit: effectiveLimit,
          memoryTypes: Array.isArray(memoryTypes) ? memoryTypes : undefined,
          skipExpansion: true,
        });
      });

      res.json({
        memories: (memories || []).map((m: any) => ({
          id: m.id,
          memory_type: m.memory_type,
          summary: m.summary,
          content: m.content,
          tags: m.tags || [],
          importance: m.importance,
          decay_factor: m.decay_factor,
          _score: (m as any)._score || null,
        })),
        count: (memories || []).length,
      });
    } catch (err) {
      log.error({ err }, 'Graph recall error');
      res.status(500).json({ error: 'Recall failed' });
    }
  });

  // GET /memory-graph — memories + memory_links for 3D visualization (legacy mode)
  router.get('/memory-graph', async (req: Request, res: Response) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50000;

      const db = getDb();

      const { data: memories, error: memErr } = await db
        .from('memories')
        .select('id, memory_type, summary, content, tags, importance, decay_factor, emotional_valence, access_count, source, created_at')
        .eq('owner_wallet', req.verifiedWallet!)
        .order('importance', { ascending: false })
        .limit(limit);
      if (memErr) {
        log.error({ err: memErr }, 'Failed to fetch memories for graph');
        res.status(500).json({ error: 'Failed to fetch memories' });
        return;
      }

      const memoryIds = (memories || []).map(m => m.id);

      // Fetch links — use raw SQL via rpc to avoid URL length limits with large .in() arrays
      let links: any[] = [];
      if (memoryIds.length > 0) {
        const { data, error: linkErr } = await db.rpc('get_links_for_ids', {
          ids: memoryIds,
        });
        if (linkErr) {
          log.warn({ err: linkErr }, 'Failed to fetch links, falling back to empty');
        }
        links = data || [];
      }

      res.json({
        nodes: (memories || []).map(m => ({
          id: m.id,
          type: m.memory_type,
          summary: m.summary,
          content: m.content,
          tags: m.tags || [],
          importance: m.importance,
          decay: m.decay_factor,
          valence: m.emotional_valence,
          accessCount: m.access_count,
          source: m.source,
          createdAt: m.created_at,
        })),
        links,
        total: (memories || []).length,
      });
    } catch (err) {
      log.error({ err }, 'Memory graph endpoint error');
      res.status(500).json({ error: 'Failed to fetch memory graph' });
    }
  });

  // POST /resolve-contradiction — manually resolve a contradiction pair.
  // Mirrors the dream cycle's resolution phase but driven by an explicit user choice.
  // Body: { memoryAId, memoryBId, choice, resolutionText? }
  router.post('/resolve-contradiction', async (req: Request, res: Response) => {
    try {
      const wallet = req.verifiedWallet!;

      const { memoryAId, memoryBId, choice, resolutionText } = req.body ?? {};

      if (!Number.isInteger(memoryAId) || !Number.isInteger(memoryBId)) {
        res.status(400).json({ error: 'memoryAId and memoryBId must be integers' });
        return;
      }
      if (memoryAId === memoryBId) {
        res.status(400).json({ error: 'memoryAId and memoryBId must differ' });
        return;
      }
      const validChoices: ResolutionChoice[] = ['adopt-newer', 'adopt-older', 'keep-both', 'manual'];
      if (!validChoices.includes(choice)) {
        res.status(400).json({ error: `choice must be one of ${validChoices.join(', ')}` });
        return;
      }
      const trimmedText = typeof resolutionText === 'string' ? resolutionText.trim() : '';
      if (choice === 'manual' && trimmedText.length === 0) {
        res.status(400).json({ error: 'resolutionText is required when choice=manual' });
        return;
      }

      const result = await withOwnerWallet(wallet, async () => {
        const db = getDb();

        // Fetch both memories under the owner scope.
        const { data: memories, error: memErr } = await db
          .from('memories')
          .select('*')
          .in('id', [memoryAId, memoryBId])
          .eq('owner_wallet', wallet);
        if (memErr) {
          return { ok: false as const, status: 500, error: 'Failed to fetch memories' };
        }
        if (!memories || memories.length !== 2) {
          return { ok: false as const, status: 404, error: 'Memory pair not found in this wallet scope' };
        }

        // Order: older first (memA), newer second (memB).
        const [m1, m2] = memories;
        const aIsOlder = new Date(m1.created_at).getTime() <= new Date(m2.created_at).getTime();
        const memA = aIsOlder ? m1 : m2;
        const memB = aIsOlder ? m2 : m1;

        // Verify a contradicts link actually exists between this pair.
        const { data: links, error: linkErr } = await db
          .from('memory_links')
          .select('source_id, target_id, link_type')
          .eq('link_type', 'contradicts')
          .in('source_id', [memA.id, memB.id])
          .in('target_id', [memA.id, memB.id]);
        if (linkErr) {
          return { ok: false as const, status: 500, error: 'Failed to verify contradiction link' };
        }
        const hasContradiction = (links || []).some((l) =>
          (l.source_id === memA.id && l.target_id === memB.id) ||
          (l.source_id === memB.id && l.target_id === memA.id),
        );
        if (!hasContradiction) {
          return { ok: false as const, status: 409, error: 'No contradicts link between these memories' };
        }

        // Pick resolution text + loser-decay target based on choice.
        let text: string;
        let loser: typeof memA | null = null;
        switch (choice as ResolutionChoice) {
          case 'adopt-newer':
            text = `Adopted newer memory; older view marked as outdated.`;
            loser = memA;
            break;
          case 'adopt-older':
            text = `Adopted older memory; newer view rejected.`;
            loser = memB;
            break;
          case 'keep-both':
            text = `Both memories retained intentionally; the disagreement is acknowledged.`;
            loser = null;
            break;
          case 'manual':
            text = trimmedText.slice(0, 500);
            loser = null;
            break;
        }

        const resolutionId = await storeMemory({
          type: 'semantic',
          content: `Contradiction resolved (manual): ${text}`,
          summary: text.slice(0, 300),
          tags: ['contradiction_resolution', 'manual_resolution', 'belief_update'],
          importance: 0.7,
          emotionalValence: 0,
          source: 'manual_resolution',
          evidenceIds: [memA.id, memB.id],
        });
        if (!resolutionId) {
          return { ok: false as const, status: 500, error: 'Failed to store resolution memory' };
        }

        await Promise.all([
          createMemoryLink(resolutionId, memA.id, 'resolves', 0.85),
          createMemoryLink(resolutionId, memB.id, 'resolves', 0.85),
        ]);

        let loserNewDecay: number | null = null;
        if (loser) {
          loserNewDecay = Math.max(0.05, loser.decay_factor * 0.8);
          const { error: decayErr } = await db
            .from('memories')
            .update({ decay_factor: loserNewDecay })
            .eq('id', loser.id)
            .eq('owner_wallet', wallet);
          if (decayErr) {
            log.warn({ err: decayErr.message, memoryId: loser.id }, 'Failed to accelerate decay on loser');
          }
        }

        return {
          ok: true as const,
          resolutionId,
          choice: choice as ResolutionChoice,
          text,
          loserId: loser?.id ?? null,
          loserNewDecay,
        };
      });

      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.json({
        resolutionId: result.resolutionId,
        choice: result.choice,
        text: result.text,
        loserId: result.loserId,
        loserNewDecay: result.loserNewDecay,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      log.error({ err }, 'Resolve contradiction error');
      res.status(500).json({ error: 'Failed to resolve contradiction' });
    }
  });

  return router;
}
