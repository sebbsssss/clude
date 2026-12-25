import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const { blocks, inline, safe } = await load('app/markdown.tsx');
const { pieces } = await load('app/code.tsx');
const text = (t) => ({ kind: 'text', text: t });

test('paragraphs, headings and lines', () => {
  assert.deepEqual(blocks('One\ntwo\n\n## Three ##\nFour\n***\n# 5'), [
    text('One\ntwo'),
    { kind: 'heading', level: 2, text: 'Three' },
    text('Four'),
    { kind: 'line' },
    { kind: 'heading', level: 1, text: '5' },
  ]);
  assert.deepEqual(blocks('#nothing'), [text('#nothing')]);
  assert.deepEqual(blocks(''), []);
});

test('code keeps everything as it is, also when its end has not arrived', () => {
  assert.deepEqual(blocks('Look:\n```js title="x"\nif (a) {\n\n  # no heading\n}\n```\nDone'), [
    text('Look:'),
    { kind: 'code', language: 'js', text: 'if (a) {\n\n  # no heading\n}', open: false },
    text('Done'),
  ]);
  assert.deepEqual(blocks('```\nhalf'), [{ kind: 'code', language: '', text: 'half', open: true }]);
  assert.deepEqual(blocks('````md\n```\nx\n```\n````')[0].text, '```\nx\n```');
});

test('lists in lists', () => {
  const list = blocks('1. First\n2. Second\n   - with a detail\n   - and another\n\n   More about it\n3. Third');
  assert.equal(list.length, 1);
  assert.equal(list[0].first, 1);
  assert.deepEqual(list[0].items[1].inside, [
    text('Second'),
    { kind: 'list', first: null, items: [{ inside: [text('with a detail')] }, { inside: [text('and another')] }] },
    text('More about it'),
  ]);
  assert.equal(list[0].items.length, 3);
  // Many write only two spaces in front.
  const loose = blocks('1. A\n  - a\n2. B\n\n- [ ] open\n- [x] done');
  assert.equal(loose[0].items[0].inside[1].kind, 'list');
  assert.equal(loose[0].items.length, 2);
  assert.deepEqual(loose[1].items.map((i) => i.ticked), [false, true]);
  assert.deepEqual(blocks('In\n2026. A good year'), [text('In\n2026. A good year')]);
  assert.deepEqual(blocks('- a\n\n- b\n\nEnd').length, 2);
  assert.deepEqual(blocks('* a\n* b\n+ c').length, 2, 'another mark is another list');
  assert.equal(blocks('- a\n  ```\n  code\n  ```\n- b')[0].items[0].inside[1].text, 'code');
});

test('quotes and tables', () => {
  assert.deepEqual(blocks('> A quote\n> - with a list\nand more')[0].kind, 'quote');
  const [table] = blocks('| City | People |\n|:--|--:|\n| Lisbon | 545,000 |\n| `a|b` | x \\| y | too many |\n| Porto |');
  assert.deepEqual(table.align, ['left', 'right']);
  assert.deepEqual(table.rows, [['Lisbon', '545,000'], ['`a|b`', 'x | y'], ['Porto', '']]);
  assert.equal(blocks('a | b\nc | d')[0].kind, 'text', 'no table without its line');
});

test('emphasis', () => {
  const bold = (...inside) => ({ kind: 'bold', inside });
  const italic = (...inside) => ({ kind: 'italic', inside });
  assert.deepEqual(inline('a **b** *c* ~~d~~'), ['a ', bold('b'), ' ', italic('c'), ' ', { kind: 'struck', inside: ['d'] }]);
  assert.deepEqual(inline('***both***'), [bold(italic('both'))]);
  assert.deepEqual(inline('**bold with *italic* inside**'), [bold('bold with ', italic('italic'), ' inside')]);
  assert.deepEqual(inline('*italic with **bold** inside*'), [italic('italic with ', bold('bold'), ' inside')]);
  assert.deepEqual(inline('2 * 3 * 4, snake_case_name, \\*no\\*'), ['2 * 3 * 4, snake_case_name, *no*']);
  assert.deepEqual(inline('**never ended'), ['**never ended']);
  assert.deepEqual(inline('**never ended', true), [bold('never ended')], 'but while it is written');
  assert.deepEqual(inline('`a **b**` and ``c`d``'), [{ kind: 'code', text: 'a **b**' }, ' and ', { kind: 'code', text: 'c`d' }]);
  assert.deepEqual(inline('one\ntwo'), ['one', { kind: 'break' }, 'two']);
});

test('links lead only to the web', () => {
  const link = (to, ...inside) => ({ kind: 'link', to, inside });
  assert.deepEqual(inline('[a *b*](https://example.com/x_(y) "title").'), [link('https://example.com/x_(y)', 'a ', { kind: 'italic', inside: ['b'] }), '.']);
  assert.deepEqual(inline('[bad](javascript:alert(1)) [x](data:text/html,1)'), ['bad x'].flatMap(() => ['bad', ' ', 'x']));
  assert.deepEqual(inline('See https://example.com/a. And (https://example.com/b)'), [
    'See ', link('https://example.com/a', 'example.com/a'), '. And (', link('https://example.com/b', 'example.com/b'), ')',
  ]);
  assert.deepEqual(inline('![cat](https://example.com/cat.png)'), [link('https://example.com/cat.png', 'cat')], 'pictures are not loaded');
  assert.deepEqual(inline('[docs](https://exam', true), ['docs']);
  assert.deepEqual(inline('[1] and [x]'), ['[1] and [x]']);
  assert.equal(safe('vbscript:x'), null);
  assert.equal(safe('/app'), null);
});

test('pages in a text stay text', () => {
  assert.deepEqual(inline('<img src=x onerror=alert(1)> <b>hi</b>'), ['<img src=x onerror=alert(1)> <b>hi</b>']);
});

test('nothing takes long, however strange it is', () => {
  const began = performance.now();
  for (const it of ['*', '_', '[', '`', '**a', '> ', '- ', '| a ', '[a](', '\\', '***a** ', '~~a ', '1. ']) {
    const long = it.repeat(4000);
    for (const block of blocks(long)) if (block.kind === 'text') inline(block.text, true);
  }
  assert.ok(performance.now() - began < 4000, `${performance.now() - began} ms`);
});

test('every beginning of a text can be shown', () => {
  const sample = '## A\n\n**b** *i* `c` [l](https://e.com)\n\n1. x\n   - y\n\n| a | b |\n|--|--|\n| 1 | 2 |\n\n```js\nlet a = "b"; // c\n```\n> q';
  for (let n = 0; n <= sample.length; n++) for (const block of blocks(sample.slice(0, n))) if (block.kind === 'text') inline(block.text, true);
});

test('code gets its colours without losing a letter', () => {
  const code = 'def greet(name: str) -> str:\n    # a "remark"\n    return f"Hello, {name}!" + str(42)';
  const found = pieces(code, 'python');
  assert.equal(found.map(([piece]) => piece).join(''), code);
  assert.deepEqual(found.filter(([, kind]) => kind).map(([piece, kind]) => `${kind}:${piece}`), [
    'word:def', 'remark:# a "remark"', 'word:return', 'quoted:"Hello, {name}!"', 'number:42',
  ]);
});
