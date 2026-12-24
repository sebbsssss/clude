# Clude Memory for JavaScript

Your AI app forgets everything between conversations. Clude reads each conversation, keeps the facts that will matter later, replaces the ones that are outdated, and gives you the right ones when you ask.

```sh
npm install @clude/memory
```

Get a free key at [clude.io/dashboard/api](https://clude.io/dashboard/api) and set it as `CLUDE_API_KEY`.

```js
import { MemoryClient } from '@clude/memory';

const memory = new MemoryClient();

// After a conversation: send it. Clude finds the facts.
await memory.add('I am allergic to peanuts and I live in Berlin', { userId: 'mia' });
await memory.add('I moved to Lisbon', { userId: 'mia' }); // replaces Berlin

// Before the next answer: ask what matters for it.
const { results } = await memory.search('Any food allergies?', { userId: 'mia' });
console.log(results[0].memory); // Allergic to peanuts
```

`add` also takes the message list you already send to OpenAI, Anthropic or another model.

## Everything it can do

| Call | What it does |
| --- | --- |
| `add(messages, { userId })` | Reads a conversation and adds, replaces or deletes facts |
| `search(query, { userId, limit, minScore })` | Finds what helps with a question, best first |
| `list({ userId, limit, cursor })`, `getAll({ userId })` | One page of memories, or all of them |
| `get(id)`, `history(id)` | One memory, and what it said before |
| `update(id, { memory, metadata })` | Changes a memory by hand |
| `delete(id)`, `deleteAll({ userId })` | Deletes one memory, or everything about a person |
| `users()`, `usage()` | The people you have memories of, and what is left of your month |

Besides `userId` you can use `agentId`, `appId` and `runId` to keep memories apart. All options are explained in the [documentation](https://clude.io/memory-api/docs).

## When something goes wrong

Every failed call throws a `CludeError`. Its `code` never changes, so you can rely on it.

```js
import { CludeError, MemoryClient } from '@clude/memory';

const memory = new MemoryClient();
try {
  await memory.add('I like tea', { userId: 'mia' });
} catch (err) {
  if (err instanceof CludeError && err.code === 'monthly_limit_reached') {
    // The allowance of this month is used up.
  } else {
    throw err;
  }
}
```

When Clude is busy or cannot be reached, the client tries again on its own, twice unless you set `maxRetries`.

Use the client on your server only. A key inside a web page or a mobile app can be read by everybody.

Works with Node.js 18 or newer, Bun, Deno and edge runtimes. No dependencies. MIT license.
