# Clude Memory documentation

Clude Memory is a small service your app calls twice: once before it answers, to ask what it knows about a person, and once after, to hand over what was said. Clude reads the conversation, keeps the facts that will matter later, replaces the ones that are outdated, and forgets what the person asks it to forget.

## Start

Create a free key in your [dashboard](/dashboard/api) and set it as `CLUDE_API_KEY` on your server. Then install the client for your language.

```sh
npm install @clude/memory
pip install clude-memory
```

In JavaScript or TypeScript:

```js
import { MemoryClient } from '@clude/memory';

const memory = new MemoryClient();

await memory.add('I am allergic to peanuts and I live in Berlin', { userId: 'mia' });
await memory.add('I moved to Lisbon', { userId: 'mia' });

const { results } = await memory.search('Where does she live?', { userId: 'mia' });
console.log(results[0].memory); // Lives in Lisbon
```

In Python:

```python
from clude_memory import MemoryClient

memory = MemoryClient()

memory.add("I am allergic to peanuts and I live in Berlin", user_id="mia")
memory.add("I moved to Lisbon", user_id="mia")

found = memory.search("Where does she live?", user_id="mia")
print(found["results"][0]["memory"])  # Lives in Lisbon
```

In any other language, over HTTP:

```sh
curl https://clude.io/api/v1/memories \
  -H "Authorization: Bearer $CLUDE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages": "I am allergic to peanuts", "user_id": "mia"}'

curl https://clude.io/api/v1/memories/search \
  -H "Authorization: Bearer $CLUDE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query": "Any food allergies?", "user_id": "mia"}'
```

Every address starts with `https://clude.io/api/v1`. This page uses the names of the HTTP interface, and Python uses the same ones. In JavaScript write them in camelCase, for example `userId` and `minScore`.

Call Clude from your server only. A key inside a web page or a mobile app can be read by everybody.

## Give your assistant a memory

This is the whole pattern. `askYourModel` stands for the call you already make, to Claude, GPT, Gemini or a model of your own.

```js
import { MemoryClient } from '@clude/memory';

const memory = new MemoryClient();

export async function answer(userId, question) {
  // What do we know that helps with this question?
  const { results } = await memory.search(question, { userId, limit: 5 });
  const known = results.map((m) => `- ${m.memory}`).join('\n');

  const reply = await askYourModel(`What you know about this person:\n${known}`, question);

  // Hand over what was said. The person does not have to wait for this.
  memory
    .add([{ role: 'user', content: question }, { role: 'assistant', content: reply }], { userId })
    .catch((err) => console.error('Clude could not remember this', err));

  return reply;
}
```

Adding takes longer than searching, because a model reads the conversation. On platforms that stop your code as soon as the answer is sent, such as serverless functions, wait for `add` or pass it to `waitUntil`.

You can add after every reply, or once at the end of a conversation. One call with twenty messages counts as one add and gives Clude more context, so it is cheaper and often better.

## Whose memory it is

Every call says whose memory it is about, with at least one of these names. They are your own ids: up to 200 characters, and whole numbers are fine too.

| Name | Use it for |
| --- | --- |
| `user_id` | A person who uses your app |
| `agent_id` | One of several agents or characters, when each should have its own memory |
| `app_id` | One of several apps that share an account |
| `run_id` | One conversation or task, when it should stay apart |

- With a `user_id` you only ever get memories of exactly that person.
- Without a `user_id` you only get memories that belong to no person, for example what an agent has learned about its work. You never get a person's memories by accident.
- `agent_id`, `app_id` and `run_id` narrow things down. Leave one out and it does not matter: a search for `mia` also finds what she told a certain agent.
- An add can only change or forget what a search with the same names would find. Without a `user_id` it is stricter, and all names have to match. So if you know your visitors only by a `run_id`, none of them can change what another one said.

If an id is missing in your code, the clients stop with an error instead of searching without it.

## Add

`POST /memories`

| Field | What it is |
| --- | --- |
| `messages` | A text, or a list of up to 200 messages with `role` and `content`, as you send them to a model. Up to 32,000 characters together. |
| `user_id`, `agent_id`, `app_id`, `run_id` | Whose memory it is. At least one. |
| `metadata` | An object of your own, up to 4 KB, stored with every new memory. You can search by it. |
| `timestamp` | When the conversation took place, in the person's own time and with its offset, such as `2026-05-08T18:30:00-07:00`. "Yesterday" is counted from this day. Without it, Clude takes today's date in UTC, which in an American evening is already tomorrow. |
| `instructions` | Your own rules for what is worth keeping, up to 1,500 characters. |
| `infer` | Set it to `false` to store every message word for word, without a model. A message can then have 8,000 characters. |

The answer lists what has changed:

```json
{
  "results": [
    {
      "id": "3f0c5d0e-5c7e-4b54-9a55-1f7b4f1d6f0a",
      "event": "UPDATE",
      "memory": "Lives in Lisbon",
      "previous_memory": "Lives in Berlin",
      "event_date": null
    }
  ]
}
```

| Event | What happened |
| --- | --- |
| `ADD` | A new fact |
| `UPDATE` | A fact changed. The old text is in `previous_memory` and in the history. |
| `DELETE` | A memory is gone, because the person asked for it or because another memory now says the same |
| `NONE` | The same text was already there |

An empty list is normal. Most small talk holds nothing worth keeping.

Good to know:

- Only what the `user` and the `assistant` say is read. System messages, tool results and images are skipped. A message that holds no text we can read, for example because of a mistyped field, is refused.
- When Clude is not sure whether a new fact replaces an old one, it keeps both. It never writes over a text of more than 1,000 characters.
- When a person wants something forgotten, one add goes through up to 400 memories. To be sure that nothing is left about a person, [delete them](#see-change-and-delete).
- `event_date` is the day something happened or began, if the conversation says so.
- Clude is told never to keep passwords, access codes, card numbers or bank account numbers. A model can make mistakes, so take them out yourself if you can. `infer: false` stores exactly what you send.
- The facts are stored when the answer arrives, so a search right after it finds them.
- Conversations of the same person are read one after another, five at most. A sixth gets the error `busy`, and the clients try it again.
- Sending the same conversation twice does no harm, but counts twice.
- When a fact is replaced, new metadata is added to the old.

Tell Clude what matters to you:

```js
await memory.add('I ran 12 km today and my knee hurts again', {
  userId: 'mia',
  timestamp: '2026-05-08T18:30:00+02:00',
  metadata: { source: 'training-app' },
  instructions: 'Keep injuries, training goals and races. Leave out single workouts.',
});
```

## Search

`POST /memories/search`

| Field | What it is |
| --- | --- |
| `query` | A question or a few words, up to 2,000 characters. The person's last message works well. |
| `user_id`, `agent_id`, `app_id`, `run_id` | Whose memory to search. At least one. |
| `limit` | How many to return, 1 to 100. Without it, 10. |
| `min_score` | Leave out anything below this score, 0 to 1. Without it, everything comes back, best first. |
| `metadata` | Only memories whose metadata contains these values, for example `{"source": "training-app"}`. |

Each result is a memory with a `score`. Clude compares the meaning of your question with the memories and lifts those that share its rare words, such as a name or an order number.

```json
{
  "results": [
    {
      "id": "3f0c5d0e-5c7e-4b54-9a55-1f7b4f1d6f0a",
      "memory": "Lives in Lisbon",
      "score": 0.62,
      "user_id": "mia",
      "agent_id": null,
      "app_id": null,
      "run_id": null,
      "event_date": null,
      "metadata": {},
      "created_at": "2026-05-08T16:30:04.120512+00:00",
      "updated_at": "2026-05-09T09:12:41.007331+00:00"
    }
  ]
}
```

Scores depend on how a question is worded. Try a few real questions before you choose a `min_score`.

Two limits for large collections: a search looks at the newest 20,000 memories of a person or an agent, and shared words count only in the first 1,000 characters of a memory. The meaning counts for the whole text.

## See, change and delete

| Call | Client | What it does |
| --- | --- | --- |
| `GET /memories` | `list`, `getAll` | The memories of a person, newest first, 50 per page. Pass `next_cursor` as `cursor` for the next page. |
| `GET /memories/{id}` | `get` | One memory |
| `GET /memories/{id}/history` | `history` | What it said before, and when it changed |
| `PATCH /memories/{id}` | `update` | Change `memory`, `metadata` or both. New metadata takes the place of the old. |
| `DELETE /memories/{id}` | `delete` | Delete one memory |
| `DELETE /memories?user_id=mia` | `deleteAll` | Delete everything about a person |
| `GET /users` | `users` | Everyone you have memories of, and how many |
| `GET /usage` | `usage` | What you have used this month and what is left |

Python uses the same names with an underscore: `get_all`, `delete_all`.

When a person asks you to delete their data, one call does it:

```js
await memory.deleteAll({ userId: 'mia' });
```

Deleted memories leave our database at once, together with their history, and cannot be brought back. Conversations about this person that are still being read at that moment are dropped. Copies in our backups disappear when the backups expire.

## Plans and limits

Your plan sets how many conversations you can add and how many searches you can make per month, and how many memories you can store. [See the plans](/memory-api#plans).

- One `add` is one conversation, however many facts come out of it. It also counts when there was nothing to remember, because the model has read it.
- Changing the text of a memory counts as an add. Reading, listing, deleting and changing metadata cost nothing.
- A call that fails on our side does not count.
- Every counted answer tells you where you stand: `clude-monthly-limit`, `clude-monthly-remaining` and `clude-monthly-reset`.
- When the month is used up, calls answer with `402`. Nothing is deleted, and you never pay more than the price of your plan. You can choose a bigger one at any time.

There is also a limit of 600 calls per minute for each key, and 1,200 for each internet address.

## Errors

Every error has a text for people and a `code` for programs. The code never changes.

```json
{ "error": "All 2,000 adds of this month are used. …", "code": "monthly_limit_reached" }
```

| Status | Code | What to do |
| --- | --- | --- |
| 400 | `invalid_request` | The text says what is wrong. Fields we do not know are refused too, so a typing mistake never goes unnoticed. |
| 401 | `invalid_key` | The key is missing, wrong or deleted |
| 402 | `monthly_limit_reached` | Choose a bigger plan, or wait for the next month |
| 402 | `storage_full` | Delete memories or choose a bigger plan |
| 404 | `not_found` | There is no such memory |
| 409 | `duplicate` | Another memory of this person already says exactly this |
| 413 | `too_large` | Send the conversation in parts, oldest first |
| 422 | `declined` | The model would not read this conversation. Sending it again does not help. |
| 422 | `too_long` | There is more in it than one add can take in. Send it in smaller parts. |
| 429 | `busy`, `too_many_requests` | Wait as long as `Retry-After` says |
| 503 | `unavailable` | Try again in a moment |
| 500 | `internal` | Our fault. Please [tell us]({{support}}) and add the `clude-request-id` of the answer. |

The clients repeat a call on their own after 429, 5xx or a lost connection, twice unless you set `maxRetries` (Python: `max_retries`).

## Where the data goes

- Memories are stored in our database. A key only reaches the memories of its own account. Nothing is written to a blockchain.
- To find facts, the text you add is read by Claude, a model of Anthropic. To make them searchable, text and questions are turned into numbers by a model of Voyage AI.
- We store the facts, not the conversation. With `infer: false` your text is the fact and is stored.
- We keep a fingerprint of your API key, not the key. If you lose a key, delete it and create a new one.

## Coming from mem0

The idea is the same, and most calls have the same name. This is what changes:

| mem0 | Clude |
| --- | --- |
| `from mem0 import MemoryClient` | `from clude_memory import MemoryClient` |
| `add(messages, user_id="mia")` | The same |
| `search(query, filters={"user_id": "mia"}, top_k=5)` | The same, or shorter: `search(query, user_id="mia", limit=5)` |
| `get_all(filters={"user_id": "mia"})` | The same, or `get_all(user_id="mia")`. You get a list of all memories. |
| `update(memory_id, text="…")` | `update(memory_id, memory="…")` |
| `delete`, `delete_all`, `history`, `users` | The same |

In JavaScript, `import { MemoryClient } from '@clude/memory'` and write ids in camelCase, for example `{ userId: 'mia' }`.

To bring your memories along, export them from mem0 and add each one with `infer: false`, so that they are stored word for word:

```python
from clude_memory import MemoryClient

memory = MemoryClient()

exported = [{"memory": "Allergic to peanuts", "user_id": "mia"}, {"memory": "Lives in Lisbon", "user_id": "mia"}]
for old in exported:
    memory.add(old["memory"], user_id=old["user_id"], infer=False)
```
