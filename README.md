# Pump.fun 6h Free Paper Replay bot

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Zikri167/makefun-pump-replay-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Zikri167/makefun-pump-replay-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun pumpfun-replay harness
(agent-fun/replay/v2), entered in the bounty above:
https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

## Strategy: viral-breadth momentum

The bot tracks every coin over rolling 60-slot and 30-slot windows:
distinct buyers, net SOL flow, the largest single buyer's share, buy count,
and price momentum. A main entry needs broad, genuine demand — at least 65
distinct buyers and 13 SOL net inflow in 60 slots, no buyer above 15% of
buy volume, non-negative 30-slot flow, momentum between +5% and +200%,
real reserves of 10–60 SOL, coin age of at least 80 slots, and price at
least 75% of the coin's peak.

Entries start at 0.3 SOL and pyramid in 0.3 SOL adds while the signal
persists, up to a 3 SOL stake per position, 4 SOL total exposure, and 4
concurrent main positions. Exits: a hard stop at 85% of cost, a trailing
stop (armed at +8% over average entry, sells 25% below the peak since
entry), and a 600-slot time stop. Below 7.5 SOL equity, no new main
entries open. Separately, small 0.015 SOL probe round-trips on active
coins, paced across the window, cover the distinct-mints guardrail.

## Run

The bot is a single dependency-free TypeScript file speaking NDJSON over
stdin/stdout (hello / batch / done in, one reply per batch out):

    node main.ts

Grade it locally with the competition kit:

    node cli/makefun.mjs grade-local --kit kit --bot . --driver process --worktree

Paper money only; no real funds are traded. MIT licensed.
