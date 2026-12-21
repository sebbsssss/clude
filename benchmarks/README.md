# Benchmarks

Published benchmark results for Clude. The benchmark claim on the README, npm page, landing page, chat sign-in screen and `llms.txt` is backed by the entry below: the per-question results file behind it, the harness that produced it, and a write-up of what was measured and what its limits are. Add an entry here before a new benchmark number goes on a public surface.

| Benchmark | Result | Measured | Judge | Artifacts |
|---|---|---|---|---|
| [LongMemEval-S](./longmemeval-s/) | **85.0% (425/500)** | 2026-05-30, one run | `claude-sonnet-4-5-20250929`, the harness's own prompt | [README](./longmemeval-s/README.md) · [`results.json`](./longmemeval-s/results.json) (per-question outputs) · [`reproduce.sh`](./longmemeval-s/reproduce.sh) |

## The public claim

Every surface that states the claim in full uses the same two sentences and links to [`longmemeval-s/`](./longmemeval-s/):

> 85.0% on LongMemEval-S (425/500). The harness, judge prompt and per-question outputs are published in the repo.

Meta descriptions and stat tiles have no room for both sentences and carry only the first, or its figures.

The claim says the run can be audited, not that it can be rerun: the judge model it used has since been retired. The [LongMemEval-S README](./longmemeval-s/README.md#status-of-this-result) lists what the number does and does not establish.

It appears in:

- [`README.md`](../README.md) and [`README.npm.md`](../README.npm.md) (the npm page picks the change up on the next publish)
- [`apps/web/public/index.html`](../apps/web/public/index.html): meta descriptions, hero stats, and the benchmark section, whose per-category bars come from `results.json`
- [`apps/web/public/llms.txt`](../apps/web/public/llms.txt)
- [`apps/chat/src/v2/CcAuth.tsx`](../apps/chat/src/v2/CcAuth.tsx): the chat sign-in screen
- the older landing variants under `apps/web/public/` (`app.jsx`, `screens.jsx`, `app-v2.jsx`, `app-linear.jsx`, `index-paper.html`)

Change the wording in all of them together.

## Not published here

- **HaluMem.** There is no published HaluMem result. Earlier versions of the README and the site quoted "1.96% hallucination on HaluMem" beside comparisons with other systems; no results file for that figure was ever committed, and the figure was removed in the same change that added this page. The harness and working notes live in [`misc/scripts/`](../misc/scripts/) (`halumem-*.mjs`) and [`misc/halumem-recall-fix-and-findings.md`](../misc/halumem-recall-fix-and-findings.md). The HaluMem figures in those notes have no results file in the repo either, so no HaluMem figure should be quoted publicly until one is added here.

## Adding a benchmark

Follow the shape of `longmemeval-s/`:

1. `README.md` with the headline, the per-category table, the methodology (dataset, models, judge) and the caveats.
2. The raw per-question `results.json`, so anyone can audit or rejudge it.
3. `reproduce.sh` that runs the harness with the flags used. Record the commit and the command line of the run in the README or the results file, so the script is a record and not a reconstruction.

Then add a row to the table above and update the claim wording in the same PR.
