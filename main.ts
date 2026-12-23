// Open full, bank early, buy the washout.
//
// One basket of the four high-beta tokens, one state machine:
//   building -> holding -> leaving -> waiting -> building ...
// The window opens with no history, so the bot does not wait for a signal: it is fully invested from the
// first bar. It banks the basket at a fixed gain or cuts it at a fixed loss, then sits in cash until the
// whole market has washed out over the last day. Every basket has the same two exits: wider ones for the
// washout basket did barely better on past windows, and one crash bar then broke the 25% drawdown limit.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BASKET = ['FARTCOIN', 'POPCAT', 'RAY', 'WIF'];
const WEIGHT_BPS = 2450n; // per token: just under the 25% cap, so an open above the close still fits
const TAKE_PROFIT = 0.045; // on the basket's cost, fees included
const STOP_LOSS = 0.06;
const WASHOUT = -0.07; // mean return of all symbols ...
const WASHOUT_BARS = 24; // ... over this many bars, or since the window's start if that is shorter
const TRANCHES = 2; // each entry is spread over this many opens
const RETRY_BARS = 2; // further bars in which a refused tranche is sent again
const MAX_SLIPPAGE_BPS = 350;
const MIN_ORDER = 20_000_000n; // 20 USDC
const LAST_ENTRY_DRAWDOWN = 0.14; // no new basket below this: one more stop-out must stay inside the 25% limit

type Phase =
  | { name: 'building'; bar: number; budget: bigint }
  | { name: 'holding' }
  | { name: 'leaving' }
  | { name: 'waiting' };

let phase: Phase = { name: 'waiting' };
let opened = false;
let peak = 0n;
const market: Map<string, number>[] = []; // closes by bar

/** Mean return of every symbol over the last day, or since the first bar. */
function marketReturn(): number {
  const now = market.at(-1)!;
  const then = market.at(-1 - WASHOUT_BARS) ?? market[0]!;
  const moves = [...then].map(([symbol, close]) => now.get(symbol)! / close - 1);
  return moves.reduce((sum, m) => sum + m, 0) / moves.length;
}

/** The basket's gain over what it cost, fees included. */
function basketGain(state: BarsState): number {
  let value = 0;
  let cost = 0;
  for (const [symbol, held] of state.positions) {
    value += Number(state.value(symbol, held.qty));
    cost += Number(held.cost);
  }
  return cost > 0 ? value / cost - 1 : 0;
}

function sellAll(state: BarsState): OrderInput[] {
  return [...state.positions].map(([symbol, held]) => ({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

/** Buy each token up to the share of its budget due by this bar. */
function buyTranche(state: BarsState, bar: number, budget: bigint): OrderInput[] {
  const due = (budget * BigInt(Math.min(bar + 1, TRANCHES))) / BigInt(TRANCHES);
  let cash = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of BASKET) {
    const missing = due - (state.positions.get(symbol)?.cost ?? 0n);
    const room = state.weightRoom(symbol);
    const spend = [missing, room, cash].reduce((a, b) => (a < b ? a : b));
    if (spend < MIN_ORDER) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

function decide(state: BarsState): OrderInput[] {
  if (phase.name === 'leaving' && state.positions.size === 0) phase = { name: 'waiting' };
  if (phase.name === 'waiting') {
    const mayEnter = Number(state.equity) >= Number(peak) * (1 - LAST_ENTRY_DRAWDOWN);
    if (!opened || (mayEnter && marketReturn() <= WASHOUT)) {
      opened = true;
      phase = { name: 'building', bar: 0, budget: (WEIGHT_BPS * state.equity) / BPS };
    }
  }
  if (phase.name === 'building' || phase.name === 'holding') {
    const gain = basketGain(state);
    if (gain >= TAKE_PROFIT || gain <= -STOP_LOSS) phase = { name: 'leaving' };
  }
  if (phase.name === 'leaving') return sellAll(state); // a refused sell is sent again on the next bar
  if (phase.name === 'building') {
    const orders = buyTranche(state, phase.bar, phase.budget);
    phase = phase.bar + 1 < TRANCHES + RETRY_BARS ? { ...phase, bar: phase.bar + 1 } : { name: 'holding' };
    return orders;
  }
  return [];
}

await runBars({
  onBatch(state) {
    market.push(new Map([...state.latest].map(([symbol, bar]) => [symbol, Number(bar.c)])));
    if (state.equity > peak) peak = state.equity;
    return state.warmingUp ? [] : decide(state);
  },
});
