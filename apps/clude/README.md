# Clude

One program that contains the whole product: the website, the app people sign in to, the memory API
for developers, and the connection for apps like Claude, ChatGPT and Cursor. Written in Rust, with
Postgres as the only thing it needs next to it.

It replaces the Node server and the two web apps in this repository, but only after a switch that is
decided separately. Until then both live side by side and do not touch each other: this program keeps
everything in its own database schema, `clude`.

## What it does

People have one memory that all their AI apps share. They can chat in Clude, or connect the apps they
already use. Everything Clude knows about them is in one list they can read, correct and delete.
Developers use the same memory for the users of their own apps, through the API.

## How it is built

| Folder | What is in it |
|---|---|
| `src/memory` | Learning from conversations, finding, correcting and forgetting |
| `src/accounts.rs`, `src/apps.rs` | People, their keys and plans, and the apps they have connected |
| `src/http` | Everything that answers requests: pages, app, API, app connections, payments |
| `src/chat` | Answers in the chat, with memory |
| `src/billing` | Plans and payments through Stripe |
| `migrations` | The database, including the rules for memories and allowances |
| `web` | The pages and the app. Built into the program, so there is nothing else to deploy |
| `tests` | The whole program against a real Postgres and stand-ins for the outside services |

Rules the code keeps:

- Memories are only ever returned when the account and the person are named. The rule is part of the
  database functions, not of the callers.
- A wrong new line in somebody's memory is harmless, overwriting something true is not. Whatever the
  model proposes is checked first, and anything unclear is added or dropped, never overwritten.
- Limits and allowances live in the database, because several copies of the program may run at once.
- Nothing personal in the logs. Errors never show what the database said.

## Run it

Needs Rust 1.94 or newer, Node 22 for building the pages, and Postgres 15 or newer with pgvector 0.7
or newer.

```bash
./build.sh                                            # the pages, into web/dist
DATABASE_URL=postgres://localhost/clude cargo run -- migrate
DATABASE_URL=postgres://localhost/clude cargo run     # http://localhost:3000
```

All settings are described in `src/config.rs`.

To try it without any account elsewhere, start the stand-ins of the tests. They print the settings
to use, and sign everybody in with the code 123456:

```bash
cargo run --example stand-ins
```

## Test it

The tests need a Postgres server on which they may create and drop databases of their own, with
pgvector installed. Never point them at a server that matters.

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432 cargo test
```
