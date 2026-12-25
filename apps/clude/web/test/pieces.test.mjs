import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const { pieces } = await load('app/pieces.ts');

test('a short text stays whole', () => {
  assert.deepEqual(pieces('  I like tea.\n'), ['I like tea.']);
  assert.deepEqual(pieces(' \n '), []);
});

test('a long list is cut between two lines, and nothing gets lost', () => {
  const lines = Array.from({ length: 4000 }, (_, n) => `Fact number ${n} about me. It has two sentences.`);
  const parts = pieces(lines.join('\n'));
  assert.ok(parts.length > 5);
  assert.ok(parts.every((it) => it.length <= 30_000 && it.startsWith('Fact number')));
  assert.equal(parts.join('\n'), lines.join('\n'));
});

test('without lines it is cut between sentences, then words, then anywhere', () => {
  assert.deepEqual(pieces('One two. Three four. Five', 14), ['One two.', 'Three four.', 'Five']);
  assert.deepEqual(pieces('one two three four', 9), ['one two', 'three', 'four']);
  assert.deepEqual(pieces('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(pieces('abc😀def', 4), ['abc', '😀de', 'f']);
});
