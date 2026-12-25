// Shows what Claude writes: headings, lists, tables, code and so on. It never makes HTML out of the
// text, only elements of its own, so nothing in an answer can do anything on this page. Pictures from
// elsewhere are not loaded either: their address could carry off what was said here.

import type { ComponentChildren } from 'preact';
import { memo } from 'preact/compat';
import { useMemo } from 'preact/hooks';
import { Code } from './code';

export type Inline =
  | string
  | { kind: 'bold' | 'italic' | 'struck'; inside: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; to: string; inside: Inline[] }
  | { kind: 'break' };

export type Block =
  | { kind: 'text'; text: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'code'; language: string; text: string; open: boolean }
  | { kind: 'quote'; inside: Block[] }
  | { kind: 'list'; first: number | null; items: Item[] }
  | { kind: 'table'; align: Align[]; head: string[]; rows: string[][] }
  | { kind: 'line' };

export interface Item {
  /** A box that can be ticked. */
  ticked?: boolean;
  inside: Block[];
}
type Align = 'left' | 'center' | 'right' | undefined;

// ── Blocks ──────────────────────────────────────────────────────────────────────────────────────

const FENCE = /^( {0,3})(`{3,}|~{3,}) *([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6}) +(.*?)(?: +#+)? *$/;
const LINE = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/;
const RULER = /^ {0,3}\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/;

export function blocks(text: string): Block[] {
  return read(text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'));
}

/** `depth`: how many quotes and lists this is inside of. Nobody means more than a few. */
function read(lines: string[], depth = 0): Block[] {
  const found: Block[] = [];
  let at = 0;
  const line = (n: number) => lines[n] ?? '';
  while (at < lines.length) {
    const now = line(at);
    if (!now.trim()) {
      at++;
      continue;
    }
    const fence = FENCE.exec(now);
    if (fence) {
      const [, indent = '', marks = '', language = ''] = fence;
      const inside: string[] = [];
      let open = true;
      for (at++; at < lines.length; at++) {
        const end = line(at).trim();
        if (end.length >= marks.length && end === marks[0]!.repeat(end.length)) {
          open = false;
          at++;
          break;
        }
        inside.push(line(at).replace(new RegExp(`^ {0,${indent.length}}`), ''));
      }
      found.push({ kind: 'code', language: language.trim().split(/[\s{]/)[0] ?? '', text: inside.join('\n'), open });
      continue;
    }
    const heading = HEADING.exec(now);
    if (heading) {
      found.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! });
      at++;
      continue;
    }
    if (LINE.test(now)) {
      found.push({ kind: 'line' });
      at++;
      continue;
    }
    if (QUOTE.test(now) && depth < 9) {
      const inside: string[] = [];
      for (; at < lines.length && line(at).trim() && (QUOTE.test(line(at)) || !begins(lines, at)); at++) inside.push(line(at).replace(QUOTE, ''));
      found.push({ kind: 'quote', inside: read(inside, depth + 1) });
      continue;
    }
    if (isItem(now) && depth < 9) {
      const [list, next] = readList(lines, at, depth);
      found.push(list);
      at = next;
      continue;
    }
    if (now.includes('|') && RULER.test(line(at + 1)) && cells(now).length === cells(line(at + 1)).length) {
      const align = cells(line(at + 1)).map((cell): Align => {
        const [left, right] = [cell.startsWith(':'), cell.endsWith(':')];
        return left && right ? 'center' : right ? 'right' : left ? 'left' : undefined;
      });
      const rows: string[][] = [];
      const head = cells(now);
      for (at += 2; at < lines.length && line(at).includes('|'); at++) {
        const row = cells(line(at));
        rows.push(head.map((_, n) => row[n] ?? ''));
      }
      found.push({ kind: 'table', align, head, rows });
      continue;
    }
    const inside = [now.trimStart()];
    for (at++; at < lines.length && line(at).trim() && !begins(lines, at); at++) inside.push(line(at).trimStart());
    found.push({ kind: 'text', text: inside.join('\n') });
  }
  return found;
}

const isItem = (line: string) => ITEM.test(line) && !LINE.test(line);

/** Whether something other than more of the same text begins here. */
function begins(lines: string[], at: number): boolean {
  const line = lines[at] ?? '';
  const item = ITEM.exec(line);
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    LINE.test(line) ||
    QUOTE.test(line) ||
    // "2026. was a good year" goes on, "1. First" begins a list.
    (!!item && !!item[4] && (/^[-*+]$/.test(item[2]!) || parseInt(item[2]!) === 1)) ||
    (line.includes('|') && RULER.test(lines[at + 1] ?? '') && cells(line).length === cells(lines[at + 1] ?? '').length)
  );
}

function readList(lines: string[], from: number, depth: number): [Block, number] {
  const [, indent = '', first = ''] = ITEM.exec(lines[from]!)!;
  const numbered = /\d/.test(first);
  const mark = first.at(-1);
  const items: Item[] = [];
  let at = from;
  while (at < lines.length) {
    const item = isItem(lines[at]!) ? ITEM.exec(lines[at]!) : null;
    if (!item || item[1]!.length > indent.length + 3 || item[1]!.length < indent.length || item[2]!.at(-1) !== mark) break;
    // Where the text of this item begins. What is indented as far belongs to it.
    const inner = item[1]!.length + item[2]!.length + Math.min(Math.max(item[3]!.length, 1), 4);
    const inside = [item[4]!];
    let blank = false;
    for (at++; at < lines.length; at++) {
      const line = lines[at]!;
      if (!line.trim()) {
        blank = true;
        inside.push('');
        continue;
      }
      const deep = line.length - line.trimStart().length;
      // Two spaces are enough for a list inside a numbered one: many write it that way.
      const nested = isItem(line) && deep >= item[1]!.length + 2;
      if (deep < inner && !nested && (blank || begins(lines, at) || isItem(line))) break;
      blank = false;
      inside.push(line.slice(Math.min(deep, inner)));
    }
    const box = /^\[([ xX])\] +/.exec(inside[0]!);
    if (box) inside[0] = inside[0]!.slice(box[0].length);
    items.push({ ...(box && { ticked: box[1] !== ' ' }), inside: read(inside, depth + 1) });
  }
  return [{ kind: 'list', first: numbered ? parseInt(first) : null, items }, at];
}

function cells(line: string): string[] {
  const inside = line.trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1');
  const found: string[] = [];
  let cell = '';
  let code = false;
  for (let at = 0; at < inside.length; at++) {
    const letter = inside[at]!;
    if (letter === '\\' && inside[at + 1] === '|') {
      cell += '|';
      at++;
    } else if (letter === '|' && !code) {
      found.push(cell.trim());
      cell = '';
    } else {
      if (letter === '`') code = !code;
      cell += letter;
    }
  }
  return [...found, cell.trim()];
}

// ── Inside a line ───────────────────────────────────────────────────────────────────────────────

const MARKS = [
  ['***', 'bold'],
  ['___', 'bold'],
  ['**', 'bold'],
  ['__', 'bold'],
  ['~~', 'struck'],
  ['*', 'italic'],
  ['_', 'italic'],
] as const;
const WORD = /[\p{L}\p{N}]/u;

/** `open`: the text is still being written, so what has begun is taken as if it had ended. */
export function inline(text: string, open = false, depth = 0): Inline[] {
  const found: Inline[] = [];
  let plain = '';
  const add = (it: Inline) => {
    if (plain) found.push(plain);
    plain = '';
    found.push(it);
  };
  let at = 0;
  scan: while (at < text.length) {
    const letter = text[at]!;
    if (letter === '\\' && /[!-/:-@[-`{-~]/.test(text[at + 1] ?? '')) {
      plain += text[at + 1];
      at += 2;
      continue;
    }
    if (letter === '\n') {
      plain = plain.trimEnd();
      add({ kind: 'break' });
      at++;
      while (text[at] === ' ') at++;
      continue;
    }
    if (letter === '`') {
      const marks = /^`+/.exec(text.slice(at))![0];
      let end = closing(text, at + marks.length, marks);
      if (end < 0 && open) end = text.length;
      if (end >= 0) {
        const code = text.slice(at + marks.length, end).replace(/\n/g, ' ');
        add({ kind: 'code', text: /^ .*[^ ].* $/.test(code) ? code.slice(1, -1) : code });
        at = end + marks.length;
      } else {
        plain += marks;
        at += marks.length;
      }
      continue;
    }
    if ((letter === '*' || letter === '_' || letter === '~') && depth < 8) {
      for (const [marks, kind] of MARKS) {
        if (!text.startsWith(marks, at)) continue;
        const from = at + marks.length;
        const after = text[from];
        // "2 * 3" and "snake_case" are no emphasis.
        if (after === undefined || /\s/.test(after) || (letter === '_' && at > 0 && WORD.test(text[at - 1]!))) continue;
        let end = closes(text, from, marks);
        if (end < 0 && open && marks.length > 1) end = text.length;
        if (end <= from) continue;
        const inside = inline(text.slice(from, end), open && end === text.length, depth + 1);
        add(marks.length === 3 ? { kind: 'bold', inside: [{ kind: 'italic', inside }] } : { kind, inside });
        at = end + marks.length;
        continue scan;
      }
    }
    if (letter === '[' || (letter === '!' && text[at + 1] === '[')) {
      const link = linkAt(text, letter === '!' ? at + 1 : at, open);
      if (link) {
        const name = inline(link.name, false, depth + 1);
        const to = safe(link.to);
        if (to) add({ kind: 'link', to, inside: name.length ? name : [link.to] });
        else name.forEach(add);
        at = link.end;
        continue;
      }
    }
    if ((letter === 'h' || letter === '<') && !(plain && WORD.test(plain.at(-1)!))) {
      const bare = /^(<?)(https?:\/\/[^\s<>]+)(>?)/.exec(text.slice(at));
      if (bare && (letter === 'h' || bare[3])) {
        const address = letter === '<' ? bare[2]! : trimmed(bare[2]!);
        const to = safe(address);
        if (to) {
          add({ kind: 'link', to, inside: [address.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')] });
          at += letter === '<' ? bare[0].length : address.length;
          continue;
        }
      }
    }
    plain += letter;
    at++;
  }
  if (plain) found.push(plain);
  return found;
}

/** The end of a piece of code: exactly as many marks as at its beginning. */
function closing(text: string, from: number, marks: string): number {
  for (let at = text.indexOf(marks, from); at >= 0; at = text.indexOf(marks, at)) {
    const run = /^`+/.exec(text.slice(at))![0].length;
    if (run === marks.length) return at;
    at += run;
  }
  return -1;
}

function closes(text: string, from: number, marks: string): number {
  for (let at = from; at < text.length; at++) {
    const letter = text[at]!;
    if (letter === '\\') {
      at++;
    } else if (letter === '`') {
      const run = /^`+/.exec(text.slice(at))![0];
      const end = closing(text, at + run.length, run);
      at = end < 0 ? at + run.length - 1 : end + run.length - 1;
    } else if (letter === marks[0]) {
      let run = 1;
      while (text[at + run] === letter) run++;
      const before = !/\s/.test(text[at - 1] ?? ' ');
      const inWord = letter === '_' && WORD.test(text[at + run] ?? ' ');
      if (before && !inWord && (run === marks.length || (run > marks.length && marks.length < 3 && run !== 2))) return at + run - marks.length;
      if (run > marks.length && marks.length === 1 && !before) {
        // A bold part inside an italic one: go past it.
        const end = closes(text, at + run, letter.repeat(run));
        at = end < 0 ? at + run - 1 : end + run - 1;
      } else {
        at += run - 1;
      }
    }
  }
  return -1;
}

function linkAt(text: string, at: number, open: boolean): { name: string; to: string; end: number } | null {
  let depth = 0;
  let end = at;
  for (; end < text.length; end++) {
    if (text[end] === '\\') end++;
    else if (text[end] === '[') depth++;
    else if (text[end] === ']' && --depth === 0) break;
  }
  if (text[end] !== ']' || text[end + 1] !== '(') return null;
  const name = text.slice(at + 1, end);
  depth = 0;
  const from = end + 2;
  for (end = from; end < text.length && text[end] !== '\n'; end++) {
    if (text[end] === '(') depth++;
    else if (text[end] === ')' && depth-- === 0) {
      const to = text.slice(from, end).trim().replace(/\s+(".*"|'.*')$/, '').replace(/^<(.*)>$/, '$1');
      return { name, to, end: end + 1 };
    }
  }
  // The address is still on its way.
  return open && end === text.length ? { name, to: '', end } : null;
}

/** A full stop after an address belongs to the sentence, and so does a bracket around it. */
function trimmed(address: string): string {
  let to = address.replace(/[.,;:!?'"*_]+$/, '');
  while (to.endsWith(')') && to.split(')').length > to.split('(').length) to = to.slice(0, -1).replace(/[.,;:!?'"*_]+$/, '');
  return to;
}

export function safe(address: string): string | null {
  try {
    const url = new URL(address);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

// ── Showing it ──────────────────────────────────────────────────────────────────────────────────

/** `writing`: more is to come. Only the last block is then drawn again with every piece. */
export function Markdown({ text, writing = false }: { text: string; writing?: boolean }) {
  const all = useMemo(() => blocks(text), [text]);
  return (
    <div class="written">
      {all.map((block, n) => (
        <Shown key={n} block={block} open={writing && n === all.length - 1} />
      ))}
    </div>
  );
}

const Shown = memo(
  function Shown({ block, open }: { block: Block; open: boolean }) {
    return draw(block, open);
  },
  (before, after) => before.open === after.open && !after.open && JSON.stringify(before.block) === JSON.stringify(after.block),
);

const all = (inside: Block[], open: boolean) => inside.map((block, n) => draw(block, open && n === inside.length - 1, n));

function draw(block: Block, open: boolean, key?: number): ComponentChildren {
  switch (block.kind) {
    case 'text':
      return <p key={key}>{line(block.text, open)}</p>;
    case 'heading': {
      // The page has a title of its own, so what is inside an answer comes below it.
      const Name = `h${Math.max(block.level, 2)}` as 'h2';
      return (
        <Name key={key} class={block.level === 1 ? 'first' : undefined}>
          {line(block.text, open)}
        </Name>
      );
    }
    case 'code':
      return <Code key={key} language={block.language} text={block.text} plain={open && block.open} />;
    case 'quote':
      return <blockquote key={key}>{all(block.inside, open)}</blockquote>;
    case 'line':
      return <hr key={key} />;
    case 'list': {
      const Name = block.first === null ? 'ul' : 'ol';
      // Items of a single line stand close together.
      return (
        <Name key={key} start={block.first ?? undefined}>
          {block.items.map((item, n) => {
            const last = open && n === block.items.length - 1;
            const [first, ...rest] = item.inside;
            return (
              <li key={n} class={item.ticked === undefined ? undefined : 'box'}>
                {item.ticked !== undefined && <input type="checkbox" checked={item.ticked} disabled />}
                {first?.kind === 'text' ? line(first.text, last && !rest.length) : first && draw(first, last && !rest.length)}
                {all(rest, last)}
              </li>
            );
          })}
        </Name>
      );
    }
    case 'table': {
      const cell = (text: string, n: number, Name: 'th' | 'td') => (
        <Name key={n} style={block.align[n] && { textAlign: block.align[n] }}>
          {line(text, false)}
        </Name>
      );
      return (
        <div class="table" key={key} tabIndex={0}>
          <table>
            <thead>
              <tr>{block.head.map((text, n) => cell(text, n, 'th'))}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, n) => (
                <tr key={n}>{row.map((text, n) => cell(text, n, 'td'))}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
  }
}

const line = (text: string, open: boolean): ComponentChildren => inline(text, open).map(drawInline);

function drawInline(it: Inline, key: number): ComponentChildren {
  if (typeof it === 'string') return it;
  switch (it.kind) {
    case 'break':
      return <br key={key} />;
    case 'code':
      return <code key={key}>{it.text}</code>;
    case 'link':
      return (
        <a key={key} href={it.to} target="_blank" rel="noopener noreferrer" title={it.to}>
          {it.inside.map(drawInline)}
        </a>
      );
    default: {
      const Name = { bold: 'strong', italic: 'em', struck: 's' }[it.kind] as 'em';
      return <Name key={key}>{it.inside.map(drawInline)}</Name>;
    }
  }
}
