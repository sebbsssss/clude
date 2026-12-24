/**
 * Shown to everybody: what was said in public to begin with, that is replies on X (stored under the
 * kind of question) and the website demo.
 */
const PUBLIC_SOURCES = new Set(['general', 'question', 'memory-recall', 'vesting', 'ca', 'web-search', 'demo']);

export function isPublicMemory(memory: {
  owner_wallet?: string | null;
  source?: string | null;
  evidence_ids?: number[] | null;
}): boolean {
  return !memory.owner_wallet && PUBLIC_SOURCES.has(memory.source ?? '') && !memory.evidence_ids?.length;
}
