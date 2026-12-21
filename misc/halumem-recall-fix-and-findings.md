# HaluMem benchmark: a production recall bug + honest findings

Running the **HaluMem-Medium** memory-hallucination benchmark (MemTensor/HaluMem) against Clude
surfaced a real production bug and an honest read on where Clude stands. This doc records both,
plus the blueprint to make Clude competitive.

> **Correction note (2026-12-21):** the figures quoted for other systems in §2 and §3 were read
> from the wrong column of the HaluMem table, and the run behind Clude's own figures is not like
> for like with the published ones. Read the correction in §2 before quoting anything from this doc.

---

## 1. THE HEADLINE: a production recall bug (found + fixed)

**Clude's production recall had its vector/semantic search silently disabled for every user.**

- `recallMemories()` (packages/brain/src/memory/memory.ts ~L904) passes a `filter_tags` argument to
  the `match_memories` RPC. **No deployed `match_memories` overload ever had that parameter** — the
  migration that adds it was never applied to prod (it had been flagged "pending" in notes).
- So every vector-search call errored (`Could not find the function match_memories(filter_owner,
  filter_tags, ...)`), the error was swallowed by the surrounding try/catch, and recall **silently
  fell back to keyword-only** (`vectorAssisted:false` on every query).
- **Impact:** the live bot has been recalling **without the semantic/vector phase**. Keyword/BM25
  recall (e.g. the 2M-fact exact-lookup proof) was unaffected; finding memories *by meaning* was off.

**Proof:** `recallMemories`' exact param set → ERROR; the same call without `filter_tags` →
60 rows at 0.93 similarity. After the fix, recall logs flipped to `vectorAssisted:true`.

**Fix:** `migrations/028_match_memories_filter_tags.sql` — adds the optional `filter_tags` param
(behavior-identical when null) and collapses the two ambiguous overloads into one function.
**Already applied to production** via the migration tool and verified (one clean overload, with
`filter_tags`). This file tracks it in the repo; re-applying is idempotent (`CREATE OR REPLACE`).

> Secondary schema-drift noticed (not yet fixed): `get_entity_cooccurrence` is also undeployed, so
> recall's entity-cooccurrence boost is off. Lower impact (recall still works); worth a follow-up.

---

## 2. HONEST HaluMem-Medium result (official gpt-4o judge, all 3,467 QA)

After the vector fix, the full 20-user run scored (this is a *legit* number — official scorer,
complete artifact, no gaming):

| Metric | Clude | Field (HaluMem-Medium) |
|---|---|---|
| **QA hallucination** | **11.77%** | ~~MemOS 0.42% · Mem0 0.45%~~ (wrong metric, see the correction below) |
| QA correct | 39.6% | Mem0 53% · MemOS 67% |
| QA omission | 48.6% | — |

> **Correction (2026-12-20, revised 2026-12-21): the Field column above mixed two HaluMem metrics.**
> 0.42% (MemOS) and 0.45% (Mem0) are those systems' *Memory Updating* hallucination rates. On the
> *Question Answering* hallucination metric, which is what Clude's 11.77% measures, the
> HaluMem-Medium table in the [MemTensor/HaluMem README](https://github.com/MemTensor/HaluMem)
> lists MemOS 15.17%, Mem0 19.17%, Mem0-Graph 19.28%, Zep 21.92%, Supermemory 22.24% and Memobase
> 29.97%. The QA-correct row is on the right metric (Mem0 53.02%, MemOS 67.23%); QA omission for
> those two is 27.81% and 17.59%. The "~0.4% hallucination" attributed to Mem0 and MemOS in §3 is
> the same Memory Updating figure.
>
> **Do not rank Clude's 11.77% against those published figures.** The runs are not like for like.
> As committed, the v1 adapter (`misc/scripts/halumem-adapter.mjs`) tells the answer model to reply
> "Unknown" when the answer is not in the retrieved memories, and the HaluMem judge scores a "don't
> know" answer as an omission, not a hallucination. The answer prompts in HaluMem's own evaluation
> scripts carry no such instruction. The adapter also answers from 12 retrieved memories with
> `openai/gpt-5-mini` by default, where the official scripts retrieve 20 and their example
> configuration uses `gpt-4o`. A lower hallucination rate reached that way comes with more
> omissions (48.6% here) and does not show that Clude answers better.
>
> The results file for this run is not in the repo, so the figures in this section cannot be
> rechecked from it. Clude's own numbers in this doc are unchanged. None of them is published
> under `benchmarks/`, so none of them is a public claim (see
> [`benchmarks/README.md`](../benchmarks/README.md)).

Per-type hallucination: Dynamic-Update 35.6%, Generalization 22.8%, Multi-hop 16.7%, Basic-Fact
14.9% (Memory-Boundary 2.4% and Memory-Conflict 1.3% are fine — Clude abstains correctly there).

**Read:** the vector fix made Clude *answer* far more (correct 24%→40%) but it now commits to
confident-wrong answers when recall surfaces a close-but-wrong fact — hence 11.77%. (Pre-fix it
hallucinated only 1.2% because broken recall made it abstain on everything — a hollow result.)

**Two root causes of the gap to the leaders:**
1. **Extraction recall** — the thin v1 extractor captured ~28% of gold facts, so the right fact is
   often not stored. (Validated separately: a completeness prompt extracts 15/15 gold facts for a
   sample session — the approach works; the v1 prompt was the problem.)
2. **No update reconciliation** — Clude appends every fact, so stale + updated versions coexist;
   recall surfaces the stale one and the answerer commits → the 35.6% Dynamic-Update hallucination.

---

## 3. BLUEPRINT to make Clude competitive (the v2 path)

Borrowed from Mem0 and MemOS source (both achieve ~0.4% hallucination + 53-67% accuracy via the
same two mechanisms Clude lacks):

> **Correction (2026-12-21):** the ~0.4% is those systems' Memory Updating hallucination rate.
> Their QA hallucination on HaluMem-Medium is 15.17% (MemOS) and 19.17% (Mem0). See §2.

1. **Completeness extraction** — replace the thin extractor with Mem0's `ADDITIVE_EXTRACTION_PROMPT`
   approach: extract from both roles, every topic, decompose into self-contained facts, resolve
   pronouns/dates, fight "first-topic dominance" ("if you extracted <3, re-read"). Use gpt-4o-mini
   (non-reasoning, Mem0/MemOS default) or gpt-5-mini. *Component-validated: 15/15 gold on a sample.*
2. **ADD/UPDATE/DELETE reconciliation** — for each new fact, vector-search existing memories
   (limit 5), mask UUIDs→ints, one LLM decide call (Mem0's `DEFAULT_UPDATE_MEMORY_PROMPT`) →
   UPDATE overwrites in place / DELETE removes / ADD inserts. Stale facts physically superseded.
   **Caveat learned the hard way:** on Clude's single-entity-per-user corpus, everything is
   vector-similar, so a naive decide call OVER-MERGES (collapsed 700→19). The reconciliation must
   be conservative — high similarity threshold (~0.85), default-to-ADD, UPDATE only same-attribute
   changed-value. A simpler interim is ADD-all + a "prioritize most recent memory" rule at QA time.
3. **MemOS hallucination filter** (optional, biggest single hallucination lever) — after extraction,
   delete memories not grounded in the user's explicit words.
4. **QA params:** top_k=20, timestamped context, temp 0, "most recent memory is source of truth."

Full quoted prompts + file paths are in the research notes; the WIP adapters are
`misc/scripts/halumem-adapter.mjs` (v1, scored) and `halumem-adapter-v2.mjs` (v2, in progress —
extraction works; the end-to-end storage path needs another debug cycle, then a ~5h full re-run).

**Status:** competitive HaluMem number is a focused follow-up; the production recall fix (§1) is the
urgent, shippable outcome and is done.
