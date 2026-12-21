# Clude on LongMemEval-S

Headline: **85.0% (425 / 500)** on LongMemEval-S. One run on 2026-05-30, judged by `claude-sonnet-4-5-20250929` with this repo's own judge prompt.

LongMemEval (Wu et al., ICLR 2025 — [arXiv 2410.10813](https://arxiv.org/abs/2410.10813)) is a 500-question benchmark for long-term memory in chat assistants. The S variant gives each question a chat history of roughly 115k tokens (about 40 sessions). We run the official cleaned dataset (`xiaowu0162/longmemeval-cleaned` on HuggingFace) through Clude: load every conversation into the memory store, recall, read, answer, judge.

Per-question outputs are in [`results.json`](./results.json) so you can audit or rejudge them yourself.

## Status of this result

Last reviewed 2026-12-21.

- **It is a single run.** No second fresh-wallet run is published, so there is no run-to-run spread to report.
- **It cannot be rerun as written.** The harness has `claude-sonnet-4-5-20250929` fixed as the judge and uses it as the default reader. Anthropic retired that model on its own API on 2026-11-30 ([model deprecations](https://platform.claude.com/docs/en/about-claude/model-deprecations)), and requests to a retired model fail. A run with a different judge or reader is a new measurement, not a reproduction of this one.
- **The harness has changed since.** The result was published in commit `96050f9c`. Four later commits changed [`longmemeval-benchmark.ts`](../../misc/scripts/longmemeval-benchmark.ts): read-only recall during runs (with a guard for reused corpora), a change to the temporal answer prompt, and two optional modes. `results.json` does not record the commit or the command line of the run.
- **A later run scored 83.0%** (414 of 499). See "Methodology notes".
- **What can be checked today:** every question, gold answer, generated answer and judge decision is in `results.json`, the figures in the table below recompute from it, and the judge prompt is `judgeAnswer` in the harness.

## Result

| Category | Score | F1 | Evidence hit |
|---|---:|---:|---:|
| Knowledge-Update | 85.9% (67/78) | 0.187 | 100.0% |
| Multi-Session | 79.7% (106/133) | 0.079 | 100.0% |
| Single-Session — Assistant | 98.2% (55/56) | 0.265 | 100.0% |
| Single-Session — Preference | 76.7% (23/30) | 0.396 | 76.7% |
| Single-Session — User | 87.1% (61/70) | 0.491 | 94.3% |
| Temporal-Reasoning | 85.0% (113/133) | 0.249 | 97.9% |
| **Overall** | **85.0% (425/500)** | **0.238** | **98.2%** |

- **Evidence hit** is the share of a question's evidence sessions found among the memories recall returned, counted after the wider second recall pass (for the five categories that have one) and before session selection and reranking (see Methodology). It does not show that the evidence reached the reader.
- 30 of the 500 questions are abstention questions (IDs ending `_abs`). 17 of them were judged correct, against 408 of the other 470 (86.8%).
- The whole run, from the start of seeding to the end of evaluation, took 99.1 minutes (`summary.totalTimeMinutes`).

## Notes on judging

**The judge is not the benchmark's official one.** LongMemEval's own evaluation script (`src/evaluation/evaluate_qa.py` in the [benchmark repo](https://github.com/xiaowu0162/LongMemEval)) is run with `gpt-4o` (`gpt-4o-2024-08-06`) and uses a fixed prompt per question type, plus a separate prompt for abstention questions. This run was graded by `claude-sonnet-4-5-20250929` at temperature 0 with a prompt written for this harness (`judgeAnswer` in [`longmemeval-benchmark.ts`](../../misc/scripts/longmemeval-benchmark.ts)). That prompt lists the cases it accepts as correct, including partial date matches and, for preference questions, answers that capture the spirit of the reference.

The two judges have not been run on the same answers here, so this README makes no claim about how 85.0% compares with numbers graded by the official script. The generated answers are published so anyone can regrade them.

## Running the harness

Read "Status of this result" first: with the judge model retired, the steps below no longer reproduce the published run.

### Requirements

- Node.js 22.x, pnpm
- API keys: `ANTHROPIC_API_KEY`, `VOYAGE_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` (Supabase project with pgvector and the migrations from [`packages/database/migrations/`](../../packages/database/migrations/) applied, including `028_match_memories_filter_tags.sql`)

### Steps

```bash
# 1. Install, then build the workspace packages the harness imports
pnpm install
pnpm --filter "@clude/brain..." build

# 2. Set env vars (reproduce.sh also reads .env at the repo root)
export ANTHROPIC_API_KEY=sk-ant-...
export VOYAGE_API_KEY=pa-...
export EMBEDDING_API_KEY=$VOYAGE_API_KEY
export EMBEDDING_PROVIDER=voyage
export SUPABASE_URL=https://...supabase.co
export SUPABASE_SERVICE_KEY=eyJ...

# 3. Run
./benchmarks/longmemeval-s/reproduce.sh
```

[`reproduce.sh`](./reproduce.sh) builds the packages if needed, stops with an explanation while the judge model is retired, and otherwise runs:

```bash
cd misc/scripts
npx tsx longmemeval-benchmark.ts \
  --variant s \
  --run-id "$(date -u +%y%m%d%H%M)" \
  --skip-cleanup \
  --rerank voyage \
  --concurrency 4 \
  --batch-sleep 1500 \
  --reader-model claude-sonnet-4-5-20250929
```

- **These flags are a reconstruction, not a record.** The command first published with this result passed `--rerank` with no provider and `--reader` / `--judge` flags the harness does not have. Read by the harness as it stood then, that command still selected the Voyage reranker, left concurrency on its automatic setting (2) and ignored the two unknown flags.
- `--reader-model` sets the default reader; the harness routes the harder categories to Opus 4.7 on its own (see Methodology). The judge model is fixed in the harness (`JUDGE_MODEL`), so there is no judge flag.
- The harness derives the benchmark wallet from the first 10 letters and digits of `--run-id`, so run IDs that share those characters share a wallet. It deletes that wallet's memories before seeding.
- Run by hand from `misc/scripts`, the harness reads a `.env` in that folder, not the one at the repo root.
- Results land at `misc/scripts/.longmemeval-cache/results_s.json`, replacing the later run that is checked in there.

### Cost

The API cost of the published run was not recorded. The estimate written at the time was **$30-50** for a full run (Anthropic for the readers and judge; Voyage for embeddings and reranking).

## Methodology

What the harness does, read from the code.

| | |
|---|---|
| **Dataset** | `xiaowu0162/longmemeval-cleaned`, S variant, 500 questions |
| **Seeding** | Each session is split at turn boundaries into chunks of about 5,000 characters, and the chunks are inserted straight into the `memories` table as episodic memories (the SDK's `store()` path is not used). Preference statements extracted with `claude-haiku-4-5-20251001` from the haystack sessions of the 30 preference questions are added as semantic memories; they are cached in [`prefs_s.json`](../../misc/scripts/.longmemeval-cache/prefs_s.json), which holds 17,809 of them. 74,976 memories in total: about 57K chunks and about 18K preference statements. The harness's general fact extraction does not run on this variant, although `config.factExtraction` in `results.json` reads `true`. |
| **Embedding** | Voyage AI `voyage-4-large`, 1024 dims. The harness fetches the memories to embed in a single query capped at 10,000 rows, so at most 10,000 of the seeded memories get an embedding in a run, and fewer where the database API returns fewer rows per request (1,000 by default on Supabase). The number embedded in this run was not recorded. A second pass embeds fragments of each memory, which the benchmark's recall calls do not search (`skipExpansion: true`). |
| **Retrieval** | For each question the harness calls `cortex.recall`, restricted by tag to that question's own haystack sessions, with a limit of 50. For five of the six categories it then recalls again with a wider limit (100 to 300 memories, set per category) and merges the results. It keeps the chunks of the top-ranked sessions (up to 50; 30 for SS-Assistant; for SS-Preference, all recalled preference statements plus the top 20 chunks). Voyage `rerank-2.5` then cuts that to a per-category top-N (KU=15, multi=30, SS-User=35, SS-Pref=30, others=25). |
| **Reader (per-category routing)** | `claude-opus-4-7` for Knowledge-Update / Multi-Session / SS-Preference / Temporal (374 of the 500 questions); `claude-sonnet-4-5-20250929` for SS-Assistant / SS-User. `config.readerModel` in `results.json` records only the second. |
| **Reader pattern** | Two-stage per category: stage 1 extracts (quotes / version-history / timeline / item-list); stage 2 synthesizes the final answer |
| **Question type** | The harness reads each question's `question_type` label from the dataset and uses it to choose the recall width, the rerank depth, the reader model and the answer prompt. |
| **Judge** | `claude-sonnet-4-5-20250929`, temperature 0, the harness's own prompt (see "Notes on judging") |
| **Failed questions** | A question whose reader or judge call throws is logged and left out of the totals. This run has all 500. |

The full pipeline lives in [`misc/scripts/longmemeval-benchmark.ts`](../../misc/scripts/longmemeval-benchmark.ts).

## Methodology notes (important)

**Whether vector search contributed to this run is not recorded.** Recall calls the database function `match_memories` with a tag filter. [`028_match_memories_filter_tags.sql`](../../packages/database/migrations/028_match_memories_filter_tags.sql), added on 2026-06-04, after this run, records that no deployed `match_memories` accepted that filter before it, so the vector call failed and recall fell back to keyword search without reporting an error. `results.json` does not say which database the run used or what schema it had. Separately, the harness embeds at most 10,000 of the seeded memories (see Embedding). So this README does not claim that vector search contributed to the 85.0%.

**Seed a fresh wallet for every comparison run.** Reading from a seeded wallet mutates its retrieval state — recall updates `last_accessed` timestamps, link-strengthening boosts (Hebbian), and dream/reflection cycle outputs all accumulate. We measured **+2.6pp** of aggregate score drift on the same code by reusing a wallet across 5 prior runs vs. seeding a clean one. If you're A/B-testing code changes, isolate each variant on its own `--run-id`. Since 2026-07-08 the harness also sets `BENCH_MODE=true`, which makes recall read-only during a run; the published run predates that.

**There is a second LongMemEval-S results file in this repo, and it is not this run.** [`misc/scripts/.longmemeval-cache/results_s.json`](../../misc/scripts/.longmemeval-cache/results_s.json) holds a later regression-gate run (2026-07-04): 414 of 499 judged correct (83.0%), with one question missing from the file. It reused an already-seeded wallet, ran a later version of the harness with all feature flags off ([#371](https://github.com/sebbsssss/clude/pull/371)), and has not been reconciled with the 85.0% run. The two runs disagree on 48 of the 499 questions they share: 29 are right here and wrong there, 19 the other way. The run in this folder is the one the public claim cites.

**The 76.7% evidence hit rate on SS-Preference is a retrieval gap.** For 7 of the 30 preference questions the evidence session was not among the recalled memories. Three of those seven answers were still judged correct (`54026fce`, `505af2f5`, `0a34ad58`), so those three credits do not rest on the evidence session.

## What's in `results.json`

```json
{
  "timestamp": "2026-05-30T...",
  "config": { "variant": "s", "readerModel": "...", "judgeModel": "...", ... },
  "summary": { "accuracy": 85.0, "totalCorrect": 425, "totalEvaluated": 500, ... },
  "perType": { "knowledge-update": { "accuracy": 85.9, "correct": 67, ... }, ... },
  "results": [
    {
      "questionId": "...",
      "questionType": "knowledge-update",
      "question": "...",
      "goldAnswer": "...",
      "generatedAnswer": "...",
      "correct": 1,
      "f1": 0.21,
      "recallLatencyMs": 2034,
      "memoriesReturned": 50,
      "memoriesAfterFilter": 100,
      "evidenceSessionHits": 2,
      "evidenceSessionTotal": 2
    },
    ...
  ]
}
```

`memoriesReturned` is the size of the first recall, and `memoriesAfterFilter` the size of the pool after the wider second recall; neither is the number of memories the reader saw. Per-question records let you rejudge, diff against your own runs, or inspect specific failures.

## References

- LongMemEval paper: [Wu et al., ICLR 2025 — arXiv 2410.10813](https://arxiv.org/abs/2410.10813)
- LongMemEval code and official evaluation script: [xiaowu0162/LongMemEval](https://github.com/xiaowu0162/LongMemEval)
- Dataset: [xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)
- Clude memory system: [`packages/brain/`](../../packages/brain/)
- Benchmark script: [`misc/scripts/longmemeval-benchmark.ts`](../../misc/scripts/longmemeval-benchmark.ts)
