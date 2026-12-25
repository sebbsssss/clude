// A long text goes to the server in pieces.

/** Cuts between two lines where that is possible, otherwise between two sentences or two words. */
export function pieces(text: string, most = 30_000): string[] {
  const all: string[] = [];
  let rest = text.trim();
  while (rest.length > most) {
    const part = rest.slice(0, most + 1);
    const cuts = [part.lastIndexOf('\n'), part.lastIndexOf('. ') + 1, part.lastIndexOf(' ')];
    // A cut near the beginning would make many small pieces.
    let cut = cuts.find((it) => it > most / 2) ?? most;
    // Not in the middle of a character that takes two places, such as an emoji.
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1]!)) cut -= 1;
    all.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return rest ? [...all, rest] : all;
}
