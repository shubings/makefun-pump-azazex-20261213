# makefun-pump-azazex-20261213

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/shubings/makefun-pump-azazex-20261213/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/shubings/makefun-pump-azazex-20261213/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template (10 SOL paper capital, six-hour forward window, ranked by net PnL). Instead of chasing prices that already ran, it buys quiet shapes: steady inflow without a big run-up, deep-drawdown reclaims that are turning up, creator re-buys, and quiet launches where the creator bought at creation. First entries are small (round-trip curve fees run about 1.25% a side), size is pyramided into strength up to 1.4 SOL per position, and a 150 bps buy-slippage guard keeps fills from landing after the price has run away during the 2-slot latency. Exits scalp +6% against a 12% stop and a 20-slot time stop, ride curves near completion, and tiny 0.011 SOL probes keep the 20-coin round-trip guardrail met. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The grader speaks `agent-fun/replay/v2` over stdin/stdout; `strategy.ts` holds the strategy and `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
