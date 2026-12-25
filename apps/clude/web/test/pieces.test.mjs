import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const { beginning, pieces } = await load('app/pieces.ts');

test('a short text stays whole', () => {
  assert.deepEqual(pieces('  I like tea.\n', 100), ['I like tea.']);
  assert.deepEqual(pieces(' \n ', 100), []);
});

test('a long list is cut between two lines, and nothing gets lost', () => {
  const lines = Array.from({ length: 4000 }, (_, n) => `Fact number ${n} about me. It has two sentences.`);
  const parts = pieces(lines.join('\n'), 30_000);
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

test('lists show how a long text begins', () => {
  assert.equal(beginning('I like tea.'), null);
  assert.equal(beginning('x'.repeat(700)), null);
  assert.equal(beginning(Array(12).fill('- item').join('\n')), null);
  assert.equal(beginning(Array(13).fill('- item').join('\n')), `${Array(8).fill('- item').join('\n')} …`);
  const long = beginning('Some words. '.repeat(100));
  assert.ok(long.length > 400 && long.length < 510 && long.endsWith('words. …'), long);
});
