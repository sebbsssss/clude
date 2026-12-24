# Clude Memory for Python

Your AI app forgets everything between conversations. Clude reads each conversation, keeps the facts that will matter later, replaces the ones that are outdated, and gives you the right ones when you ask.

```sh
pip install clude-memory
```

Get a free key at [clude.io/dashboard/api](https://clude.io/dashboard/api) and set it as `CLUDE_API_KEY`.

```python
from clude_memory import MemoryClient

memory = MemoryClient()

# After a conversation: send it. Clude finds the facts.
memory.add("I am allergic to peanuts and I live in Berlin", user_id="mia")
memory.add("I moved to Lisbon", user_id="mia")  # replaces Berlin

# Before the next answer: ask what matters for it.
found = memory.search("Any food allergies?", user_id="mia")
print(found["results"][0]["memory"])  # Allergic to peanuts
```

`add` also takes the message list you already send to OpenAI, Anthropic or another model.

With asyncio, use `AsyncMemoryClient` in the same way:

```python
import asyncio

from clude_memory import AsyncMemoryClient


async def main() -> None:
    async with AsyncMemoryClient() as memory:
        await memory.add("I like tea", user_id="mia")
        print(await memory.search("What to drink?", user_id="mia", limit=3))


asyncio.run(main())
```

## Everything it can do

| Call | What it does |
| --- | --- |
| `add(messages, user_id=…)` | Reads a conversation and adds, replaces or deletes facts |
| `search(query, user_id=…, limit=…, min_score=…)` | Finds what helps with a question, best first |
| `list(user_id=…, limit=…, cursor=…)`, `get_all(user_id=…)` | One page of memories, or all of them |
| `get(id)`, `history(id)` | One memory, and what it said before |
| `update(id, memory=…, metadata=…)` | Changes a memory by hand |
| `delete(id)`, `delete_all(user_id=…)` | Deletes one memory, or everything about a person |
| `users()`, `usage()` | The people you have memories of, and what is left of your month |

Besides `user_id` you can use `agent_id`, `app_id` and `run_id` to keep memories apart. Answers are plain dictionaries. All options are explained in the [documentation](https://clude.io/memory-api/docs).

## When something goes wrong

Every failed call raises a `CludeError`. Its `code` never changes, so you can rely on it.

```python
from clude_memory import CludeError, MemoryClient

memory = MemoryClient()
try:
    memory.add("I like tea", user_id="mia")
except CludeError as err:
    if err.code != "monthly_limit_reached":
        raise
    # The allowance of this month is used up.
```

When Clude is busy or cannot be reached, the client tries again on its own, twice unless you set `max_retries`.

Use the client on your server only. A key inside a web page or a mobile app can be read by everybody.

Works with Python 3.9 or newer. MIT license.
