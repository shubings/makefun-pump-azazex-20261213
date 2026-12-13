// Entry point for the Pump.fun Paper Sprint (free entry, six hours).
// How it runs: the grader executes `node main.ts` from this repo root
// and speaks agent-fun/replay/v2 over stdin/stdout through the
// vendored kit shim; all trading logic lives in strategy.ts.
// This is a paper backtest/replay only — simulated fills, paper
// money, no wallet, no orders, and no real funds ever move.

import { runBot } from './vendor/makefun-bot.ts';
import { makeBot, TUNED } from './strategy.ts';

await runBot(makeBot(TUNED));
