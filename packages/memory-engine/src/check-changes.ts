/**
 * Turns the model's proposal into changes that are safe to make.
 *
 * The rule behind every branch: a wrong "add" is a harmless extra line, a wrong "replace" or
 * "forget" destroys something true. So anything unclear becomes an add or is dropped, and a memory
 * can only be touched when the model names one that it was really shown.
 */
import { MemoryError } from './errors';
import { oneLine } from './text';
import type { Change, KnownMemory, ProposedChange } from './types';

export const MAX_CHANGES = 200;
export const MAX_FACT_LENGTH = 1_000;

/** Two sentences that differ only in case, spacing or a final full stop say the same. */
function sameAs(text: string): string {
  const plain = text.toLowerCase().replace(/\s+/g, ' ');
  // Not with a pattern: on a long row of full stops that would take seconds and stop the server.
  let end = plain.length;
  while (end > 0 && '.! '.includes(plain[end - 1])) end--;
  return plain.slice(0, end);
}

/** A real calendar day as YYYY-MM-DD, or null. */
export function cleanDate(raw: string | null): string | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const day = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(raw) && day.getUTCFullYear() >= 1000 ? raw : null;
}

export function checkChanges(proposed: ProposedChange[], known: KnownMemory[]): Change[] {
  const targetOf = (p: ProposedChange): KnownMemory | undefined => (p.number === null ? undefined : known[p.number - 1]);

  // What goes is settled first. It no longer counts as known, so a new fact in its place is kept.
  const gone = new Set(proposed.filter((p) => p.action === 'forget').flatMap((p) => targetOf(p) ?? []));
  const changes: Change[] = [...gone].map((target) => ({ op: 'forget', target }));
  const said = new Set(known.filter((k) => !gone.has(k)).map((k) => sameAs(k.memory)));
  const replaced = new Set<KnownMemory>();

  for (const p of proposed) {
    if (p.action === 'forget') continue;
    const memory = oneLine(p.memory, MAX_FACT_LENGTH);
    if (!memory) continue;
    const eventDate = cleanDate(p.date);
    const target = p.action === 'replace' ? targetOf(p) : undefined;

    // A text longer than a fact was stored word for word by the customer. It is never written over.
    if (target && target.memory.length <= MAX_FACT_LENGTH && !gone.has(target) && !replaced.has(target)) {
      // Same words again: nothing to do, unless the day became known.
      if (sameAs(memory) === sameAs(target.memory) && (eventDate === null || eventDate === target.eventDate)) continue;
      replaced.add(target);
      said.add(sameAs(memory));
      changes.push({ op: 'replace', target, memory, eventDate });
      continue;
    }

    if (said.has(sameAs(memory))) continue;
    said.add(sameAs(memory));
    changes.push({ op: 'add', memory, eventDate });
  }
  if (changes.length > MAX_CHANGES) {
    throw new MemoryError('too_long', 'Too many facts for one call. Split the conversation into smaller parts');
  }
  return changes;
}
