# Praxis Benchmark

**SYNTHETIC BENCHMARK.** The task stream is designed by the author. The dedup-friendly head shows sublinear library growth; the long-tail arm shows linear growth - both are honest representations of real workload behavior. Context-cost O(k): tokens sent to the agent are bounded by `k` and `tokenBudget` regardless of library size. Compute-cost for retrieval is O(hot-set size), bounded by the hot-set cap (NOT O(1)). The repeat-error delta shows the negative-skills benefit on this synthetic stream; real benefit depends on task repetition rate. These curves are existence proofs that the system works as designed, not general performance guarantees.

## What it measures

A 40-task synthetic stream in two arms (`negatives_on` / `negatives_off`):

- **head** (5 base patterns x 4 passes): repeated work. First occurrence learns a skill; later occurrences are solved by retrieving the existing one. Demonstrates capability reuse + sublinear library growth (dedup folds variants). Expected: 5 verified skills after the 20 head tasks.
- **tail** (20 unique tasks): a realistic long tail that grows the library linearly. Shown and acknowledged. Expected: 25 verified skills after head + tail.
- **repeat-error delta**: with `negatives_on`, a recorded failure is surfaced before a retry; with `negatives_off` it is not.

## Reuse criterion (and a HashingEmbedder caveat)

A task counts as **reuse** only when `recall` returns a skill whose `provenance.task` equals the current task **and** executing that skill on a probe input produces the expected output. A non-empty recall list is **not** reuse.

The bench uses the deterministic `HashingEmbedder`. Cosine similarity is greater than 0 whenever two strings share any token, including short function words such as `"a"` in `"reverse a string"` and `"double a number"`. Treating any recalled skill as a successful reuse therefore collapsed the library after the first stored skill (`libraryAfterHead: 1`, `totalAfterTail: 2`). The match-and-solve check above is what keeps the synthetic curves honest.

Assumptions / limitations:

- The stream, probes, and expected outputs are author-designed. This is an existence proof, not a general-performance claim.
- Task identity is the exact `task` string stored at `remember` time. A paraphrased query would not count as a match here.
- Probe checks use one input per task; they are a sanity check that the recalled skill still solves the work, not a full re-verification.
- `HashingEmbedder` is lexical, not semantic. Real embedders will change retrieval ranking; they should not change the reuse *definition*.

## Curves (written to `results.json` / `results.csv`)

1. `capability_growth` - fraction of head tasks solved by reuse
2. `library_size` - verified skill count vs tasks processed (sublinear head, linear tail)
3. `context_cost` - tokens per task vs library size (bounded by `tokenBudget`)
4. `retrieval_latency` - ms per retrieval (documents O(hot-set) compute cost)
5. `repeat_error_delta` - repeated-approach warnings: `negatives_on` vs `negatives_off`

## Run

```bash
node --experimental-strip-types --experimental-sqlite bench/praxis-bench.ts
```

Uses the deterministic `HashingEmbedder` (no network, reproducible). Completes in seconds, so it doubles as a CI regression check (`src/bench.test.ts`).
