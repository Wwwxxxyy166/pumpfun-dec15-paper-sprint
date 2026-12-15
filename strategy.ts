// Selective launch sniper for the pump.fun 6-hour paper sprint.
//
// Reasoning, from backtesting on the kit's dev window (the pilot momentum
// and mean-reversion baselines bled heavily there; buying very young
// launches was close to break-even and got better with stricter rug
// filters).  Re-swept for this Dec 15 sprint on its dev window, the
// filters that actually helped, in order:
//   * NO non-creator buyer before entry at all -- tightening the previous
//     sprint's "at most one early buyer" to zero was the single biggest
//     improvement (full dev window -0.051 -> -0.008 SOL before the other
//     changes below): a launch already piled into by other wallets in its
//     first slots is usually a bundled cluster that dumps into the next
//     buyers, and even one early buyer marks it;
//   * the creator must have bought at least 0.5 SOL in the create slot --
//     skin in the game, and it also means the curve holds enough real SOL
//     that the 1%-of-reserve order cap allows a meaningful ticket;
//   * a deeper curve than before (>= 1.5 SOL real reserves, up from 0.8):
//     the 1%-of-reserve order cap then allows a ticket well above the
//     0.01 SOL guardrail minimum, and the exit slippage is smaller;
//   * a short hold (about five slots): whatever edge a fresh launch has
//     decays in seconds, and longer holds only donated to later sellers
//     (holds of 8-30 slots all scored worse on the full dev window);
//   * NO order splitting.  Splitting buys/sells into pieces to farm a fill
//     count costs one extra 0.000105 SOL tx fee per piece and buys nothing
//     in this competition, whose guardrail is 20 round-tripped coins, not
//     a fill count.  Turning splitting off was worth ~0.02 SOL on dev.
// Exits: take profit at +20% of cost, stop at -15%, leave immediately if
// the creator sells, and never hold past the time limit.  One buy per coin,
// sized at the order cap up to 0.1 SOL, never below 0.01 SOL so every
// round trip counts toward the 20-coin guardrail.
//
// Guardrail pacing: the stricter zero-early-buyer filter produced only
// ~45 round trips on the 24h dev window, so the 20-coin minimum in a 6h
// final depends on pacing.  The bot watches its own pace in block time:
// if distinct coins bought lag 75% of a 36-coin pace, the buyer filter
// relaxes to at most one early buyer (relaxing to 2-3 scored worse, and
// not relaxing at all scored much worse); and in the last quarter, if it is
// still short, it buys tiny 0.012 SOL probes on liquid curves and sells
// them as soon as they land (cost ~2.5% curve fees plus two tx fees each,
// far cheaper than failing the guardrail).
//
// Deterministic: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// Entry filters (strict tier).
const MAX_AGE_SLOTS = 3; // decide within the first few slots after create
const MIN_DEV_BUY = LAMPORTS / 2n; // creator bought >= 0.5 SOL at create
const MAX_DEV_BUY = (5n * LAMPORTS) / 2n; // ...but not a whale dev (>2.5 SOL)
const MAX_EARLY_BUYERS = 0; // no other wallet in before us (see header)
const MIN_REAL_SOL = (3n * LAMPORTS) / 2n; // curve holds >= 1.5 SOL real
const MAX_REAL_SOL = 30n * LAMPORTS; // already ran: the cap ticket is late
// Relaxed tier, used only when guardrail pacing lags.
const RELAXED_MIN_DEV_BUY = LAMPORTS / 10n;
const RELAXED_MAX_EARLY_BUYERS = 1; // pacing fallback: one early buyer

// Sizing and exits.
const STAKE = LAMPORTS / 10n; // aim 0.1 SOL per coin (cap usually binds)
const MIN_BUY = LAMPORTS / 100n; // 0.01 SOL: guardrail round-trip minimum
const TAKE_PROFIT_BPS = 2_000n; // +20% over cost
const STOP_LOSS_BPS = 1_500n; // -15% under cost
const MAX_HOLD_SLOTS = 5; // ~2 seconds; the launch edge decays fast
const BUY_SLIPPAGE_BPS = 10_000; // latency moves price; a refused buy is worse
const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30, for valuing exits

// Guardrail pacing over the 6h final window.
const WINDOW_SECONDS = 21_600;
const TARGET_COINS = 36;
const PROBE_BUY = (12n * LAMPORTS) / 1_000n; // 0.012 SOL probe ticket
const PROBE_MIN_REAL_SOL = 2n * LAMPORTS;

interface Coin {
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  earlyBuyers: Set<Pubkey>;
  devSold: boolean;
  decided: boolean; // bought, or too old to consider
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
  probe: boolean;
}

/** What selling `tokens` against reserves (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy() {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime = 0;

  const hasPending = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            createSlot: e.slot,
            creator: e.creator,
            devBuy: 0n,
            earlyBuyers: new Set(),
            devSold: false,
            decided: false,
            complete: false,
          });
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          touched.add(e.mint);
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          if (e.is_buy) {
            if (e.user === c.creator) {
              if (e.slot === c.createSlot) c.devBuy += sol;
            } else if (!c.decided) {
              c.earlyBuyers.add(e.user);
            }
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.decided = true;
          }
        }
      }

      // Track fills: when a buy lands, stamp the position's open slot and
      // remember whether the creator had already sold (so the dev-sell exit
      // only fires on a *new* creator sell while we hold).
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled') {
          boughtCoins.add(f.mint);
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
              probe: false,
            });
          }
        }
      }
      for (const mint of [...selling]) {
        if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Exits first, so a slot in the reply is never spent on a new entry
      // while a position is trying to leave.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= orderCap) break;
        if (selling.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: coins.get(mint)?.devSold ?? false, probe: false };
          held.set(mint, h);
        }
        const mk = marks.get(mint) ?? { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        const c = coins.get(mint);
        let exit = h.probe; // probes exist only to count a round trip
        if (basis > 0n && value * BPS >= basis * (BPS + TAKE_PROFIT_BPS)) exit = true;
        if (basis > 0n && value * BPS <= basis * (BPS - STOP_LOSS_BPS)) exit = true;
        if (state.slot - h.openedSlot >= MAX_HOLD_SLOTS) exit = true;
        if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
      }

      // Guardrail pacing: are distinct coins bought keeping up with a
      // 36-coin pace over the window?
      const elapsed = firstTime === null ? 0 : Math.max(0, lastTime - firstTime);
      const paceDue = (TARGET_COINS * Math.min(elapsed, WINDOW_SECONDS)) / WINDOW_SECONDS;
      const lagging = elapsed > 1_800 && boughtCoins.size < paceDue * 0.75;
      const desperate =
        (elapsed > WINDOW_SECONDS * 0.75 && boughtCoins.size < 24) ||
        (elapsed > WINDOW_SECONDS * 0.92 && boughtCoins.size < 22);

      // Entries: only coins that traded (or were created) this batch can
      // have become buyable; everything else's curve state is unchanged.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= orderCap) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coins.get(mint);

        let probe = false;
        if (c !== undefined && !c.decided && !c.complete) {
          const age = state.slot - c.createSlot;
          if (age > MAX_AGE_SLOTS) {
            c.decided = true;
          } else {
            if (c.devSold) continue;
            const minDev = lagging ? RELAXED_MIN_DEV_BUY : MIN_DEV_BUY;
            const maxBuyers = lagging ? RELAXED_MAX_EARLY_BUYERS : MAX_EARLY_BUYERS;
            if (c.devBuy < minDev || c.devBuy > MAX_DEV_BUY) continue;
            if (c.earlyBuyers.size > maxBuyers) continue;
            const rq = curve.real_quote_reserves;
            if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
            // Buy at the 1%-of-reserve cap (with a small margin for the
            // harness's shifted reserves), up to the stake.
            const cap = (state.maxBuyLamports(mint) * 97n) / 100n;
            const amount = cap < STAKE ? cap : STAKE;
            if (amount < MIN_BUY) continue;
            if (free < amount + tx) continue;
            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
            free -= amount + tx;
            open += 1;
            c.decided = true;
            held.set(mint, { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: false, probe: false });
            continue;
          }
        }
        // Late-window guardrail probe on a liquid curve we have not traded.
        if (desperate && !boughtCoins.has(mint) && curve.real_quote_reserves >= PROBE_MIN_REAL_SOL) {
          probe = true;
        }
        if (!probe) continue;
        const cap = (state.maxBuyLamports(mint) * 97n) / 100n;
        if (cap < PROBE_BUY || free < PROBE_BUY + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: PROBE_BUY, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= PROBE_BUY + tx;
        open += 1;
        held.set(mint, { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: false, probe: true });
        if (c !== undefined) c.decided = true;
      }
      return orders;
    },
  };
}
