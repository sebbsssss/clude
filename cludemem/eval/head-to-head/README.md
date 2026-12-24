# Which model should do Clude's remembering?

This compares four models on the two jobs that decide whether a memory is any good.

1. **Catching every fact.** The model reads a conversation and writes down what is worth remembering about the user.
2. **Knowing when a new fact replaces an old one.** It sees a new fact next to up to six old ones and says "new", "replaces that one" or "same as that one".

The models are CludeMem-E4B (ours), plain Gemma 4 E4B (what ours was made from), [MemReader-4B-thinking](https://huggingface.co/IAAR-Shanghai/MemReader-4B-thinking) and Claude Haiku 5.5. They are tested on [HaluMem](https://github.com/MemTensor/HaluMem), a public benchmark, and on your own Clude conversations.

**What counts as a pass** was fixed before the first run: CludeMem has to clearly beat plain Gemma on both jobs, and overwrite fewer than 2% of the facts that were still true. The report says whether it did and what to do next.

## Run it

```bash
export CLUDEMEM_GGUF=...          # our model's 8-bit file: a path, an https:// or a gs:// address
export OPENROUTER_API_KEY=...     # for Claude Haiku and the judge
export CLUDE_API_KEY=clk_...      # optional: your own conversations too
nohup bash cludemem/eval/head-to-head/run-all.sh > run-all.log 2>&1 &
```

The three local models need an NVIDIA GPU with 24 GB, 60 GB of free disk, and Debian or Ubuntu. Haiku and the judge only need the OpenRouter key. The script runs whichever half the machine allows, so the key never has to sit on a rented GPU machine. Copy `work/results` and `work/own` to the other machine and run it there. If your own conversations take part, start on the machine with the key: their second round of questions is made from Haiku's notes.

The script installs what is missing and tries every model on a few questions first, so a broken setup shows up in minutes. If anything stops it, run it again: finished work is kept.

The judge, GPT-4o, is the expensive part. In rehearsals with stand-in models it came to about $56 for HaluMem and $31 for 60 conversations of your own. The real price depends on how much the models write, so the script shows it and stops there. Run it again with `SPEND=yes` to go ahead.

To run single steps, or to use an Ollama you already have, call the command itself. Without arguments it lists its options.

```bash
npx tsx cludemem/eval/head-to-head/run.ts capture halumem --try
```

This needs HaluMem in `work/halumem`. `run-all.sh` shows which version. `HAIKU_MODEL=some-other-name` swaps in another model, and the same goes for `OURS_MODEL`, `GEMMA_MODEL`, `MEMREADER_MODEL` and `JUDGE_MODEL`.

`npx tsx cludemem/eval/head-to-head/head-to-head.test.ts` checks the test itself. It needs no models and takes a few seconds.

## Your own conversations

They are fetched with your own Clude key, which opens nobody else's, and saved as plain text in `work/own`. Git ignores that folder. Delete it when you are done. Their text goes to OpenRouter, because Haiku and the judge run there.

Nobody has the right answers for these conversations, so:

- For facts, GPT-4o writes the list. It sees the conversation and every model's notes, shuffled so it cannot tell whose is whose.
- For replacements, an answer that every readable reply gives counts as right. Where they differ, you decide: fill in the last column of `work/own/to-settle.csv` and run the report again.

Nothing is scored until every model has answered.

## Read the report

It is saved as `work/report.md`.

- **Facts caught** is the main number for the first job. The likely range is where it would land with other people's conversations.
- **Correct, of what it wrote down** exposes a model that catches a lot by writing down everything.
- **Overwrote a fact that was still true** is the 2% limit. It counts only questions where nothing needed replacing. "At most" allows for luck.
- **Changes pinned on the wrong fact** also destroys a true fact, and is shown apart.
- **Seconds** are measured with four questions running at once.

## What keeps it fair

- All four read the same pieces of conversation and get the same plain question. The three local models run at the same 8-bit size on the same machine.
- CludeMem is also asked in its own format, and so is MemReader for the first job, the only one it has a format for. Each is judged on its better score.
- MemReader's own format is the one on its model card. It picks one of four tools per turn: write facts down, look something up, hold a piece until the next one, or ignore it. The test answers its look-ups with what it wrote down earlier in the same conversation.
- Old facts are listed in an order that gives nothing away.
- A server that fails stops the run. It is never written down as a wrong answer.
- A saved reply counts only for the exact question it answered, so old and new runs never mix.

## Check before a run that counts

`pair()` in `prompts.ts`, our own format for the second job, follows the public data code, which has no dates. Compare it with one real training row and make it match exactly.

## Limits

- The people in HaluMem are invented, and 100 conversations cover 20 of them. Treat the ranges as slightly too narrow.
- The replacement questions are built here from HaluMem's before-and-after records, because its own labels for updates are unreliable. This is not HaluMem's official update score, so do not set it beside published ones.
- Gemma is asked without its thinking mode, like ours. With it, it would be slower and might score higher. Haiku runs on its default settings.
- Clude's search and final answers are not tested, only these two jobs.
- HaluMem's licence (CC BY-NC-ND 4.0) rules out commercial use and changed copies. Keep its data and prompts out of this repository, never train on it, and ask its authors before using a score in marketing.
