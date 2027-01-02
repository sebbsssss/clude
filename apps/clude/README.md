# Clude

One program that contains the whole product: the website, the app people sign in to, the memory API
for developers, and the connection for apps like Claude, ChatGPT and Cursor. Written in Rust, with
Postgres as the only thing it needs next to it.

It replaces the Node server and the two web apps in this repository, but only after a switch that is
decided separately. Until then both live side by side and do not touch each other: this program keeps
everything in its own database schema, `clude`.

## What it does

People have one memory that all their AI apps share. They can chat in Clude, or connect the apps they
already use. Everything Clude knows about them is in one list they can read, correct and delete. While they
are away, it goes over that list and points out what goes together.
Developers use the same memory for the users of their own apps, through the API.

## How it is built

| Folder | What is in it |
|---|---|
| `src/memory` | Learning from conversations, finding, correcting, forgetting and dreaming |
| `src/accounts.rs`, `src/apps.rs` | People, their keys and plans, and the apps they have connected |
| `src/http` | Everything that answers requests: pages, app, API, app connections, payments |
| `src/chat` | Answers in the chat, with memory |
| `src/billing` | Plans and payments through Stripe |
| `migrations` | The database, including the rules for memories and allowances |
| `web` | The pages and the app. Built into the program, so there is nothing else to deploy |
| `tests` | The whole program against a real Postgres and stand-ins for the outside services |
| `checks` | Checks for a server that is already running |

Rules the code keeps:

- Memories are only ever returned when the account and the person are named. The rule is part of the
  database functions, not of the callers.
- A wrong new line in somebody's memory is harmless, overwriting something true is not. Whatever the
  model proposes is checked first, and anything unclear is added or dropped, never overwritten.
- Next to the facts stands what was said, word for word, in passages of about 1,200 characters. Facts say
  what is true now, passages hold the details that are too small for a fact. What somebody deletes or
  wants to have forgotten goes from both.
- What Clude dreams is a guess. It never changes a fact, and it is shown apart from them. Whatever writes a
  dream has seen nothing but the facts that are shown with it, so when one of them is changed or deleted
  and the dream goes as well, nothing is left of it.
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

To try it without any account elsewhere, start the stand-ins of the tests. They print the settings
to use, and sign everybody in with the code 123456:

```bash
cargo run --example stand-ins
```

## Put it online

It is one program without files of its own, so it runs wherever a program can run. `vercel.json` and
`Dockerfile` are for the two usual ways.

On Vercel, the root directory of the project is this folder. Two things have to be set in the project,
because `vercel.json` cannot: the longest time a function may run (800 seconds, for long answers in the
chat), and "Standard" as its memory. More than that is not needed, and the plans are made for what this
one costs, see the test in `src/plans.rs`.

Files for the chat can have 4 MB there. With "Performance" and `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1` among
the variables it is 20 MB, but waiting for the models then costs twice as much.

What is missing switches a part off, and the program says so when it starts. `src/config.rs` explains
every setting. These are the ones a real server needs:

| Setting | What for |
|---|---|
| `CLUDE_SITE` | The address people type, for example `https://clude.io` |
| `DATABASE_URL` | Postgres. With Supabase, the address of the pooler in "transaction" mode. Vercel sets it by itself, as `POSTGRES_URL`, when a Supabase database is connected to the project there |
| `ANTHROPIC_API_KEY` | The chat, and learning from conversations |
| `EMBEDDING_API_KEY` | Finding memories by meaning, through Voyage AI unless `EMBEDDING_PROVIDER` says otherwise. Memories and questions go to `EMBEDDING_MODEL`, passages to a cheaper one, `EMBEDDING_PASSAGE_MODEL` |
| `AI_GATEWAY_API_KEY` | Instead of the two above: one key of Vercel's AI Gateway for both. The models cost the same there, paid from credit bought at Vercel. Nothing can be attached in the chat then, because Anthropic keeps the files. Built from Vercel's documentation and tried with a stand-in only |
| `AI_GATEWAY` | Only on Vercel: `true` does the same without a key. The program shows the pass that Vercel puts into every request, its OIDC token. That has to be on in the security settings of the project, as it is in new ones |
| `PRIVY_APP_ID`, `PRIVY_CLIENT_ID` | Signing in. The address of the site has to be allowed at Privy |
| `PRIVY_APP_SECRET` | Deleting a login together with its account, and giving old accounts to whoever has their wallet |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Paying |
| `STRIPE_TAX` | `automatic`: Stripe works out the taxes. `managed`: Stripe also pays them |
| `COMPANY`, `SUPPORT_EMAIL` | Who runs this and how to reach them, for the privacy page and the terms |
| `CRON_SECRET` | Only on Vercel, which calls the clean-up from outside. At least 16 characters |
| `FREE_USD_PER_DAY` | What all free accounts together may cost on one day, 20 if nothing is set. After that they wait until the next day. Whoever pays goes on |

In this order:

1. `clude migrate` creates the tables. They live in a schema of their own, `clude`. Where there is no
   command line, one start with `DATABASE_MIGRATE=true` does the same.
2. `clude stripe-setup` creates the plans of `plans.json` at Stripe, the page where customers manage
   them, and the address for Stripe's notices. It prints the secret for `STRIPE_WEBHOOK_SECRET` once.
   Run it again after a change of the plans.
3. Start the program, sign in, and create a key.
4. `CLUDE_API_KEY=… node checks/docs.mjs https://…` tries everything the docs promise.
5. `CLUDE_API_KEY=… node checks/memory.mjs https://…` plays 117 invented conversations and shows what
   the memory made of them. It uses the real model, which costs about two cents. Run it again after
   every change of the words in `src/memory/instructions.rs` and after every change of the model. With
   `claude-haiku-5-5` it was last played three times, and all 351 were right. It does not check the words
   for dreaming in `src/memory/dreams.rs`.
6. `node checks/longmemeval.mjs` plays LongMemEval, a public test of memory over long chat histories. The
   top of the file explains how. The last result is in
   [`benchmarks/longmemeval-s-2026-12`](../../benchmarks/longmemeval-s-2026-12/README.md).

## Bring people over

People who used the Clude before this one keep their account, their memories and their chats.
`bring-over.sql` moves them from the old tables, which have to be in the same database. It explains
itself. Their old API keys go on working, for everything here and for the calls of the old API that
programs still use (`/api/cortex`, see `src/http/cortex.rs`).

In this order: close the old site, run `bring-over.sql`, then `clude settle`, then open the new site.
`clude settle` makes the memories searchable by meaning and looks through the old chats. The server would
do the same by itself, but next to its other work that takes much longer.

## Test it

The tests need a Postgres server on which they may create and drop databases of their own, with
pgvector installed. Never point them at a server that matters.

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432 cargo test
cd web && npm run check
```
