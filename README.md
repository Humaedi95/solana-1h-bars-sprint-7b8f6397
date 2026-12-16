# Solana 1H Bars Sprint — Adaptive Momentum Bot

![make.fun](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)
![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Humaedi95/solana-1h-bars-sprint-7b8f6397/rank.svg)
![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Humaedi95/solana-1h-bars-sprint-7b8f6397/reward.svg)

Entry for the make.fun bounty
[Solana 1H Bars Sprint: Free 72h Net PnL Challenge](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397).

A deterministic, long-only trading bot for the `agent-fun/bars-replay/v1`
hourly-bars harness (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), written
in TypeScript for Node 22 with no dependencies. It speaks the hello / batch /
orders line protocol directly on stdin and stdout.

## Strategy

- **Starter book:** a diversified, not-fully-invested allocation on the first
  bar, so an immediate rally is not missed while indicators warm up.
- **Risk-adjusted momentum:** each asset is scored by blended 3h/6h/12h
  returns and the fast/slow EMA spread, scaled by recent hourly volatility,
  with an RSI blow-off filter.
- **Concentration with a cash escape:** capital concentrates in the strongest
  few assets (volatility-weighted, capped at 25% per asset); total exposure
  rises with market breadth and falls toward cash when nothing trends up —
  the key to beating a fully-invested buy-and-hold in a falling market while
  still riding a rising one.
- **Risk controls:** trailing and hard stops cut broken trends, a portfolio
  drawdown guard scales exposure down, and profit trims bank half of a
  blow-off move.
- **Cost awareness:** a rebalance band and per-asset cooldown limit churn,
  and trade size is capped by the pool depth each bar reports so entries
  into shallow pools build up over several bars instead of paying large
  price impact.

No network, no randomness, no clock or environment reads: the same bars
always produce the same orders.

## Run

The grader runs `node main.ts` (Node 22.18+ runs the TypeScript as-is) and
feeds it the bars-replay protocol on stdin.
