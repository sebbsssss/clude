// A piece of code in an answer, with a little colour so that it is easier to read.

import type { ComponentChildren } from 'preact';
import { Copy } from './ui';

const C_LIKE = 'js jsx ts tsx javascript typescript java c cpp c++ h cs csharp go rust rs swift kotlin kt php scala dart css scss less json5 jsonc proto graphql';
const HASH = 'py python sh bash zsh shell console rb ruby yaml yml toml ini dockerfile make makefile perl r elixir nix env';
const comments = (language: string): string =>
  C_LIKE.split(' ').includes(language)
    ? String.raw`\/\/.*|\/\*[\s\S]*?(?:\*\/|$)`
    : HASH.split(' ').includes(language)
      ? String.raw`(?<=^|\s)#.*`
      : /^(sql|lua|haskell|hs)$/.test(language)
        ? '--.*'
        : /^(html|xml|svg|vue)$/.test(language)
          ? '<!--[\\s\\S]*?(?:-->|$)'
          : '';

const WORDS =
  'abstract and as assert async await break case catch class const continue def default defer del do elif else end enum except export extends ' +
  'false False final finally fn for foreach from func function global if impl implements import in instanceof interface is lambda let loop ' +
  'match mod module mut namespace new nil None not null of or package pass private protected pub public raise readonly return select self Self ' +
  'static struct super switch this throw trait true True try type typeof undefined union unsafe use using var void where while with yield ' +
  'SELECT FROM WHERE INSERT INTO UPDATE DELETE CREATE TABLE ALTER DROP JOIN LEFT RIGHT INNER OUTER ON GROUP BY ORDER LIMIT VALUES SET AND OR NOT NULL AS ' +
  'DISTINCT HAVING UNION INDEX PRIMARY KEY REFERENCES DEFAULT RETURNING echo then fi done local';

const known = new Set(WORDS.split(' '));

/** Pieces of text with what they are: a remark, a text in quotes, a word of the language, a number. */
export function pieces(text: string, language: string): [string, string?][] {
  const remark = comments(language.toLowerCase());
  const all = new RegExp(
    `${remark ? `(?<remark>${remark})|` : ''}(?<quoted>"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(?<number>\\b\\d[\\w.]*)|(?<word>[A-Za-z_$][\\w$]*)`,
    'gm',
  );
  const found: [string, string?][] = [];
  let at = 0;
  for (const it of text.matchAll(all)) {
    const { remark, quoted, number, word } = it.groups!;
    const kind = remark ? 'remark' : quoted ? 'quoted' : number ? 'number' : word && known.has(word) && text[it.index - 1] !== '.' ? 'word' : undefined;
    if (!kind) continue;
    if (it.index > at) found.push([text.slice(at, it.index)]);
    found.push([it[0], kind]);
    at = it.index + it[0].length;
  }
  if (at < text.length) found.push([text.slice(at)]);
  return found;
}

/** `plain`: it is still being written, so do not colour it again with every letter. */
export function Code({ text, language, plain }: { text: string; language: string; plain?: boolean }) {
  let inside: ComponentChildren = text;
  if (!plain && language && !/^(text|txt|plain|plaintext|md|markdown|csv|log)$/i.test(language) && text.length < 60_000) {
    inside = pieces(text, language).map(([piece, kind], n) => (kind ? <span key={n} class={`is-${kind}`}>{piece}</span> : piece));
  }
  return (
    <figure class="code">
      <figcaption>
        <span>{language || 'text'}</span>
        <Copy text={text} />
      </figcaption>
      <pre tabIndex={0}>
        <code>{inside}</code>
      </pre>
    </figure>
  );
}
