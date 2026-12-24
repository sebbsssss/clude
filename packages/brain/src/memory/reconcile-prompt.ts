/**
 * The words and the answer check behind the reconciliation router, with no imports.
 *
 * Kept apart from reconcile-router.ts (which loads config, logging and the OpenRouter client) so
 * that cludemem/eval/head-to-head can put the product's exact question to other models on a bare
 * machine. Change the prompt here and both follow.
 */

export type RouterOp = 'add' | 'update' | 'noop';

export interface RouterFact {
  id: number;
  summary: string;
  eventDate: string | null;
}

export interface RouterDecision {
  op: RouterOp;
  targetId: number | null;
  reason: string;
  model: string;
}

export const ROUTER_SYSTEM =
  'You are a memory reconciliation classifier. Given a NEW fact and a list of EXISTING candidate ' +
  'facts that all belong to the SAME user, decide the relationship of the NEW fact to the ' +
  'candidates. Respond with ONLY a single JSON object, no prose, no markdown.\n' +
  'Format: {"op":"add"|"update"|"noop","targetId":<candidate id or null>,"reason":"<short>"}\n' +
  '- "noop": NEW states the SAME thing as candidate <targetId> (a duplicate). Set targetId.\n' +
  '- "update": NEW corrects or SUPERSEDES candidate <targetId> — same underlying fact, changed ' +
  'value or a newer date. Set targetId to that candidate id.\n' +
  '- "add": NEW is distinct from every candidate. targetId must be null.\n' +
  'When unsure, choose "add". NEVER invent a targetId that is not in the candidate list.';

function shortReason(x: unknown): string {
  return typeof x === 'string' ? x.slice(0, 200) : '';
}

/**
 * Strict validator. Returns a router-proposed op ONLY when the reply is a clean JSON object with a
 * valid op and (for update/noop) a targetId that is a member of `candidateIds`. Everything else →
 * add. Exported for direct unit testing.
 */
export function parseRouterReply(raw: string, candidateIds: Set<number>, model: string): RouterDecision {
  const fail = (reason: string): RouterDecision => ({ op: 'add', targetId: null, reason, model });

  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/); // tolerate a JSON object embedded in prose
    if (!m) return fail('router_parse_error');
    try { obj = JSON.parse(m[0]); } catch { return fail('router_parse_error'); }
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return fail('router_invalid_shape');

  const rec = obj as Record<string, unknown>;
  const op = rec.op;
  if (op !== 'add' && op !== 'update' && op !== 'noop') return fail('router_invalid_op');
  if (op === 'add') return { op: 'add', targetId: null, reason: shortReason(rec.reason), model };

  // update | noop MUST name a real candidate id (reject missing / non-numeric / hallucinated).
  const rawTarget = rec.targetId ?? rec.target_id;
  const targetId = typeof rawTarget === 'number' ? rawTarget : Number(rawTarget);
  if (!Number.isInteger(targetId) || !candidateIds.has(targetId)) return fail('router_invalid_target');
  return { op, targetId, reason: shortReason(rec.reason), model };
}

export function buildRouterPayload(newFact: { summary: string; eventDate: string | null }, candidates: RouterFact[]): string {
  const lines = candidates.map(
    (c) => `[id ${c.id}] date: ${c.eventDate ?? 'unknown'} — ${c.summary}`,
  );
  return (
    `NEW fact:\n  date: ${newFact.eventDate ?? 'unknown'} — ${newFact.summary}\n\n` +
    `Candidate facts:\n${lines.join('\n')}`
  );
}
