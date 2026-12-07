# makefun-cube-solver

Original deterministic 3x3x3 Rubik's Cube solver built for the make.fun bounty:
[Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206).

## Overview

- **Runtime**: Source-only JavaScript in `main.ts` using Node.js built-ins (`node:fs`, `node:path`), compatible with Node 22+ with zero external dependencies.
- **Algorithm**: Cubie-coordinate Two-Phase search with a 16-fold D4h symmetry-reduced exact Phase-1 pruning table (`flip×slice` 64,430 symmetry classes × `twist` 2,187 = 140.9M entries), incremental `cp` and `slice4` tracking, L1-resident `dist<=1`/`dist<=2` Phase-1 filters, and Phase-2 pruning tables (`cp×slicep`, `udep×slicep`, `cp×uComb`, `udep×cComb`).
- **Move optimization**: Interleaved progressive deepening across 6 canonical views (3 URF-axis cube rotations × forward/inverse) with per-view fair work allocation at deeper Phase-1 depths, algebraic move simplification, and adaptive deterministic work-counter caps (`WORK_BUDGET_PER_CUBE`). Already-solved cubes hit an immediate O(1) fast path without building search tables.
- **Determinism**: Outputs depend strictly on input state and fixed work counters (no clocks, randomness, or environment-dependent branching).

## Usage

Default contest mode (reads `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`):

```sh
node /bot/main.ts
```

Local smoke mode with explicit input and output directories:

```sh
node main.ts /path/to/input /path/to/output
# or
node main.ts --input /path/to/input --output /path/to/output
```

### Input & Output Format

- Input: `<inputDir>/<id>/cube.txt` containing 54 characters in standard Kociemba `URFDLB` facelet order.
- Output: `<outputDir>/<id>/solution.txt` containing UTF-8 whitespace-delimited standard Singmaster moves (`U`, `R2`, `F'`, etc.), or an empty file if the cube is already solved.

## License & Attribution

Licensed under the MIT License (`SPDX-License-Identifier: MIT`). See `LICENSE` for full text.
Built for the make.fun `rubiks-cube-solver-01-run-20261206` competition.
