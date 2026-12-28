# The new Clude on part of LongMemEval-S, December 2026

**167 of 179 questions right (93.3%).** The old Clude gets 157 of the same questions right (87.7%), with the same grader.

This is not a score for the whole test. LongMemEval-S has 500 questions, and this run was stopped for cost reasons when
81% of the conversations were read. By then, 179 questions could be asked fairly:

- The questions were split in two halves by the hash of their ids. One half was for trying things out. The other half
  was kept for this check, and all 179 come from it.
- That half has 244 questions. All 179 whose whole history had been read were asked, and none was left out afterwards.

| Question about | New Clude | Old Clude | Questions |
|---|---:|---:|---:|
| what the person had said | 27 | 24 | 28 |
| what the assistant had said | 23 | 24 | 25 |
| personal preferences | 11 | 8 | 12 |
| pieces from several conversations | 36 | 35 | 41 |
| time | 43 | 37 | 43 |
| facts that changed | 27 | 29 | 30 |
| **all** | **167** | **157** | **179** |

Eight of the 179 ask for something that was never said. The new Clude handles 6 of them correctly, the old one 7.

Every answer and grade is in [`results.json`](./results.json).

## How sure is it?

- With 179 questions, the true value lies between 89% and 96% (95% interval).
- 18 questions only the new Clude gets right, 8 only the old one. Without a real difference, a gap like this would still
  appear in about 8 of 100 cases.
- These questions are a little easier than the rest: the old Clude gets 87.7% of them right, and 85.0% of all 500
  ([its report](../longmemeval-s/README.md)). A full run would probably end somewhat lower.
- The two did not answer with the same model. The old Clude used larger, older models in two steps and chose them by the
  kind of question. The new one used a small, newer model and the same prompt for every kind. So the gap comes from the
  memory and the model together.

## How it was done

| | |
|---|---|
| Data | `longmemeval_s_cleaned.json` from the authors of [LongMemEval](https://github.com/xiaowu0162/LongMemEval) |
| Reading | every conversation through the public API, oldest first, with its date; Claude Haiku 5.5 writes the notes |
| Search | the 50 closest notes and 10 passages per question, through the public API |
| Answers | Claude Haiku 5.5, medium effort, one prompt for all kinds |
| Grading | `gpt-4o-2024-08-06` with the authors' rules, for the new and the old answers |

The chat in Clude gives its model less to read than this test: up to 24 notes and 4 passages.

The conversations were read with commit `1c7ddfd0`. The rules for reading and the search are the same up to `d1193909`.

The script is [`apps/clude/checks/longmemeval.mjs`](../../apps/clude/checks/longmemeval.mjs). With a running Clude, one
of its API keys and an OpenRouter key:

```bash
CLUDE_API_KEY=… OPENROUTER_API_KEY=… HALF=2 MODEL=claude-haiku-5-5 \
  node apps/clude/checks/longmemeval.mjs http://localhost:4000 longmemeval_s_cleaned.json out \
  learn find answer judge report
```
