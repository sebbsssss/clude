/**
 * Turns the model's proposal into changes that are safe to make.
 *
 * The rule behind every branch: a wrong "add" is a harmless extra line, a wrong "replace" or
 * "forget" destroys something true. So anything unclear becomes an add or is dropped, and a memory
 * can only be touched when the model names one that it was really shown.
 */
import type { Change, KnownMemory, ProposedChange } from './types';

export const MAX_CHANGES = 50;
export const MAX_FACT_LENGTH = 1_000;

/** One line, no control characters, cut at a word when far too long. */
export function cleanText(raw: string): string {
  const text = raw.replace(/[\p{Cc}\s]+/gu, ' ').trim();
  if (text.length <= MAX_FACT_LENGTH) return text;
  const cut = text.slice(0, MAX_FACT_LENGTH);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > MAX_FACT_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

/** Two sentences that differ only in case, spacing or a final full stop say the same. */
function sameAs(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '');
}

/** A real calendar day as YYYY-MM-DD, or null. */
export function cleanDate(raw: string | null): string | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const day = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(raw) && day.getUTCFullYear() >= 1000 ? raw : null;
}

export function checkChanges(proposed: ProposedChange[], known: KnownMemory[]): Change[] {
  const changes: Change[] = [];
  const said = new Set(known.map((k) => sameAs(k.memory)));
  const touched = new Set<string>();

  for (const p of proposed) {
    if (changes.length >= MAX_CHANGES) break;
    const target = p.number === null ? undefined : known[p.number - 1];
    const free = target !== undefined && !touched.has(target.id);

    if (p.action === 'forget') {
      if (target && free) {
        touched.add(target.id);
        changes.push({ op: 'forget', target });
      }
      continue;
    }

    const memory = cleanText(p.memory);
    if (!memory) continue;
    const eventDate = cleanDate(p.date);

    if (p.action === 'replace' && target && free) {
      // Same words again: nothing to do, unless the day became known.
      if (sameAs(memory) === sameAs(target.memory) && (eventDate === null || eventDate === target.eventDate)) continue;
      touched.add(target.id);
      said.add(sameAs(memory));
      changes.push({ op: 'replace', target, memory, eventDate });
      continue;
    }

    if (said.has(sameAs(memory))) continue;
    said.add(sameAs(memory));
    changes.push({ op: 'add', memory, eventDate });
  }
  return changes;
}
