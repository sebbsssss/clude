# Benchmarks

Published benchmark results for Clude. The benchmark claim on the README, npm page, landing page, chat sign-in screen and `llms.txt` is backed by the entry below: the results file behind it and a way to rerun it. Add an entry here before a new benchmark number goes on a public surface.

| Benchmark | Result | Measured | Judge | Artifacts |
|---|---|---|---|---|
| [LongMemEval-S](./longmemeval-s/) | **85.0% (425/500)** | 2026-05-30 | `claude-sonnet-4-5-20250929` | [README](./longmemeval-s/README.md) · [`results.json`](./longmemeval-s/results.json) (per-question outputs) · [`reproduce.sh`](./longmemeval-s/reproduce.sh) |

## The public claim

Every surface that carries the claim uses the same wording and, where it can hold a link, links to [`longmemeval-s/`](./longmemeval-s/):

> 85.0% on LongMemEval-S (425/500). Reproducible: the harness, per-question outputs, and judge model ship in the repo.

It appears in:

- [`README.md`](../README.md) and [`README.npm.md`](../README.npm.md) (the npm page picks the change up on the next publish)
- [`apps/web/public/index.html`](../apps/web/public/index.html): meta descriptions, hero stats, and the benchmark section, whose per-category bars come from `results.json`
- [`apps/web/public/llms.txt`](../apps/web/public/llms.txt)
- [`apps/chat/src/v2/CcAuth.tsx`](../apps/chat/src/v2/CcAuth.tsx): the chat sign-in screen
- the older landing variants under `apps/web/public/` (`app.jsx`, `screens.jsx`, `app-v2.jsx`, `app-linear.jsx`, `index-paper.html`)

Change the wording in all of them together.

## Not published here

- **HaluMem.** There is no published HaluMem result. The harness and working notes live in [`misc/scripts/`](../misc/scripts/) (`halumem-*.mjs`) and [`misc/halumem-recall-fix-and-findings.md`](../misc/halumem-recall-fix-and-findings.md). No results file from those runs is in the repo, so no HaluMem figure should be quoted publicly until one is added here.

## Adding a benchmark

Follow the shape of `longmemeval-s/`:

1. `README.md` with the headline, the per-category table, the methodology (dataset, models, judge) and the caveats.
2. The raw per-question `results.json`, so anyone can audit or rejudge it.
3. `reproduce.sh` that runs the harness with the exact flags.

Then add a row to the table above and update the claim wording in the same PR.
