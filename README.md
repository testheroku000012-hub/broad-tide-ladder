# Broad-Tide Ladder

![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/testheroku000012-hub/broad-tide-ladder/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/testheroku000012-hub/broad-tide-ladder/reward.svg)

Entry for the [Pump.fun Paper Sprint on make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).

A paper-trading bot for the `agent-fun/replay/v2` harness. It probes only
coins whose real reserve is in the mid band while at least thirty distinct
buyers are active in a short slot window, scales in staged adds only after
the reserve proves the wave by climbing, harvests in slices near the
graduation door, and cuts losers with a reserve trailing stop plus a
flow-reversal exit.

Run: `node main.ts` (Node 22.18+), speaking the replay protocol on
stdin/stdout through `vendor/makefun-bot.ts`.
