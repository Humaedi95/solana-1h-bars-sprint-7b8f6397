// Solana 1H Bars Sprint entry: adaptive multi-asset trend / momentum bot.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// The harness sends one "hello", then one "batch" per hourly bar (bars, fills,
// account), and this bot answers every batch with exactly one "reply" line
// echoing the batch seq and carrying that bar's orders. Orders decided on a
// bar fill at the next bar's open, so every decision here uses only closes
// seen so far. The bot is fully deterministic: no clock, no environment, no
// randomness, no network.
//
// Strategy sketch (72-hour forward window, long only, max 25% per asset):
//   * A diversified starter book on the first bar, so a rally that begins
//     immediately is not missed while indicators are still warming up.
//   * From then on each asset is scored by risk-adjusted momentum: blended
//     3h/6h/12h returns and the fast/slow EMA spread, each scaled by recent
//     hourly volatility, with an RSI blow-off filter.
//   * Capital concentrates in the strongest few assets (volatility-weighted,
//     capped per asset); total exposure rises with market breadth and falls
//     toward cash when nothing trends up, which is how the book can beat a
//     fully-invested buy-and-hold in a falling market and still ride a
//     rising one.
//   * Trailing / hard stops cut broken trends, a portfolio drawdown guard
//     scales exposure down, and a rebalance band plus per-asset cooldown
//     keep fees and pool impact from eating the edge. Trade size is also
//     capped by the pool depth each bar reports, so entries into shallow
//     pools are built up over several bars instead of paying huge impact.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ------------------------------------------------------------------ state

interface AssetState {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[]; // close prices in USDC, oldest first
  depthUsdc: number[]; // pool depth per hop at the latest close, in USDC
  peakClose: number; // highest close seen while a position is open
  lastTradeSeq: number; // seq of the last order sent for this asset
}

let hello: Hello | null = null;
const assets = new Map<string, AssetState>();
let orderCounter = 0;
let filledTrades = 0;
let peakEquity = 0;

// Starter weights (fraction of equity) for the very first bar, before any
// indicator exists: heavier in the calmer majors, lighter in the memes, and
// deliberately not fully invested so rotation cash is on hand. Unknown
// symbols (should the universe ever change) get the small default weight.
const STARTER_WEIGHTS: Record<string, number> = {
  SOL: 0.08,
  WETH: 0.07,
  JITOSOL: 0.06,
  RAY: 0.05,
  WIF: 0.04,
  POPCAT: 0.04,
  FARTCOIN: 0.04,
};
const STARTER_DEFAULT = 0.03;

// After a full exit an asset sits out for a while: re-buying the same name a
// bar or two later is usually whipsaw, and every round trip pays fee,
// slippage and pool impact twice.
const reentryBanUntil = new Map<string, number>();

// ---------------------------------------------------------------- helpers

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0] as number;
  for (let i = 1; i < values.length; i++) e += k * ((values[i] as number) - e);
  return e;
}

/** Return over the last `bars` closes (shorter when history is short). */
function trailingReturn(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  const then = closes[n - 1 - back] as number;
  const now = closes[n - 1] as number;
  if (then <= 0) return 0;
  return clamp(now / then - 1, -0.35, 0.35);
}

/** Standard deviation of hourly log returns over the recent window. */
function hourlyVol(closes: number[]): number {
  const n = closes.length;
  if (n < 3) return 0.012;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 18); i < n; i++) {
    const prev = closes[i - 1] as number;
    const cur = closes[i] as number;
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  if (rets.length < 2) return 0.012;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return clamp(Math.sqrt(variance), 0.002, 0.08);
}

/** Wilder-style RSI over the last `period` close-to-close moves. */
function rsi(closes: number[], period: number): number {
  const n = closes.length;
  if (n < 3) return 50;
  let gains = 0;
  let losses = 0;
  let count = 0;
  for (let i = Math.max(1, n - period); i < n; i++) {
    const diff = (closes[i] as number) - (closes[i - 1] as number);
    if (diff >= 0) gains += diff;
    else losses -= diff;
    count++;
  }
  if (count === 0) return 50;
  if (losses === 0) return gains === 0 ? 50 : 100;
  const rs = gains / count / (losses / count);
  return 100 - 100 / (1 + rs);
}

interface Signal {
  symbol: string;
  score: number;
  momentum: number;
  trendUp: boolean;
  rsiValue: number;
  vol: number;
}

function signalFor(asset: AssetState): Signal {
  const closes = asset.closes;
  const vol = hourlyVol(closes);
  const momentum =
    0.2 * trailingReturn(closes, 3) +
    0.45 * trailingReturn(closes, 6) +
    0.35 * trailingReturn(closes, 12);
  const fast = ema(closes, 5);
  const slow = ema(closes, 13);
  const spread = slow > 0 ? fast / slow - 1 : 0;
  // Risk-adjusted: the same raw move means more in a calm asset than in a
  // wild one, so both terms are scaled by recent hourly volatility.
  const score = momentum / (3 * vol + 0.01) + 0.5 * (spread / (2 * vol + 0.01));
  return {
    symbol: asset.symbol,
    score,
    momentum,
    trendUp: fast >= slow * 0.998,
    rsiValue: rsi(closes, 9),
    vol,
  };
}

/**
 * Largest trade (USDC) whose modelled pool impact stays within `budget`
 * (a fraction, e.g. 0.006 = 60 bps), given the latest close's pool depth.
 * Impact of a trade worth `a` is roughly a/D1 (+ a/D2 for a second hop).
 */
function impactCappedUsdc(asset: AssetState, budget: number): number {
  let invSum = 0;
  for (const depth of asset.depthUsdc) {
    if (depth > 0) invSum += 1 / depth;
  }
  if (invSum <= 0) return Number.POSITIVE_INFINITY;
  return budget / invSum;
}

// --------------------------------------------------------------- strategy

function decideOrders(batch: Batch): Order[] {
  if (hello === null) return [];
  const quoteScale = hello.capital.quote_scale;
  const unit = 10 ** quoteScale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / unit;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / unit;
  if (equity <= 0) return [];
  peakEquity = Math.max(peakEquity, equity);
  const portfolioDrawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const maxWeight = hello.caps.max_weight_bps / 10000;
  // Stay a little under the hard per-asset cap so a price jump into the
  // fill cannot push a buy over the cap and get it rejected.
  const weightCap = Math.min(maxWeight * 0.94, 0.235);
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / unit;

  // Current position values (USDC at latest close) and costs.
  const heldQty = new Map<string, bigint>();
  const heldValue = new Map<string, number>();
  const heldCost = new Map<string, number>();
  for (const pos of batch.account.positions) {
    const asset = assets.get(pos.symbol);
    if (asset === undefined || asset.closes.length === 0) continue;
    const qty = BigInt(pos.qty);
    if (qty <= 0n) continue;
    const price = asset.closes[asset.closes.length - 1] as number;
    heldQty.set(pos.symbol, qty);
    heldValue.set(pos.symbol, (Number(qty) / 10 ** asset.qtyScale) * price);
    heldCost.set(pos.symbol, Number(BigInt(pos.cost_quote_units)) / unit);
    asset.peakClose = Math.max(asset.peakClose, price);
  }
  for (const asset of assets.values()) {
    if (!heldQty.has(asset.symbol)) asset.peakClose = 0;
  }

  const seq = batch.seq;
  const warmup = hello.warmup_bars ?? 0;
  if (seq < warmup) return [];

  // ---- target weights -------------------------------------------------
  const target = new Map<string, number>(); // symbol -> fraction of equity
  const urgentExit = new Set<string>();
  const signals = new Map<string, Signal>();
  for (const asset of assets.values()) {
    if (asset.closes.length > 0) signals.set(asset.symbol, signalFor(asset));
  }

  const starterPhase = seq - warmup < 3;
  if (starterPhase) {
    // No reliable indicators yet: hold the diversified starter book and let
    // the stops below be the only early exits. Targets are only used to top
    // the book up on the first bar; afterwards the band keeps it still.
    for (const asset of assets.values()) {
      target.set(asset.symbol, STARTER_WEIGHTS[asset.symbol] ?? STARTER_DEFAULT);
    }
  } else {
    const candidates: Signal[] = [];
    for (const sig of signals.values()) {
      const banned = seq < (reentryBanUntil.get(sig.symbol) ?? -1) && sig.score <= 0.8;
      if (
        sig.score > 0.22 &&
        sig.momentum > 0.0025 &&
        sig.trendUp &&
        sig.rsiValue < 82 &&
        !banned
      ) {
        candidates.push(sig);
      }
    }
    // Deterministic ranking: score desc, symbol asc as the tie-break.
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const picked = candidates.slice(0, 4);

    if (picked.length > 0) {
      const breadth = candidates.length / Math.max(1, signals.size);
      let exposure = clamp(0.3 + 0.65 * breadth, 0.25, 0.92);
      const topScore = (picked[0] as Signal).score;
      if (topScore > 1.2) exposure = Math.max(exposure, 0.88);
      // Market regime: when the average asset is falling, even the
      // "strongest" names are usually just falling slower, so stand back.
      const marketMomentum =
        [...signals.values()].reduce((a, s) => a + s.momentum, 0) / Math.max(1, signals.size);
      if (marketMomentum < -0.015) exposure *= 0.25;
      else if (marketMomentum < -0.005) exposure *= 0.5;
      else if (marketMomentum > 0.01) exposure = Math.min(0.95, exposure * 1.15);
      // Portfolio drawdown guard: de-risk into a slide instead of riding it.
      if (portfolioDrawdown > 0.16) exposure *= 0.3;
      else if (portfolioDrawdown > 0.1) exposure *= 0.55;

      // Volatility-weighted raw weights, then water-fill under the cap.
      const raw = picked.map((sig) => (0.6 + sig.score) / (1 + 40 * sig.vol));
      const rawSum = raw.reduce((a, b) => a + b, 0);
      let remaining = exposure;
      const weights = picked.map(() => 0);
      for (let round = 0; round < picked.length; round++) {
        let openRaw = 0;
        for (let i = 0; i < picked.length; i++) {
          if ((weights[i] as number) < weightCap) openRaw += raw[i] as number;
        }
        if (openRaw <= 0 || remaining <= 0) break;
        let spent = 0;
        for (let i = 0; i < picked.length; i++) {
          if ((weights[i] as number) >= weightCap) continue;
          const share = (remaining * (raw[i] as number)) / openRaw;
          const add = Math.min(share, weightCap - (weights[i] as number));
          weights[i] = (weights[i] as number) + add;
          spent += add;
        }
        remaining -= spent;
        if (spent <= 1e-9) break;
      }
      void rawSum;
      for (let i = 0; i < picked.length; i++) {
        target.set((picked[i] as Signal).symbol, weights[i] as number);
      }
    }

    // Hysteresis: a held asset whose trend is still intact but which just
    // missed the cut keeps a reduced weight instead of being sold and
    // bought back a bar later. Everything else not picked targets zero.
    for (const symbol of heldQty.keys()) {
      if (target.has(symbol)) continue;
      const sig = signals.get(symbol);
      const currentWeight = (heldValue.get(symbol) ?? 0) / equity;
      if (
        sig !== undefined &&
        sig.trendUp &&
        sig.score > 0.05 &&
        trailingReturn((assets.get(symbol) as AssetState).closes, 6) > -0.01 &&
        portfolioDrawdown <= 0.1
      ) {
        target.set(symbol, Math.min(currentWeight, 0.1));
      }
    }
  }

  // ---- stops and profit trims (override targets) -----------------------
  for (const [symbol, value] of heldValue.entries()) {
    const asset = assets.get(symbol) as AssetState;
    const sig = signals.get(symbol);
    const price = asset.closes[asset.closes.length - 1] as number;
    const cost = heldCost.get(symbol) ?? 0;
    const gain = cost > 0 ? value / cost - 1 : 0;
    const vol = sig?.vol ?? 0.012;
    const drawdownFromPeak = asset.peakClose > 0 ? 1 - price / asset.peakClose : 0;
    const trailingStop = clamp(3.2 * vol, 0.04, 0.09);
    const hardStop = clamp(4 * vol, 0.05, 0.1);

    if (gain < -hardStop) {
      target.set(symbol, 0);
      urgentExit.add(symbol);
    } else if (
      seq - warmup >= 3 &&
      sig !== undefined &&
      !sig.trendUp &&
      sig.momentum < -0.01
    ) {
      // Fast exit asymmetry: entries must prove themselves, exits do not
      // wait for a committee. A broken trend with real downside momentum
      // is sold now; re-entry later is cheap if the trend resumes.
      target.set(symbol, 0);
      urgentExit.add(symbol);
    } else if (
      seq - warmup >= 3 &&
      drawdownFromPeak > trailingStop &&
      (sig === undefined || sig.score < 0.3)
    ) {
      target.set(symbol, 0);
      urgentExit.add(symbol);
    } else if (gain > 0.15 && sig !== undefined && sig.rsiValue > 78) {
      // Blow-off top: bank half, let the rest ride.
      target.set(symbol, Math.min(target.get(symbol) ?? 0, (value / equity) * 0.5));
    }
  }

  // Guardrail insurance: the contest needs at least 8 trades. The starter
  // book plus rotations normally clears that easily; if a very quiet window
  // somehow has not by bar 56, nudge the best-scoring asset up a little.
  if (seq - warmup >= 56 && filledTrades < 9 && signals.size > 0) {
    const ranked = [...signals.values()].sort(
      (a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1),
    );
    const best = ranked[0] as Signal;
    const currentWeight = (heldValue.get(best.symbol) ?? 0) / equity;
    target.set(best.symbol, Math.max(target.get(best.symbol) ?? 0, Math.min(weightCap, currentWeight + 0.03)));
  }

  // ---- translate targets into orders -----------------------------------
  const orders: Order[] = [];
  const maxOrders = hello.caps.max_orders_per_bar;
  let cashLeft = cash * 0.995; // sells this bar do not fund buys this bar

  const symbols = [...assets.keys()].sort();
  // Sells first so the reply reads exits before entries.
  for (const symbol of symbols) {
    if (orders.length >= maxOrders) break;
    const asset = assets.get(symbol) as AssetState;
    const qty = heldQty.get(symbol);
    if (qty === undefined) continue;
    const value = heldValue.get(symbol) ?? 0;
    const targetValue = (target.get(symbol) ?? 0) * equity;
    const excess = value - targetValue;
    const band = Math.max(0.02 * equity, 0.18 * value);
    const fullExit = targetValue <= 0;
    if (!fullExit && excess <= band) continue;
    if (fullExit && value < Math.max(minNotional, 0.004 * equity) && !urgentExit.has(symbol)) continue;
    // Give a position time to work: no rotation sell in its first bars
    // unless the trend has clearly broken (score well under water).
    const sig = signals.get(symbol);
    const trendBroken = sig === undefined || sig.score < -0.15 || !sig.trendUp;
    if (!urgentExit.has(symbol) && seq - asset.lastTradeSeq < 3 && !trendBroken) continue;

    let fraction = fullExit ? 1 : clamp(excess / value, 0, 1);
    if (!urgentExit.has(symbol)) {
      // Split a large exit out of a shallow pool over several bars.
      const capUsdc = impactCappedUsdc(asset, 0.008);
      if (value * fraction > capUsdc && capUsdc > 0.01 * equity) {
        fraction = clamp(capUsdc / value, 0, 1);
      }
    }
    if (fraction <= 0) continue;
    const sellQty =
      fraction >= 0.999
        ? qty
        : (qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
    if (sellQty <= 0n) continue;
    orderCounter++;
    orders.push({
      side: 'sell',
      client_id: `o${orderCounter}`,
      symbol,
      qty: sellQty.toString(),
      // Exits must fill even through a fast move; urgent ones most of all.
      max_slippage_bps: urgentExit.has(symbol) ? 1500 : 800,
    });
    asset.lastTradeSeq = seq;
    if (fullExit && fraction >= 0.999) reentryBanUntil.set(symbol, seq + 4);
  }

  for (const symbol of symbols) {
    if (orders.length >= maxOrders) break;
    const asset = assets.get(symbol) as AssetState;
    if (asset.closes.length === 0) continue;
    const value = heldValue.get(symbol) ?? 0;
    const targetValue = (target.get(symbol) ?? 0) * equity;
    const shortfall = targetValue - value;
    const band = Math.max(0.025 * equity, 0.22 * targetValue);
    if (shortfall <= band) continue;
    // Topping up a half-built position (impact-capped first tranche) may
    // proceed sooner than adding to one that is already near target.
    const cooldown = value < 0.5 * targetValue ? 2 : 3;
    if (seq - asset.lastTradeSeq < cooldown && seq - warmup >= 3) continue;
    if (urgentExit.has(symbol)) continue;

    let spend = Math.min(shortfall, cashLeft);
    // Respect the per-asset weight cap at decision prices, with headroom.
    spend = Math.min(spend, Math.max(0, weightCap * equity - value));
    // Build into shallow pools gradually instead of paying big impact.
    spend = Math.min(spend, impactCappedUsdc(asset, 0.006));
    if (spend < Math.max(minNotional, 0.004 * equity)) continue;

    const notionalUnits = BigInt(Math.floor(spend * unit));
    if (notionalUnits <= 0n) continue;
    orderCounter++;
    orders.push({
      side: 'buy',
      client_id: `o${orderCounter}`,
      symbol,
      notional_quote_units: notionalUnits.toString(),
      max_slippage_bps: 500,
    });
    cashLeft -= spend;
    asset.lastTradeSeq = seq;
  }

  return orders;
}

// ------------------------------------------------------------------- wire

function onHello(msg: Hello): void {
  hello = msg;
  for (const s of msg.symbols) {
    assets.set(s.symbol, {
      symbol: s.symbol,
      priceScale: s.price_scale,
      qtyScale: s.qty_scale,
      closes: [],
      depthUsdc: [],
      peakClose: 0,
      lastTradeSeq: -100,
    });
  }
}

function onBatch(batch: Batch): Order[] {
  for (const bar of batch.bars) {
    const asset = assets.get(bar.symbol);
    if (asset === undefined) continue;
    const close = Number(BigInt(bar.c)) / 10 ** asset.priceScale;
    if (close > 0) asset.closes.push(close);
    // c_depth is in USDC raw units (6 decimals) per hop.
    asset.depthUsdc = bar.c_depth.map((d) => Number(BigInt(d)) / 1_000_000);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades++;
  }
  return decideOrders(batch);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string };
  if (msg.type === 'hello') {
    onHello(msg as Hello);
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    const orders = onBatch(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
