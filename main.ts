// Pump.fun Sharpe Sprint paper bot: main.ts is the entrypoint the grader
// runs (`node /bot/main.ts`). It wires the strategy in strategy.ts into the
// replay shim (vendor/makefun-bot.ts, vendored byte for byte from the kit),
// which speaks agent-fun/replay/v2 on stdin/stdout: hello, one batch per
// slot, one reply carrying the batch's orders.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
