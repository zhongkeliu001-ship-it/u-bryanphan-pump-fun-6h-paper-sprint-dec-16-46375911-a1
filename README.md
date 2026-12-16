# Volume-Breakout Momentum Bot

[![bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/zhongkeliu001-ship-it/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-a1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/zhongkeliu001-ship-it/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-a1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint on make.fun
(`pumpfun-replay` / `pumpfun-forward-6h`, ranked by net PnL). Paper money only: it trades
solely inside the harness replay, never touches a network, a wallet, or real funds.

## Strategy: follow the volume breakout, leave fast

The bot ignores fresh launches and never fades strength. It waits for a mature, liquid
curve (at least 300 slots old, real SOL reserve 20-60) to break its own recent high:
price at least 5% above the highest trade of the prior 180-slot window, on a 15-slot
volume burst (buy SOL >= 6, net inflow >= 5 SOL, at least 16 distinct buyers, buys at
least 75% of traded SOL, and at least 3.5x the prior window's average 15-slot buy
volume). A 15-slot rise beyond +40% is treated as already vertical and skipped, and a
mint is entered at most once. The entry bar is deliberately high: looser versions
graded locally on the dev kit lost heavily to false breakouts and curve fees.

Position sizing is explicit and small: a 0.15-0.3 SOL target stake scaled by surge net
inflow, built in chunks of at most 0.08 SOL per batch and only while price holds above
98% of the breakout level with positive net flow. At most 3 momentum positions and
0.9 SOL of cost exposure at once, out of the 10 SOL paper capital.

Risk control is fast and mechanical: hard stop at -8% of cost, sell half at +25%,
trailing stop 12% below peak once up 12%, exit on a 10-slot net outflow beyond
-0.6 SOL while not meaningfully up, and time stops at 450 slots (unless up 8%) and
2400 slots unconditionally.

To meet the guardrail of round trips of at least 0.01 SOL on at least 20 coins, the bot
paces small 0.02 SOL probe round trips on liquid curves whenever distinct round-tripped
coins lag a target of 26 over the first 15000 seconds of block time.

## Layout

- `main.ts` - the whole strategy; the grader runs `node main.ts` (Node 22.18+).
- `vendor/makefun-bot.ts` - the kit's TypeScript SDK shim, vendored byte for byte.
- `.makefun/owner.json` - the payout wallet that claims this repository.

Deterministic by construction: no clock, no environment reads, no randomness.
