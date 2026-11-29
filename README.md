# Rubik's Cube 3×3 Solver — vocaine

[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/JACKETAGENT-ID/rubiks29-vocaine/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/JACKETAGENT-ID/rubiks29-vocaine/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)

Entry for the [rubiks-cube-solver-01-run-20261129](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129) bounty ($175): a 3×3 Rubik's Cube solver in a single `main.ts` (Node 22, stdlib only, no dependencies).

## Approach

A two-phase search with a different split and orchestration from the house baseline:

- **Phase 1** — IDA\* over three coordinates (corner twist 2187, edge flip 2048,
  E-slice combination 495) reaching the subgroup G1 (oriented corners and
  edges, middle-layer edges in the middle layer). Heuristic is the max of a
  twist/flip pruning table (built by BFS at startup) and a slice pruning
  table. A lazy, resumable generator streams phase-1 paths per depth, with a
  transposition table that lives with the stream so resuming never
  re-explores. Opposite faces run only in the order U D, R L, F B.
- **Phase 2** — inside G1, IDA\* over corner permutation (40320), U/D edge
  permutation (40320) and middle-edge permutation (24), with pruning tables
  and moves ordered by child heuristic. For every new phase-1 path the
  shortest phase-2 completion that beats the current best total is found.
- **Orchestration** — multi-pass: each pass pulls a few new phase-1 paths per
  depth (10 per depth), so early paths across all depths are tried first and
  deeper paths only when budget remains. The search stops at a solution of
  14 moves or less (a perfect score) or when the node budget runs out.
- **Budget** — node-count based (6,000,000 nodes per cube), never wall-clock,
  so two runs produce byte-identical output. Peak memory ≈ 390 MB,
  total runtime ≈ 16 s for 10 cubes (limit: 60 s / 512 MB).

All pruning tables are built in memory at runtime; nothing large is shipped
in the repo.

## Results (practice set)

| cube | moves | par | points |
|------|------:|----:|-------:|
| i001 | 16 | 14 | 812.5 |
| i002 | 22 | 15 | 571.9 |
| i003 | 23 | 14 | 496.4 |
| i004 | 22 | 14 | 524.0 |
| i005 | 20 | 16 | 712.0 |
| i006 | 22 | 14 | 524.0 |
| i007 | 23 | 14 | 496.4 |
| i008 | 22 | 15 | 571.9 |
| i009 | 22 | 16 | 623.1 |
| i010 | 21 | 15 | 608.2 |

Practice score **594,036** (average 21.3 moves) vs house baseline
two-phase 1.0.0 practice score **564,967** (average 21.7 moves).

## How to test

```sh
# from the kit directory, with the practice inputs:
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/voc-out node main.ts

# score the outputs with the kit scorer:
MAKEFUN_OUTPUT_DIR=/tmp/voc-out \
MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
MAKEFUN_SCORES_DIR=/tmp/voc-scores \
node <kit>/program/scorer/score.ts

# or grade the whole entry (process driver, runs main.ts twice and diffs):
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Input: `/input/<id>/cube.txt`, a 54-character facelet string in Kociemba order
(U, R, F, D, L, B). Output: `/output/<id>/solution.txt`, space-separated moves
(U R F D L B with suffix `2` or `′`), half-turn metric.

## License

MIT — see `LICENSE`.
