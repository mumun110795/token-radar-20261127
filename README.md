# token-radar-20261127

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/mumun110795/token-radar-20261127/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/mumun110795/token-radar-20261127/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A fitted token launch radar. `main.ts` reads the sealed DefiLlama snapshot and fits the valuation curve to the snapshot's own traded protocols — log10(market cap) on log10(TVL), clamped 7-day growth and log age — trimmed once of the comps no TVL curve can price (exchange tokens, supply artefacts), with shrunken per-category offsets and a smearing correction back to dollars. Every pre-token protocol is then ranked by the implied value that curve gives it: no guessed multiples, no hardcoded names. A second, logistic fit over all 758 protocols adds token odds — the share of look-alike protocols that already record a token — and each row's expected value and FARM / THIN / SKIP verdict follow from the two fits.

Every ranked row carries a seven-step farm plan generated from its own record (category playbook, main chain's gas cost, TVL-tier position size, age-based rhythm), each step costed in cash, parked capital and time. The dashboard renders from the same data file the program writes, so the page and board.json agree by construction: a sortable, filterable board; a per-protocol dossier showing exactly how its price is built (curve value × category offset × smearing); the live tokens at the market's own prices with the curve's price beside them; and a model page that grades the fit blind.

Measured on the sealed snapshot (as of 2026-11-14): watchlist covered 40/40, 234 pre-token protocols ranked, all 758 protocols accounted for in a printed ledger. Fit on 75 comps (95 complete, 20 trimmed): leave-one-out median miss ×2.33, blind size-split median miss ×7.35, Spearman rank correlation 0.61, smearing ×1.69. Two runs write byte-identical output, dossier included.

Layout: `main.ts` (driver) · `lib/model.ts` (snapshot parsing, the fitted model, farm plans, board) · `vendor/makefun-board.ts` (the vendored dossier library, byte-unchanged) · `dashboard/` (the page) · `screenshots/` (the board, a protocol dossier, a filtered board).

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
# writes out/board.json, out/data.js, out/dashboard/, out/screenshots/ and out/dossier.json
# in the grader's container the same program reads /input and writes /output with no flags
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=vdsf53gd&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
