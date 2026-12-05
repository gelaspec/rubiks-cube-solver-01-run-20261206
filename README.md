[![make.fun](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/c/rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/gelaspec/rubiks-cube-solver-01-run-20261206/rank.svg)](https://make.fun/c/rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/gelaspec/rubiks-cube-solver-01-run-20261206/reward.svg)](https://make.fun/c/rubiks-cube-solver-01-run-20261206)

# Rubik's Cube solver — two-phase, probe then go deep

`main.ts` (Node 22, built-ins only, no network) solves 10 scrambled 3×3×3
cubes in one run: it reads `/input/<id>/cube.txt` (54-letter Kociemba
facelets) and writes `/output/<id>/solution.txt` (moves in the half-turn
metric). Deterministic: every search budget is counted in nodes, never in
wall-clock time, so two executions write identical bytes.

## How it beats the house two-phase baseline

The house baseline takes the first two-phase solution it trips over, about
21–23 moves on the practice set (score **585,405**). This solver does three
things differently:

1. **All 24 whole-cube rotations.** The two-phase subgroup `<U,D,R2,F2,L2,B2>`
   depends on which faces are U and D, so the same cube has 24 different
   two-phase searches — and their best solutions differ by several moves.
2. **Probe, then go deep.** Every orientation gets a short probe search
   (200,000 nodes), which ranks the orientations; the most promising four
   then each get a long search (10,000,000 nodes). Depth is what buys
   moves: on practice cube i001 the probe's best orientation reaches 19
   moves deep, where the same budget spread thinly over all 24
   orientations stops at 21.
3. **Continued search on a node budget.** Instead of stopping at the first
   solution, each search keeps going for shorter ones until its node
   budget is spent.

The search itself is Kociemba's two-phase algorithm, written from scratch in
this file: phase 1 reaches the subgroup (corner twist, edge flip and slice
coordinates, pruned by two combined tables); phase 2 solves inside it
(corner and edge permutation coordinates, pruned by two more). All tables
are built once at startup by breadth-first search from the solved state.

## Practice-set score

Measured with the kit's `grade-local` scorer on the practice set
(`practice/input/i001–i010`, pars 14–16):

| entry | practice score | runtime (of 60 s) |
|---|---|---|
| this solver | **691,638** | 23.8 / 26.6 s |
| house baseline two-phase 1.0.0 | 585,405 | 2.5 / 1.9 s |

All 10 instances answered in format (`passed: 1`); the two grade-local
executions reproduce byte for byte (L1 regrade). Solution lengths:
19, 20, 19, 20, 19, 19, 20, 19, 19, 18 (mean 19.2).

Variants measured and rejected: 24 orientations × 2,000,000 nodes
(647,940, 30 s); probe 100,000 nodes (683,758 — the thinner probe ranks
orientations worse); deep search on the top 6 orientations at 7,000,000
nodes (686,877, up to 48 s — slower and worse).
