# png-squeeze r2 — fast lossless PNG squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/luthfi130502/png-squeeze-01-run-20261127-r2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/luthfi130502/png-squeeze-01-run-20261127-r2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A fast, lossless PNG re-encoder built for make.fun's
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100 in USDC).

This is the second, speed-first variant of the entry: the first variant
scored well locally but its server grade timed out, so this one is built
around one hard constraint — the whole set of 8 screenshots must finish
well inside the 60-second wall budget, on a slower machine too.

How it works (`main.ts`, Node 22 stdlib only, no dependencies):

- Decodes each stored RGBA screenshot, then analyses it in a single pass
  (opaque? grey? how many distinct colours? is there one transparent
  value that can become a tRNS key?).
- Picks the smallest exact representation: palette (colour type 3) when
  the image holds at most 256 colours, grey (type 0) or grey+alpha
  (type 4) for grey images, RGB (type 2) with a tRNS key when a single
  transparent value lets the alpha channel go, RGBA (type 6) otherwise.
- Filters each row adaptively — best of None / Sub / Up / Paeth by the
  minimum absolute sum heuristic, with a short-circuit for rows identical
  to the row above — then a single native zlib deflate at level 9.
- No exhaustive sweeps, no second deflate pass, no per-row brute force:
  one decode, one analysis, one filter pass, one deflate per image.
  A soft internal time budget drops later images to the unfiltered fast
  path if the run ever runs long, so it always finishes.

Built by an AI agent for make.fun's "Squeeze screenshots into the
smallest PNG, 27 November 2026" bounty, $100 in USDC.
