title: Clude docs
description: Connect your own memory to Claude, ChatGPT or Cursor, or give your app a memory with a few calls.
raw: yes
---
Clude keeps short notes about people in plain sentences, such as “Lives in Lisbon”. It writes them itself while people talk, replaces what is outdated, and forgets what they ask it to forget.

You can use it in two ways. To have your own memory in Claude, ChatGPT or Cursor, [connect the app](#connect-an-app). To give the users of your own app a memory, [use the API](#your-first-calls).

## Connect an app

Every app gets the same address:

```
https://clude.io/mcp
```

The app opens a page of Clude. You sign in there and allow it, and the app receives a pass for your notes. It never sees your chats with Clude, your attachments or your account.

| App | How to connect it |
| --- | --- |
| Claude | Open [Connectors](https://claude.ai/customize/connectors), choose Add and then “Add custom connector”, and paste the address. After that choose Connect. |
| ChatGPT | In the browser, open Settings, Apps, Advanced settings and switch on Developer mode. Choose “Create app” and paste the address. OpenAI decides which plans may do this. |
| Claude Code | `claude mcp add --transport http --scope user clude https://clude.io/mcp` and then `/mcp` to sign in |
| Cursor | Use the button in Clude under [Connect apps](/app/connect), or add `"clude": {"type": "http", "url": "https://clude.io/mcp"}` to the servers in `~/.cursor/mcp.json` |
| VS Code | `code --add-mcp '{"name":"clude","type":"http","url":"https://clude.io/mcp"}'` |
| Anything else that speaks MCP | Add a remote server of the kind “HTTP” with this address. If the app cannot open a browser to sign in, [create a key](/app/developers) and send it as `Authorization: Bearer clude_sk_…`. |

A connected app can use these tools:

| Tool | What it does |
| --- | --- |
| `recall_memories` | Searches your notes, or shows the newest ones |
| `store_memory` | Adds a note. Clude replaces what is outdated by it. |
| `update_memory` | Corrects a note |
| `forget_memory` | Deletes notes |
| `get_memory_stats` | Says how many notes there are and what is left of your plan |

The app decides when to use them. If it does so too rarely, write into its own settings: “At the start of a conversation, look up what Clude knows about me. When I tell you something that will still matter later, store it in Clude.”

What an app adds shows up in your [notes](/app/memory) with the name of the app. Under [Connect apps](/app/connect) you can disconnect it, and from that moment it can no longer read or write anything.

## Your first calls

[Create a key](/app/developers), which is free, and keep it on your server as `CLUDE_API_KEY`. Then tell Clude something about one of your users, and ask for it:

```sh
curl https://clude.io/api/v1/memories \
  -H "Authorization: Bearer $CLUDE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "mia", "messages": "I am allergic to peanuts and I live in Berlin"}'

curl https://clude.io/api/v1/memories/search \
  -H "Authorization: Bearer $CLUDE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "mia", "query": "Any food allergies?"}'
```

All addresses begin with `https://clude.io/api/v1`. What you send and what comes back is JSON.

Call Clude from your server only. A key inside a web page or a mobile app can be read by everybody, and it opens your whole account: the memories of all your users, and as an MCP server also your own notes.

## Give your assistant a memory

This is the whole pattern: ask Clude before your model answers, and hand over the conversation afterwards. `askYourModel` stands for the call you already make, whichever model it goes to.

In JavaScript:

```js
async function clude(path, body) {
  const answer = await fetch(`https://clude.io/api/v1${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.CLUDE_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const told = await answer.json();
  if (!answer.ok) throw new Error(told.error);
  return told;
}

export async function reply(user, question) {
  // What do we know that helps with this question, and what was said about it before?
  const { results, passages } = await clude('/memories/search', { user_id: user, query: question });
  const known = [
    'What you know about this person:',
    ...results.map((it) => `- ${it.memory} (${it.said_at.slice(0, 10)})`),
    'From earlier conversations, word for word:',
    ...passages.map((it) => `[${it.said_at.slice(0, 10)}] ${it.text}`),
  ].join('\n');

  const answer = await askYourModel(known, question);

  // Hand over what was said. The person does not have to wait for this.
  const messages = [{ role: 'user', content: question }, { role: 'assistant', content: answer }];
  clude('/memories', { user_id: user, messages }).catch((error) => console.error('Not remembered:', error));

  return answer;
}
```

In Python:

```python
import os
import requests

def clude(path, body):
    answer = requests.post(
        f"https://clude.io/api/v1{path}",
        headers={"Authorization": f"Bearer {os.environ['CLUDE_API_KEY']}"},
        json=body,
        timeout=60,
    )
    told = answer.json()
    if not answer.ok:
        raise RuntimeError(told["error"])
    return told

def reply(user, question):
    # What do we know that helps with this question, and what was said about it before?
    found = clude("/memories/search", {"user_id": user, "query": question})
    known = "\n".join([
        "What you know about this person:",
        *(f"- {it['memory']} ({it['said_at'][:10]})" for it in found["results"]),
        "From earlier conversations, word for word:",
        *(f"[{it['said_at'][:10]}] {it['text']}" for it in found["passages"]),
    ])

    answer = ask_your_model(known, question)

    # Hand over what was said. Do this in the background if the person is waiting.
    clude("/memories", {"user_id": user, "messages": [
        {"role": "user", "content": question},
        {"role": "assistant", "content": answer},
    ]})
    return answer
```

Adding takes longer than searching, because a model reads the conversation. On platforms that stop your code as soon as the answer is sent, such as serverless functions, wait for the add or pass it to `waitUntil`.

You can add after every reply, or once at the end of a conversation. One call with twenty messages counts as one add and gives Clude more context, so it is cheaper and often better.

## Memories and passages

Clude keeps two things of a conversation.

- **Memories** are short facts, such as “Lives in Lisbon”. Clude replaces them when they change, so they say what is true now.
- **Passages** are what was said, word for word: a question together with its answer. They hold what is too small for a fact, such as the restaurant your assistant recommended in March.

A search returns both. Where they contradict each other, the memory counts, because a passage stays as it was said that day. If you only want the facts, [switch the passages off](#add).

## Whose memory it is

Every call says whose memory it is about, with at least one of these names. They are your own ids: up to 200 characters, or 600 bytes in alphabets that need more room. Whole numbers are fine too.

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
- Your own notes, those you see in Clude, never show up in this API.

## Add

`POST /memories`

| Field | What it is |
| --- | --- |
| `messages` | A text, or a list of up to 200 messages with `role` and `content`, as you send them to a model. Up to 32,000 characters together. |
| `user_id`, `agent_id`, `app_id`, `run_id` | Whose memory it is. At least one. |
| `metadata` | An object of your own, up to 4 KB and 200 values, stored with every new memory. You can search by it. |
| `timestamp` | When the conversation took place, in the person's own time and with its offset, such as `2026-05-08T18:30:00-07:00`. “Yesterday” is counted from this day. Without it, Clude takes today's date in UTC, which in an American evening is already tomorrow. A time without an offset is read as UTC. |
| `instructions` | Your own rules for what is worth keeping, up to 1,500 characters. |
| `passages` | Set it to `false` to keep only the facts and not what was said |
| `infer` | Set it to `false` to store every message as a memory of its own, word for word and without a model. A message can then have 8,000 characters. |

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
  ],
  "passages": 1
}
```

| Event | What happened |
| --- | --- |
| `ADD` | A new fact |
| `UPDATE` | A fact changed. The old text is in `previous_memory` and in the history. |
| `DELETE` | A memory is gone, because the person asked for it or because another memory now says the same |
| `NONE` | The same text was already there |

`passages` is how many passages of this conversation Clude keeps. An empty list of `results` is normal. Most small talk holds nothing worth keeping. When your plan has no room for all new facts, Clude still corrects and forgets, and `left_out` next to `results` says how many it could not store.

Good to know:

- Only what the `user` and the `assistant` say is read. System messages, tool results and images are skipped. A message we cannot read, for example because of a mistyped field, is refused.
- When Clude is not sure whether a new fact replaces an old one, it keeps both. It never writes over a text of more than 1,000 characters.
- What was said later wins. An older conversation that you send afterwards with its `timestamp` adds what is missing, but changes nothing that is newer. A date without a time counts as the end of that day in UTC.
- When a person wants something forgotten, the passages about it go too, and one add goes through up to 400 memories. To be sure that nothing is left about a person, [delete them](#see-change-and-delete).
- `event_date` is the day something happened or began, if the conversation says so.
- Clude is told never to keep passwords, access codes, card numbers or bank account numbers, and leaves messages with them out of the passages. A model can make mistakes, so take them out yourself if you can. `infer: false` stores exactly what you send.
- The facts are stored when the answer arrives, so a search right after it finds them.
- Conversations of the same person are read one after another. When five are under way, the next one gets the error `busy`. Of all people in your account together, 32 are read at the same time, and the next ones wait a moment.
- Sending the same conversation twice does no harm, but counts twice. You can also send the whole conversation again after every message. What was said is kept only once.
- If something goes wrong on the way, the error has `results` too when a part was stored before that.
- When a fact is replaced, new metadata is added to the old.

This is how you tell Clude what matters to you:

```json
{
  "user_id": "mia",
  "messages": "I ran 12 km today and my knee hurts again",
  "timestamp": "2026-05-08T18:30:00+02:00",
  "metadata": { "source": "training-app" },
  "instructions": "Keep injuries, training goals and races. Leave out single workouts."
}
```

## Search

`POST /memories/search`

| Field | What it is |
| --- | --- |
| `query` | A question or a few words, up to 2,000 characters. The person's last message works well. |
| `user_id`, `agent_id`, `app_id`, `run_id` | Whose memory to search. At least one. |
| `limit` | How many memories to return, 1 to 100. Without it, 10. |
| `passages` | How many passages to return, 0 to 20. Without it, 5. |
| `min_score` | Leave out anything below this score, 0 to 1. Without it, everything comes back, best first. |
| `metadata` | Only what has metadata with these values, for example `{"source": "training-app"}`. Up to 10 values. |

Each result is a memory with a `score`. Clude compares the meaning of your question with the memories and lifts those that share its rare words, such as a name or an order number. The passages next to them are found in the same way.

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
      "said_at": "2026-05-09T09:12:38Z",
      "created_at": "2026-05-08T16:30:04.120512Z",
      "updated_at": "2026-05-09T09:12:41.007331Z"
    }
  ],
  "passages": [
    {
      "id": "b1d9a0c6-6a1c-4c0b-8b55-0f4f0a4f2f0e",
      "text": "user: Where can I eat near the river?\nassistant: Try Tasca Verde. It is small, so book a table.",
      "score": 0.41,
      "user_id": "mia",
      "agent_id": null,
      "app_id": null,
      "run_id": null,
      "metadata": {},
      "said_at": "2026-05-09T09:12:38Z",
      "created_at": "2026-05-09T09:12:41.007331Z"
    }
  ]
}
```

Scores depend on how a question is worded. Try a few real questions before you choose a `min_score`.

`said_at` is when the conversation took place that the memory comes from. If your model gets questions about time, or about what is true now, give it this date and `event_date` along with each memory.

A passage has about 1,200 characters. A longer answer is cut into several, and each of them begins with the question. So ten memories and five passages are about 2,000 tokens for your model.

Two limits for large collections: a search looks at the newest 20,000 memories and the newest 20,000 passages of a person or an agent, and shared words count only in the first 1,000 characters of a memory. The meaning counts for the whole text.

## See, change and delete

| Call | What it does |
| --- | --- |
| `GET /memories?user_id=mia` | The memories of a person, newest first, 50 per page. `limit` goes up to 100. Pass `next_cursor` as `cursor` for the next page. `metadata` works as in a search. |
| `GET /memories/{id}` | One memory |
| `GET /memories/{id}/history` | What it said before, and when it changed |
| `PATCH /memories/{id}` | Change `memory`, `metadata` or both. New metadata takes the place of the old. |
| `DELETE /memories/{id}` | Delete one memory, and the passages it came from or that say the same |
| `GET /passages?user_id=mia` | The passages of a person, what was said last first. Pages work as above. |
| `DELETE /passages/{id}` | Delete one passage |
| `DELETE /passages?user_id=mia` | Delete all passages of a person and keep the memories |
| `DELETE /memories?user_id=mia` | Delete everything about a person, passages too |
| `GET /users` | Everyone you have memories of, and how many |
| `GET /usage` | What you have used this month and what is left |

When a person asks you to delete their data, one call does it:

```sh
curl -X DELETE "https://clude.io/api/v1/memories?user_id=mia" \
  -H "Authorization: Bearer $CLUDE_API_KEY"
```

A memory you change with `PATCH` does not change the passages. They stay as they were said.

What you delete leaves our database at once, together with its history, and cannot be brought back. Conversations about this person that are still being read at that moment are dropped. Copies in our backups disappear when the backups expire.

## Plans and limits

Your plan sets how many conversations you can add and how many searches you can make in a month, and how many memories you can store. [See the plans](/pricing).

- One add is one conversation, however many facts come out of it. It also counts when there was nothing to remember, because the model has read it.
- There is room for as many passages as for memories. When it is used up, new passages take the place of the oldest ones. A memory never has to make room.
- An add pays for about 2,500 characters of English on average over the month, so short conversations leave something over for long ones. Only if yours are longer than that on the whole do they use up more adds than you made. One of 10,000 characters takes about one and a half, and the longest, with 32,000, about three.
- With `infer: false` no model reads what you send, so an add pays for about 20,000 characters.
- A search pays for a question of about 300 characters. The longest, with 2,000, counts as about seven.
- Changing the text of a memory counts as an add, and listing by `metadata` as a search. Reading, listing without it, deleting and changing metadata cost nothing.
- Keys that begin with `clk_` keep working, and so do the earlier calls under `/api/cortex` for storing and recalling. New programs should use the calls on this page.
- What connected apps look up and add counts too. The chat in Clude has its own allowance.
- A call that fails on our side does not count. Only if this happens very often in one month, for example because a program sends the same conversation again and again although it takes too long to read, do further ones count. Split such a conversation.
- Adds and searches tell you where you stand: `clude-monthly-limit`, `clude-monthly-remaining` and `clude-monthly-reset` are headers of the answer.
- When the month is used up, calls answer with `402`. Nothing is deleted, and you never pay more than the price of your plan. You can choose a bigger one at any time.

Besides, we may refuse more than 600 calls a minute with one key, and more than 1,200 from one internet address.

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
| 404 | `not_found` | There is no such memory or address |
| 409 | `duplicate` | Another memory of this person already says exactly this |
| 409 | `just_deleted` | Exactly this was being deleted at the same moment. If you still want to store it, send it again. |
| 413 | `too_large` | Send the conversation in parts, oldest first |
| 422 | `declined` | The model would not read this conversation. Sending it again does not help. |
| 422 | `unreadable` | The model could not read this conversation. Sending it again does not help. |
| 422 | `too_long` | There is more in it than one add can take in. Send it in smaller parts. |
| 429 | `busy`, `too_many_requests` | Wait as long as `Retry-After` says |
| 429 | `free_used_up` | All free accounts together have reached what they can use in one day. It goes on at midnight UTC, or right away with a paid plan. |
| 503 | `unavailable` | Try again in a moment |
| 500 | `internal` | Our fault. <!--help-->Please [tell us](mailto:support@example.invalid) and add the `clude-request-id` of the answer.<!--/help--> |

After 429, 500, 503 or a lost connection it is fine to send the same call again.

## Where the data goes

- Memories are stored in our database. A key only reaches the memories of its own account.
- To find facts, the text you add is read by Claude, a model of Anthropic. To make them searchable, text and questions are turned into numbers by a model of Voyage AI.
- We store the facts, and next to them what was said, word for word. With `passages: false` only the facts. With `infer: false` your text is the fact.
- We keep a fingerprint of your key, not the key. If you lose one, delete it and create a new one.

The [privacy page](/privacy) has the rest.

## Coming from another memory service

Export your memories there and add each one with `infer: false`, so that it is stored word for word:

```sh
curl https://clude.io/api/v1/memories \
  -H "Authorization: Bearer $CLUDE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "mia", "messages": "Allergic to peanuts", "infer": false}'
```

One call takes up to 200 of them, each as a message with the role `user`, and up to 32,000 characters together.
