/** Halves of a character (a cut emoji) and NUL: Postgres refuses to store either. */
const UNSTORABLE = /[\0\p{Surrogate}]/gu;

export function storable(text: string): string {
  return text.replace(UNSTORABLE, '');
}

/** The first `length` characters, but never half of an emoji. */
export function cut(text: string, length: number): string {
  if (text.length <= length) return text;
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

/** One line without control characters, cut at a word when longer than `maxLength`. */
export function oneLine(raw: string, maxLength: number): string {
  const text = storable(raw).replace(/[\p{Cc}\s]+/gu, ' ').trim();
  if (text.length <= maxLength) return text;
  const start = cut(text, maxLength);
  const lastSpace = start.lastIndexOf(' ');
  return (lastSpace > maxLength / 2 ? start.slice(0, lastSpace) : start).trimEnd();
}
