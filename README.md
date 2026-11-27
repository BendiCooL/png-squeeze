# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/BendiCooL/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/BendiCooL/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280x720 screenshots into the smallest
possible PNG files. For each screenshot it decodes the stored RGBA PNG, then
re-writes it losslessly in the smallest form it can find: palette / grey / RGB /
RGBA, a tRNS key where one fits, per-row filter choice (fixed, minimum-sum, and a
brute-force search that scores each filter by its real deflate size), and the best
of several deflate streams: a custom optimal-parse deflate (lazy match search,
then a shortest-path parse over the true bit costs, with optimal length-limited
Huffman codes) and Node's zlib at level 9.

Practice-set score (grade-local, sealed checker): **708,101** out of 1,000,000 —
well above the house baseline fixed-paeth's 420,399 on the same set. All 8
instances answered, byte-identical output across two runs.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<path-to-input> MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` is a single Node 22 program using only the standard library. It reads
`/input/<id>/image.png` for each instance and writes `/output/<id>/image.png`.
It never deletes the output directory itself, reads no clock or environment
state for its choices, and is fully deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?ref=wg2zeety&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
