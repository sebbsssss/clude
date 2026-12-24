import { describe, expect, it } from 'vitest';
import { readAdd, readChange, readDeleteAll, readList, readMemoryId, readPeople, readSearch, writeCursor } from '../requests';

const nobody = { userId: '', agentId: '', appId: '', runId: '' };
const add = (more: Record<string, unknown>) => readAdd({ user_id: 'u1', messages: 'hi', ...more });

describe('whose memory it is', () => {
  it('takes texts and whole numbers', () => {
    expect(readAdd({ user_id: 42, run_id: 'r', messages: 'hi' }).owner).toEqual({ ...nobody, userId: '42', runId: 'r' });
  });

  it.each([[''], [' '], [' u1'], ['u1\n'], ['x'.repeat(201)], ['a\0b'], ['\ud83d'], [1.5], [null], [['u1']], [{ $ne: '' }]])(
    'refuses %j',
    (user_id) => {
      expect(() => add({ user_id })).toThrow(/^user_id must be a text of 1 to 200/);
      expect(() => readDeleteAll({ user_id })).toThrow(/^user_id must be/);
    },
  );

  it('never reads a missing or mistyped name as "everybody"', () => {
    expect(() => readDeleteAll({})).toThrow(/Say whose memory/);
    expect(() => readDeleteAll({ userId: 'u1' })).toThrow('Unknown field: userId');
    expect(() => readSearch({ query: 'x', user: 'u1' })).toThrow('Unknown field: user');
    expect(() => readList({})).toThrow(/Say whose memory/);
  });

  it('names mistyped fields, but does not send back a novel', () => {
    const fields = Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`field_${i}`, 1]));
    expect(() => readSearch({ query: 'x', user_id: 'u1', ...fields })).toThrow(/^Unknown field: field_0, field_1, .{1,190}$/);
  });
});

describe('a conversation', () => {
  it('is read from the forms that OpenAI and Anthropic use, without instructions and tools', () => {
    const { conversation } = readAdd({
      user_id: 'u1',
      messages: [
        { role: 'system', content: 'You are a bot' },
        { role: 'developer', content: 'Be nice' },
        { role: 'user', content: [{ type: 'text', text: 'I like tea' }, { type: 'image_url', image_url: {} }, { type: 'text', text: 'and jam' }], name: 'Mia' },
        { role: 'assistant', content: null, tool_calls: [{ id: '1' }] },
        { role: 'tool', content: '{"ok":true}', tool_call_id: '1' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Noted' }] },
        { role: 'assistant', content: [{ type: 'reasoning', text: 'hm' }] },
        { role: 'assistant', content: null, refusal: 'No' },
        { role: 'assistant', tool_calls: [{ id: '2' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: '2', content: 'ok' }] },
        { role: 'user', content: [{ text: 'Bye' }] },
      ],
    });
    expect(conversation).toEqual([
      { role: 'user', content: 'I like tea\nand jam', name: 'Mia' },
      { role: 'assistant', content: 'Noted' },
      { role: 'user', content: 'Bye' },
    ]);
  });

  it.each([
    ['a mistyped field', { role: 'user', contents: 'I like tea' }, 'messages[0].content must be a text or a list of parts'],
    ['the form of Gemini', { role: 'user', parts: [{ text: 'I like tea' }] }, 'messages[0].content must be a text or a list of parts'],
    ['nothing at all', { role: 'user', content: null }, 'messages[0].content must be a text or a list of parts'],
    ['an assistant who says and does nothing', { role: 'assistant' }, 'messages[0].content must be a text or a list of parts'],
    ['a mistyped part', { role: 'user', content: [{ type: 'txt', text: 'I like tea' }] }, 'messages[0].content[0].type "txt" is not known. The type of a text is "text"'],
    ['a part without its text', { role: 'user', content: [{ type: 'image_url' }, { type: 'text', value: 'I like tea' }] }, 'messages[0].content[1] needs a "text"'],
    ['plain texts as parts', { role: 'user', content: ['I like tea'] }, 'messages[0].content[0] must be an object such as { "type": "text", "text": "Hello" }'],
  ])('is not taken for silence when it holds %s', (_what, message, reason) => {
    expect(() => add({ messages: [message] })).toThrow(reason);
  });

  it('is refused at once when it is absurdly long, because the whole server would wait', () => {
    const start = performance.now();
    const many = Array(500_000).fill(1);
    expect(() => add({ messages: many })).toThrow('messages must be a text or a list of 1 to 200 messages');
    expect(() => add({ messages: [{ role: 'user', content: many }] })).toThrow(/^messages\[0\]\.content\[0\]/);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('can be a plain text, loses what cannot be stored, and may hold nothing to read', () => {
    expect(add({ messages: ' I like\0 tea\ud83d ' }).conversation).toEqual([{ role: 'user', content: 'I like tea' }]);
    expect(add({ messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }).conversation).toEqual([]);
  });

  it.each([
    [{ messages: undefined }, 'messages must be a text or a list of 1 to 200 messages'],
    [{ messages: [] }, 'messages must be a text or a list of 1 to 200 messages'],
    [{ messages: Array(201).fill({ role: 'user', content: 'x' }) }, 'messages must be a text or a list of 1 to 200 messages'],
    [{ messages: ['hi'] }, 'messages[0] must be an object with "role" and "content"'],
    [{ messages: [{ role: 'user', content: 5 }] }, 'messages[0].content must be a text or a list of parts'],
    [{ messages: [{ role: 'user', content: 'a' }, { role: 'model', content: 'b' }] }, 'messages[1].role must be "user" or "assistant"'],
    [{ messages: 'x'.repeat(32_001) }, 'A conversation can have 32,000 characters. Send it in parts, oldest first'],
    [{ messages: 'x'.repeat(8_001), infer: false }, /a memory can have 8,000 characters/],
    [{ infer: 'no' }, 'infer must be true or false'],
    [{ instructions: 'x'.repeat(1_501) }, 'instructions must be a text of 1 to 1,500 characters'],
  ])('is refused with a clear reason: %#', (more, reason) => {
    expect(() => add(more)).toThrow(reason);
  });
});

describe('the day of a conversation', () => {
  it.each([
    ['2026-05-08T23:30:00-07:00', '2026-05-08'],
    ['2026-05-08', '2026-05-08'],
    [1_778_250_600, '2026-05-08'],
    [1_778_250_600.25, '2026-05-08'],
    [1_778_250_600_000, '2026-05-08'],
    [undefined, undefined],
  ])('%j is %s', (timestamp, day) => expect(add({ timestamp }).day).toBe(day));

  it.each([['yesterday'], ['2026-02-30'], ['2026-05-08Tnoon'], ['1778250600'], [1e300], [null]])('refuses %j', (timestamp) => {
    expect(() => add({ timestamp })).toThrow(/^timestamp must be a date/);
  });
});

describe('metadata', () => {
  it('is any small object', () => {
    const metadata = { topic: 'food', deep: { list: [1, 'é', null, true] } };
    expect(add({ metadata }).metadata).toEqual(metadata);
    expect(readList({ user_id: 'u1', metadata: JSON.stringify(metadata) }).metadata).toEqual(metadata);
  });

  it.each([[[]], ['x'], [{ a: 'x'.repeat(4_100) }], [{ a: 'b\0' }], [{ '\0': 1 }], [{ a: [{ b: '\ud83d' }] }]])('refuses %#', (metadata) => {
    expect(() => add({ metadata })).toThrow('metadata must be an object of at most 4 KB');
  });

  it('may not be nested without end', () => {
    const metadata = { a: JSON.parse('['.repeat(200_000) + ']'.repeat(200_000)) };
    expect(() => add({ metadata })).toThrow('metadata must be an object of at most 4 KB');
  });
});

describe('searching, changing and pages', () => {
  it('fills in what was left out', () => {
    expect(readSearch({ user_id: 'u1', query: ' tea? ' })).toEqual({ owner: { ...nobody, userId: 'u1' }, query: 'tea?', metadata: undefined, limit: 10, minScore: 0 });
    expect(readList({ user_id: 'u1' })).toEqual({ owner: { ...nobody, userId: 'u1' }, metadata: null, limit: 50, before: null });
    expect(readPeople({})).toEqual({ limit: 50, after: '' });
  });

  it.each([
    [() => readSearch({ user_id: 'u1' }), /^query must be/],
    [() => readSearch({ user_id: 'u1', query: '  ' }), /^query must be/],
    [() => readSearch({ user_id: 'u1', query: 'x', limit: 101 }), /^limit must be a whole number from 1 to 100/],
    [() => readSearch({ user_id: 'u1', query: 'x', min_score: 2 }), /^min_score must be a number from 0 to 1/],
    [() => readSearch(undefined), 'Send a JSON object'],
    [() => readSearch([]), 'Send a JSON object'],
    [() => readList({ user_id: 'u1', limit: '2.5' }), /^limit must be/],
    [() => readList({ user_id: 'u1', limit: 'ten' }), /^limit must be/],
    [() => readList({ user_id: 'u1', metadata: '{oops' }), /^metadata must be a JSON object/],
    [() => readChange({}), /Send the new "memory"/],
    [() => readChange({ memory: '' }), /^memory must be a text of 1 to 8,000/],
    [() => readChange({ user_id: 'u2', memory: 'x' }), 'Unknown field: user_id'],
    [() => readMemoryId('123'), 'There is no such memory'],
  ])('is refused with a clear reason: %#', (read, reason) => expect(read).toThrow(reason));

  it('continues where the last page ended, and only with its own cursors', () => {
    const place = ['2026-05-08T10:00:00.123456+00:00', '3f0c8f5e-6d2a-4b7e-9c1d-2a4b6c8d0e1f'];
    expect(readList({ user_id: 'u1', cursor: writeCursor(place) }).before).toEqual({ createdAt: place[0], id: place[1] });
    expect(readPeople({ cursor: writeCursor('Zoë') }).after).toBe('Zoë');
    for (const cursor of ['abc', '', writeCursor('u1'), writeCursor(["2026' OR 1=1", place[1]])]) {
      expect(() => readList({ user_id: 'u1', cursor })).toThrow('cursor must be the next_cursor of the page before');
    }
    expect(() => readPeople({ cursor: writeCursor(place) })).toThrow(/^cursor must be/);
  });
});
