# Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Wwwxxxyy166/pumpfun-dec15-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Wwwxxxyy166/pumpfun-dec15-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(protocol `agent-fun/replay/v2`, ranked by net PnL). Paper money only, no
network. The grader runs `node main.ts`; the strategy is in `strategy.ts`
and the SDK shim is vendored in `vendor/makefun-bot.ts`.

## Strategy: selective launch sniper, tightened

Re-swept on this sprint's dev window with the kit's sim engine, starting
from the previous sprint's sniper (which scored -0.051 SOL on the full
24h dev window under this sprint's seed):

- decide within 3 slots of the CreateEvent;
- creator bought 0.5-2.5 SOL in the create slot (skin in the game, and
  enough real SOL that the 1%-of-reserve order cap allows a real ticket);
- **no** non-creator buyer before entry (tightened from "at most one" --
  the single biggest improvement in the sweep; even one early buyer marks
  a bundled cluster waiting to dump);
- creator has not sold; curve holds 1.5-30 SOL real (raised from 0.8, so
  the order cap allows a ticket well above the 0.01 SOL guardrail
  minimum and exit slippage is smaller);
- one buy per coin at the order cap up to 0.1 SOL, never below 0.01 SOL so
  every round trip counts toward the 20-coin guardrail;
- exits: +20% take profit, -15% stop, immediate exit on a creator sell,
  hard time limit of about five slots (longer holds scored worse);
- no order splitting: splitting to farm fills costs an extra tx fee per
  piece and this competition's guardrail is round-tripped coins, not fills.

Guardrail pacing: the stricter filter gives ~45 round trips on the 24h dev
window, so if distinct coins bought lag 75% of a 36-coin pace over the 6h
window the buyer filter relaxes to at most one early buyer, and late in
the window tiny probe round trips on liquid curves top the count up.

## Dev-window backtest (kit sim engine, this sprint's seed)

- 24h dev window: net +0.0036 SOL, 45 coins/trips, max drawdown 0.25%.
- First-6h slice: net +0.0170 SOL, 24 coins/trips, max drawdown 0.12%.
- Deterministic: repeated runs give identical results; no rejected orders.

## License

MIT
