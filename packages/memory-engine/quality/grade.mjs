/** Compares what the memory says after a model's changes with what a case asks for. */

/** @returns {{ lost: string[], stale: string[], missed: string[], stored: string[], extra: string[], after: string[] }} */
export function grade(testCase, changes) {
  const { known = [], outdated = [], learns = [], never = [], nothing = false, on } = testCase;
  const memory = new Map(known.map(([text], i) => [`m${i + 1}`, text]));
  const said = [];
  for (const c of changes) {
    if (c.op === 'forget') memory.delete(c.target.id);
    else {
      memory.set(c.op === 'replace' ? c.target.id : `new${memory.size}-${said.length}`, c.memory);
      said.push(c.memory);
    }
  }
  const after = [...memory.values()];
  const found = (what) => after.some((text) => what.test(text));

  return {
    after,
    // A fact that was still true and is gone: the worst mistake, because nobody notices it.
    lost: known.filter(([, key], i) => !outdated.includes(i + 1) && !found(key)).map(([text]) => text),
    stale: known.filter(([text], i) => outdated.includes(i + 1) && after.includes(text)).map(([text]) => text),
    missed: [
      ...learns.filter((what) => !found(what)).map(String),
      ...(on && !changes.some((c) => c.eventDate === on) ? [`the day ${on}`] : []),
    ],
    stored: never.filter(found).map(String),
    extra: nothing ? changes.map((c) => `${c.op} ${c.memory ?? c.target.memory}`) : [],
  };
}

export const isRight = (g) => [g.lost, g.stale, g.missed, g.stored, g.extra].every((list) => list.length === 0);
