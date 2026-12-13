// Entry point for the Pump.fun Paper Sprint (free entry, six hours).
// The grader runs `node main.ts` and speaks agent-fun/replay/v2 over
// stdin/stdout through the vendored kit shim. The trading logic lives
// in strategy.ts. Paper money only; no real funds move.

import { runBot } from './vendor/makefun-bot.ts';
import { makeBot, TUNED } from './strategy.ts';

await runBot(makeBot(TUNED));
