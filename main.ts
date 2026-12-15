// Pump.fun 6H Paper Sprint (Dec 15) entry: selective launch sniper.
// The grader runs `node /bot/main.ts` (agent-fun/replay/v2); the strategy
// lives in strategy.ts and the SDK shim is vendored in vendor/.
// Paper money only, deterministic, no network: the same batches always
// produce the same orders, as the two graded executions require.
// All trading decisions live in strategy.ts; this file only wires the
// strategy into the vendored runner.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
