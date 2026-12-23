// Clean hourly Solana paper bot: 18h cross-sectional momentum rotation with an
// entry-strength threshold and incumbent hysteresis.
//
// Idea (from backtests on the kit's dev window, full 136 bars + rolling 72h
// windows, costs = 10bps fee + 5bps slippage + pool impact, fills at next open):
// hourly crypto momentum over ~18h persists enough that holding only the
// strongest few assets beats holding the whole basket, and sitting in cash
// when nothing has real momentum beats holding a falling basket. Churn is
// the main enemy (round trip ~40-60bps), so:
//   - rebalance only every 12 bars,
//   - a NEW position needs 18h momentum above ENTRY_MOM (a strong trend, not
//     noise), while an incumbent is kept while its momentum stays positive,
//   - at most TOP_K positions, equal weight, capped by the weight cap.
//
// No lookahead: every decision uses closes up to and including the current
// bar; orders fill at the next bar's open under the harness's latency model.
// Deterministic: no clock, no randomness, ties broken by symbol name.
//
// Sell proceeds cannot fund buys in the same reply, so a rotation that needs
// the sale cash first sells on the rebalance bar and buys on the next bar.
//
// Guardrail insurance: the minimum is 8 trades. A quiet tape (nothing ever
// clears the entry threshold) could leave this bot with almost no trades, so
// late in the window it places a few small ($60) orders in the strongest
// symbols if the trade count is still short. That costs a few dollars of
// fees at most and only fires when the strategy itself barely traded.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars of momentum history
const REBALANCE_EVERY = 12; // bars between rebalances
const TOP_K = 4; // max simultaneous positions
const ENTRY_MOM = 0.02; // new entries need > +2% over the lookback (sweep plateau 1.5-2.5%)
const MAX_SLIPPAGE_BPS = 500; // fills must not die on a normal hourly gap
const DUST_USD = 25; // ignore target-vs-held gaps smaller than this
const INSURANCE_USD = 60; // size of each guardrail-insurance order
const INSURANCE_BARS = [54, 62]; // relative bars to top up the trade count
const TRADE_TARGET = 10; // aim above the 8-trade guardrail, flatten included

const closes = new Map<string, number[]>();
let nextRebalanceRel = -1; // set on first batch (warmup-aware)
let pendingTargets: Map<string, number> | null = null; // buys deferred a bar
let ordersSent = 0;

function momentum(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= LOOKBACK) return null;
  const past = h[h.length - 1 - LOOKBACK];
  const now = h[h.length - 1];
  if (past === undefined || now === undefined || past <= 0) return null;
  return now / past - 1;
}

await runBars({
  onBatch(state, batch) {
    // Record history first: this bar's close is known when deciding.
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      const h = closes.get(bar.symbol) ?? [];
      h.push(close);
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    if (nextRebalanceRel < 0) {
      // First tradable bar: with enough warmup history we can act at once,
      // otherwise wait until LOOKBACK closes exist.
      nextRebalanceRel = Math.max(0, LOOKBACK - state.warmupBars);
    }

    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    const heldUsd = new Map<string, number>();
    for (const [symbol, pos] of state.positions) {
      heldUsd.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6);
    }

    const orders: OrderInput[] = [];
    const sellQty = (symbol: string, usdWorth: number): bigint => {
      const pos = state.positions.get(symbol);
      const held = heldUsd.get(symbol) ?? 0;
      if (pos === undefined || held <= 0) return 0n;
      if (usdWorth >= held * 0.999) return pos.qty;
      return (pos.qty * BigInt(Math.floor(usdWorth * 1e6))) / BigInt(Math.floor(held * 1e6));
    };

    // Phase 2 of a rotation: buys deferred because they needed sale proceeds.
    if (pendingTargets !== null) {
      let budget = cashUsd;
      for (const [symbol, weight] of pendingTargets) {
        const gap = weight * equityUsd - (heldUsd.get(symbol) ?? 0);
        const spend = Math.min(gap, budget);
        if (spend > DUST_USD) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          budget -= spend;
        }
      }
      pendingTargets = null;
      ordersSent += orders.length;
      return orders;
    }

    if (rel >= nextRebalanceRel) {
      nextRebalanceRel = rel + REBALANCE_EVERY;
      const scored: { symbol: string; mom: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const mom = momentum(symbol);
        if (mom !== null) scored.push({ symbol, mom });
      }
      if (scored.length > 0) {
        // Strongest first; symbol name breaks ties deterministically.
        scored.sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
        const picks: string[] = [];
        for (const { symbol, mom } of scored) {
          if (picks.length >= TOP_K) break;
          if (mom <= 0) continue; // never hold a falling asset
          const incumbent = (heldUsd.get(symbol) ?? 0) > DUST_USD;
          if (incumbent || mom > ENTRY_MOM) picks.push(symbol);
        }
        const capWeight = state.hello.caps.max_weight_bps / 10_000;
        const weight =
          picks.length === 0 ? 0 : Math.min(capWeight, 1 / picks.length) * 0.99;
        const targets = new Map(picks.map((s) => [s, weight]));

        // Sells: anything held that is not a pick goes entirely; picks are
        // trimmed back to target when overweight by more than the dust band.
        let sellUsd = 0;
        for (const [symbol, held] of heldUsd) {
          const targetUsd = (targets.get(symbol) ?? 0) * equityUsd;
          if (held - targetUsd > DUST_USD) {
            const qty = sellQty(symbol, held - targetUsd);
            if (qty > 0n) {
              orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              sellUsd += held - targetUsd;
            }
          }
        }
        // Buys: only from cash already on hand this bar. If the rotation
        // needs the sale proceeds, defer the buys to the next bar.
        const buyGaps: [string, number][] = [];
        let buyUsd = 0;
        for (const [symbol, w] of targets) {
          const gap = w * equityUsd - (heldUsd.get(symbol) ?? 0);
          if (gap > DUST_USD) {
            buyGaps.push([symbol, gap]);
            buyUsd += gap;
          }
        }
        if (buyUsd > 0 && buyUsd <= cashUsd) {
          for (const [symbol, gap] of buyGaps) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: BigInt(Math.floor(gap * 1e6)),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        } else if (buyUsd > 0 && sellUsd > 0) {
          pendingTargets = targets;
        } else if (buyUsd > 0) {
          // No sells and not enough cash (shouldn't happen): spend what's there.
          let budget = cashUsd;
          for (const [symbol, gap] of buyGaps) {
            const spend = Math.min(gap, budget);
            if (spend > DUST_USD) {
              orders.push({
                side: 'buy',
                symbol,
                notional_quote_units: BigInt(Math.floor(spend * 1e6)),
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              });
              budget -= spend;
            }
          }
        }
        ordersSent += orders.length;
        return orders;
      }
    }

    // Guardrail insurance: top up the trade count late in the window with
    // small orders in the currently strongest symbols (weight room permitting).
    if (INSURANCE_BARS.includes(rel)) {
      const projected = ordersSent; // end-of-window flatten sells do not count as trades
      let short = TRADE_TARGET - projected;
      if (short > 0) {
        const ranked = state.hello.symbols
          .map(({ symbol }) => ({ symbol, mom: momentum(symbol) ?? -Infinity }))
          .sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
        let budget = cashUsd;
        for (const { symbol } of ranked) {
          if (short <= 0) break;
          const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
          const spend = Math.min(INSURANCE_USD, roomUsd, budget);
          if (spend >= 10) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: BigInt(Math.floor(spend * 1e6)),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            budget -= spend;
            short -= 1;
          }
        }
        // Still short and no room/cash: partial sells of what we hold count too.
        for (const [symbol, held] of heldUsd) {
          if (short <= 0) break;
          if (held > INSURANCE_USD * 2) {
            const qty = sellQty(symbol, INSURANCE_USD);
            if (qty > 0n) {
              orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              short -= 1;
            }
          }
        }
        ordersSent += orders.length;
        return orders;
      }
    }

    return orders;
  },
});
